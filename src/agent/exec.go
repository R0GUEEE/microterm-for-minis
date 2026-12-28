// SPDX-License-Identifier: Apache-2.0
package main

// Commands: each in a session and a control group of its own, so stopping one
// reaches everything it started, and with its chat's folders at /var/minis in a
// mount namespace of its own.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type execRequest struct {
	Command string            `json:"command"`
	Env     map[string]string `json:"env"`
	Chat    string            `json:"chat"`
	// The phone's parts; "" where one is not offered.
	FilesToken   string   `json:"filesToken"`
	NetworkToken string   `json:"networkToken"`
	Plain        bool     `json:"plain"` // sh only: the check of a new computer
	ReadOnly     []string `json:"readOnly"`
	WebDAVOnly   []string `json:"webdavOnly"` // folders the direct share does not have
	Direct       bool     `json:"direct"`     // the page opened this chat's folders (direct.go)
	Commands     []string `json:"commands"`
	// A shell in a terminal of this size instead of a command.
	Terminal bool   `json:"terminal"`
	Cols     uint16 `json:"cols"`
	Rows     uint16 `json:"rows"`
}

// --- the running ones ---

type runTable struct {
	mu     sync.Mutex
	next   int
	tokens map[int]string
}

var runs = runTable{tokens: map[int]string{}}

func (r *runTable) add(token string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.next++
	r.tokens[r.next] = token
	return r.next
}

func (r *runTable) remove(id int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.tokens, id)
}

func (r *runTable) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.tokens)
}

// networkToken is the newest running command's that may use the network.
func (r *runTable) networkToken() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	best, token := 0, ""
	for id, t := range r.tokens {
		if t != "" && id > best {
			best, token = id, t
		}
	}
	return token
}

// --- control groups ---

const cgroups = "/sys/fs/cgroup/minis"

func setUpCgroups() {
	_ = os.MkdirAll(cgroups, 0o755)
	_ = os.MkdirAll("/run/minis", 0o700)
	_ = os.MkdirAll("/var/minis", 0o755)
}

func stopGroup(dir string, signals ...syscall.Signal) {
	b, _ := os.ReadFile(dir + "/cgroup.procs")
	for _, f := range strings.Fields(string(b)) {
		if pid, err := strconv.Atoi(f); err == nil {
			for _, sig := range signals {
				_ = syscall.Kill(pid, sig)
			}
		}
	}
	for i := 0; i < 20; i++ {
		if b, err := os.ReadFile(dir + "/cgroup.events"); err != nil || strings.Contains(string(b), "populated 0") {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	_ = os.WriteFile(dir+"/cgroup.kill", []byte("1"), 0)
}

// --- a command ---

func end(s *stream, code int) {
	b, _ := json.Marshal(map[string]int{"exit": code})
	_ = s.m.send(fEOF, s.id, b)
	s.close("")
}

type streamPart struct {
	s *stream
	t byte
}

func (w streamPart) Write(p []byte) (int, error) { return w.s.write(w.t, p) }

func runCommand(s *stream, r execRequest) {
	var stderr io.Writer = streamPart{s, fErr}
	if r.Terminal {
		stderr = terminalText{s}
	}
	fail := func(err error) {
		if r.Terminal {
			s.close(err.Error())
			return
		}
		fmt.Fprintf(stderr, "minis: %v\n", err)
		end(s, 125)
	}
	id := runs.add(r.NetworkToken)
	defer runs.remove(id)
	files := ""
	if r.FilesToken != "" && r.Direct {
		files, _ = openDirect(r.Chat)
	}
	webdav := r.FilesToken != "" && (files == "" || len(r.WebDAVOnly) > 0)
	if !r.Plain {
		if err := ensureTools(r.NetworkToken, webdav, stderr); err != nil {
			fail(err)
			return
		}
	}
	installCommands(r.Commands)
	var mnt *mount
	if webdav {
		var err error
		if mnt, err = mounts.get(r.Chat, r.FilesToken); err != nil && files == "" {
			fail(fmt.Errorf("the phone's folders could not be mounted: %w", err))
			return
		} else if err != nil {
			fmt.Fprintf(stderr, "minis: not mounted: %s: %v\n", strings.Join(r.WebDAVOnly, ", "), err)
		}
	}
	if files != "" {
		defer useDirect()()
	}
	group := cgroups + "/" + strconv.Itoa(id)
	if err := os.Mkdir(group, 0o755); err != nil && !errors.Is(err, os.ErrExist) {
		fail(err)
		return
	}
	gfd, err := os.Open(group)
	if err != nil {
		fail(err)
		return
	}
	defer gfd.Close()

	if r.Terminal {
		r.Command = terminalScript
	}
	script := fmt.Sprintf("/run/minis/%d.sh", id)
	if err := os.WriteFile(script, []byte(r.Command+"\n"), 0o600); err != nil {
		fail(err)
		return
	}
	defer os.Remove(script)

	// Mounts the chat's folders, then becomes the shell.
	cmd := exec.Command("/bin/sh", "-c", `
if [ -n "$MINIS_D" ]; then
  mount --bind "$MINIS_D" /var/minis || exit 125
  printf '%s\n' "$MINIS_V" | while IFS= read -r r; do
    [ -n "$r" ] && [ -d "/var/minis/$r" ] && mount --bind "$MINIS_W/$r" "/var/minis/$r"
  done
  printf '%s\n' "$MINIS_R" | while IFS= read -r r; do
    r=/var/minis/$r; [ -n "$r" ] && [ -d "$r" ] && mount --bind "$r" "$r" && mount -o remount,bind,ro "$r"
  done
fi
f=$MINIS_F; s=$MINIS_SH; unset MINIS_F MINIS_D MINIS_R MINIS_V MINIS_W MINIS_SH; cd; exec "$s" "$f"`)
	env := map[string]string{
		"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root", "USER": "root",
		"SHELL": "/bin/bash", "LANG": "C.UTF-8", "TERM": "dumb",
	}
	for k, v := range r.Env {
		env[k] = v
	}
	if len(r.Commands) > 0 {
		env["PATH"] = commandDir + ":" + env["PATH"]
	}
	env["MINIS_F"], env["MINIS_SH"] = script, "bash"
	if r.Plain {
		env["MINIS_SH"] = "sh"
	}
	if r.Terminal {
		env["TERM"], env["MINIS_PATH"], env["MINIS_F0"] = "xterm-256color", env["PATH"], script
	}
	env["MINIS_R"] = strings.Join(r.ReadOnly, "\n")
	switch {
	case files != "":
		env["MINIS_D"] = files
		if mnt != nil {
			env["MINIS_W"], env["MINIS_V"] = mnt.dir, strings.Join(r.WebDAVOnly, "\n")
		}
	case mnt != nil:
		env["MINIS_D"] = mnt.dir
	}
	for k, v := range env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	if r.Terminal {
		runTerminal(s, r, cmd, group, gfd, fail)
		return
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		fail(err)
		return
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		fail(err)
		return
	}
	cmd.Stdout, cmd.Stderr = outW, errW
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Unshareflags: syscall.CLONE_NEWNS, UseCgroupFD: true, CgroupFD: int(gfd.Fd())}
	s.mu.Lock()
	gone := s.gone
	s.onGone = func() { stopGroup(group, syscall.SIGTERM) }
	s.mu.Unlock()
	if gone {
		return
	}
	err = cmd.Start()
	outW.Close()
	errW.Close()
	if err != nil {
		fail(err)
		return
	}
	var wg sync.WaitGroup
	for _, p := range []struct {
		r *os.File
		t byte
	}{{outR, fData}, {errR, fErr}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = io.CopyBuffer(streamPart{s, p.t}, struct{ io.Reader }{p.r}, make([]byte, maxFrame))
		}()
	}
	_ = cmd.Wait()
	code := cmd.ProcessState.ExitCode()
	if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		code = 128 + int(ws.Signal())
	}
	// What the shell left running may hold its output open: what is written
	// already is taken, the rest is not waited for.
	read := make(chan struct{})
	go func() { wg.Wait(); close(read) }()
	for last := s.progress(); ; {
		select {
		case <-read:
		case <-time.After(200 * time.Millisecond):
			if now := s.progress(); now != last {
				last = now
				continue
			}
			_ = outR.SetReadDeadline(time.Now())
			_ = errR.SetReadDeadline(time.Now())
			<-read
		}
		break
	}
	outR.Close()
	errR.Close()
	if mnt != nil {
		if why := mnt.flush(s); why != "" {
			fmt.Fprint(stderr, why)
		}
	}
	s.mu.Lock()
	s.onGone = nil
	s.mu.Unlock()
	_ = os.Remove(group)
	end(s, code)
}

// progress changes while data moves or waits for the other side.
func (s *stream) progress() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.room <= 0 && !s.gone {
		return -int(time.Now().UnixNano()&0xffffffff) - 1
	}
	return s.sent
}

// --- the phone's commands ---

const commandDir = "/run/minis-bin"

var installed struct {
	sync.Mutex
	names string
}

// installCommands makes this program stand in for each of the phone's commands
// (phone.go), which only commands sent by Minis have on their PATH.
func installCommands(names []string) {
	installed.Lock()
	defer installed.Unlock()
	key := strings.Join(names, " ")
	if key == installed.names {
		return
	}
	_ = os.RemoveAll(commandDir)
	_ = os.MkdirAll(commandDir, 0o755)
	for _, n := range names {
		if n == filepath.Base(n) {
			_ = os.Symlink("/usr/local/bin/minis-phone", commandDir+"/"+n)
		}
	}
	installed.names = key
}

// --- the phone's folders ---

type mount struct {
	dir, token, rc, pass string
	cmd                  *exec.Cmd
	done                 chan struct{}
	stuck                int
}

type mountTable struct {
	mu    sync.Mutex
	chats map[string]*mount
}

var mounts = mountTable{chats: map[string]*mount{}}

func (t *mountTable) get(chat, token string) (*mount, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if m := t.chats[chat]; m != nil {
		if m.alive() && m.token == token {
			return m, nil
		}
		_ = syscall.Unmount(m.dir, syscall.MNT_DETACH)
		_ = m.cmd.Process.Kill()
		delete(t.chats, chat)
	}
	base := "/run/minis/" + strconv.Itoa(len(chat)) + "-" + filepath.Base(chat)
	m := &mount{dir: base + "/files", token: token, rc: base + "/rc.sock", pass: "", done: make(chan struct{})}
	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return nil, err
	}
	_ = os.Remove(m.rc)
	obscured, err := exec.Command("rclone", "obscure", token).Output()
	if err != nil {
		return nil, err
	}
	logPath := base + "/log"
	_ = os.Remove(logPath)
	m.cmd = exec.Command("rclone", "mount", ":webdav:", m.dir, "--allow-other", "--file-perms", "0755",
		"--vfs-cache-mode", "writes", "--vfs-write-back", "200ms", "--dir-cache-time", "1s", "--poll-interval", "0",
		"--buffer-size", "1M", "--transfers", "4", "--cache-dir", "/var/cache/minis/"+filepath.Base(chat), "--rc", "--rc-no-auth", "--rc-addr", "unix://"+m.rc,
		"--log-file", logPath)
	m.cmd.Env = append(os.Environ(), "HOME=/root", "RCLONE_CONFIG=/dev/null", "GOGC=50", "GOMEMLIMIT=96MiB",
		fmt.Sprintf("RCLONE_WEBDAV_URL=http://127.0.0.1:%d/dav", entryPort), "RCLONE_WEBDAV_VENDOR=other",
		"RCLONE_WEBDAV_USER=minis", "RCLONE_WEBDAV_PASS="+strings.TrimSpace(string(obscured)))
	m.cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := m.cmd.Start(); err != nil {
		return nil, err
	}
	go func() { _ = m.cmd.Wait(); close(m.done) }()
	for deadline := time.Now().Add(60 * time.Second); !mounted(m.dir); time.Sleep(30 * time.Millisecond) {
		if !m.alive() || time.Now().After(deadline) {
			_ = m.cmd.Process.Kill()
			b, _ := os.ReadFile(logPath)
			return nil, errors.New("rclone: " + lastLines(string(b), 3))
		}
	}
	t.chats[chat] = m
	return m, nil
}

func (m *mount) alive() bool {
	select {
	case <-m.done:
		return false
	default:
		return true
	}
}

func mounted(dir string) bool {
	b, _ := os.ReadFile("/proc/self/mounts")
	return bytes.Contains(b, []byte(" "+dir+" fuse"))
}

func lastLines(s string, n int) string {
	l := strings.Split(strings.TrimSpace(s), "\n")
	return strings.Join(l[max(0, len(l)-n):], "\n")
}

// flush waits until what was written has reached the phone. Uploads that fail
// are tried again later and later: they are not waited for, but told.
func (m *mount) flush(s *stream) string {
	c := unixClient(m.rc)
	time.Sleep(20 * time.Millisecond)
	for idle := 0; ; time.Sleep(60 * time.Millisecond) {
		s.mu.Lock()
		gone := s.gone
		s.mu.Unlock()
		if gone {
			return ""
		}
		var v struct {
			DiskCache struct {
				UploadsInProgress int `json:"uploadsInProgress"`
				UploadsQueued     int `json:"uploadsQueued"`
			} `json:"diskCache"`
		}
		r, err := c.Post("http://rc/vfs/stats", "application/json", strings.NewReader("{}"))
		if err != nil {
			return ""
		}
		err = json.NewDecoder(r.Body).Decode(&v)
		r.Body.Close()
		if err != nil {
			return ""
		}
		d := v.DiskCache
		switch {
		case d.UploadsInProgress > 0:
			idle = 0
		case d.UploadsQueued == 0:
			m.stuck = 0
			return ""
		case d.UploadsQueued <= m.stuck:
			return ""
		default:
			if idle++; idle > 30 {
				m.stuck = d.UploadsQueued
				return fmt.Sprintf("minis: %d file(s) under /var/minis could not be saved on the phone yet\n", m.stuck)
			}
		}
	}
}

func unixClient(path string) *http.Client {
	return &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext:       func(context.Context, string, string) (net.Conn, error) { return net.Dial("unix", path) },
	}}
}
