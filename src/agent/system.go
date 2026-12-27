// SPDX-License-Identifier: Apache-2.0
package main

// The system itself is not part of the machine's own image, which holds only
// this program: the page sends a root file system (.tar.gz) once, it is
// unpacked onto the disk, and the first command adds what this program needs.

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
)

const (
	systemMarker = "/etc/.minis-system" // written last: without it, it is unpacked again
	proxyPort    = 7082
)

func haveSystem() bool { _, err := os.Stat(systemMarker); return err == nil }

type systemRequest struct {
	Repositories []string `json:"repositories"`
}

func installSystem(m *mux, s *stream, r systemRequest) {
	err := unpack(s)
	if err == nil {
		if _, e := os.Stat("/bin/sh"); e != nil {
			err = errors.New("this is not a root file system: it has no /bin/sh")
		}
	}
	if err == nil && len(r.Repositories) > 0 {
		err = os.WriteFile("/etc/apk/repositories", []byte(strings.Join(r.Repositories, "\n")+"\n"), 0o644)
	}
	if err == nil {
		err = os.WriteFile(systemMarker, nil, 0o644)
	}
	if err != nil {
		s.close("the system could not be installed: " + err.Error())
		return
	}
	syscall.Sync()
	setUpLinks()
	b, _ := json.Marshal(map[string]int{"exit": 0})
	_ = s.m.send(fEOF, s.id, b)
	s.close("")
}

func unpack(r io.Reader) error {
	z, err := gzip.NewReader(r)
	if err != nil {
		return err
	}
	type dir struct {
		path string
		mode uint32
	}
	var dirs []dir
	t := tar.NewReader(z)
	for {
		h, err := t.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		p := filepath.Join("/", h.Name) // never above the root
		if p == "/" || p == "/etc/resolv.conf" || strings.HasPrefix(p, "/proc/") || strings.HasPrefix(p, "/sys/") || strings.HasPrefix(p, "/dev/") {
			continue
		}
		mode := uint32(h.Mode) & 0o7777
		if h.Typeflag == tar.TypeDir {
			if err := os.MkdirAll(p, 0o755); err != nil {
				return err
			}
			_ = os.Lchown(p, h.Uid, h.Gid)
			dirs = append(dirs, dir{p, mode})
			continue
		}
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return err
		}
		_ = os.Remove(p)
		switch h.Typeflag {
		case tar.TypeReg:
			f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
			if err != nil {
				return err
			}
			_, err = io.Copy(f, t)
			if e := f.Close(); err == nil {
				err = e
			}
			if err != nil {
				return err
			}
			_ = os.Lchown(p, h.Uid, h.Gid)
			if err := syscall.Chmod(p, mode); err != nil { // after the owner: that clears setuid
				return err
			}
		case tar.TypeSymlink:
			if err := os.Symlink(h.Linkname, p); err != nil {
				return err
			}
			_ = os.Lchown(p, h.Uid, h.Gid)
		case tar.TypeLink:
			if err := os.Link(filepath.Join("/", h.Linkname), p); err != nil {
				return err
			}
		}
	}
	for i := len(dirs) - 1; i >= 0; i-- {
		_ = syscall.Chmod(dirs[i].path, dirs[i].mode)
	}
	return nil
}

// --- the programs this one needs ---

var toolsOnce struct {
	sync.Mutex
	ready, webdav bool
}

// ensureTools adds what is missing, with the network of the command that waits
// for it. What it says goes to that command's stderr. webdav: with what mounts
// the phone's folders that way.
func ensureTools(token string, webdav bool, say io.Writer) error {
	toolsOnce.Lock()
	defer toolsOnce.Unlock()
	if toolsOnce.ready && (toolsOnce.webdav || !webdav) {
		return nil
	}
	first := !toolsOnce.ready
	need := [][2]string{{"bash", "bash"}, {"curl", "curl"}, {"nft", "nftables"}}
	if webdav {
		need = append(need, [2]string{"rclone", "rclone"}, [2]string{"fusermount3", "fuse3"})
	}
	add := []string{"add", "-U", "--no-progress", "--no-interactive", "ca-certificates"}
	for _, n := range need {
		if _, err := exec.LookPath(n[0]); err != nil {
			add = append(add, n[1])
		}
	}
	if len(add) > 5 {
		if token == "" {
			return errors.New("switch Phone Network on for this computer: its first command installs " + strings.Join(add[5:], ", ") + " over it")
		}
		fmt.Fprintln(say, "minis: installing on this computer, once:", strings.Join(add[5:], " "))
		c := exec.Command("apk", add...)
		proxy := fmt.Sprintf("http://127.0.0.1:%d", proxyPort)
		c.Env = append(os.Environ(), "http_proxy="+proxy, "https_proxy="+proxy)
		if out, err := c.CombinedOutput(); err != nil {
			return fmt.Errorf("apk: %v\n%s", err, lastLines(string(out), 5))
		}
		syscall.Sync()
	}
	if b, _ := os.ReadFile("/etc/fuse.conf"); webdav && !strings.Contains("\n"+string(b), "\nuser_allow_other") {
		_ = os.WriteFile("/etc/fuse.conf", append(b, "\nuser_allow_other\n"...), 0o644)
	}
	_ = os.MkdirAll("/var/cache/minis", 0o755)
	if first {
		setUpRedirect()
	}
	toolsOnce.ready, toolsOnce.webdav = true, toolsOnce.webdav || webdav
	return nil
}

// proxyConnect serves CONNECT for a program that is told to use a proxy: there
// is no redirect before nftables is installed.
func proxyConnect(m *mux, c *net.TCPConn) {
	r, err := http.ReadRequest(bufio.NewReader(c))
	if err != nil || r.Method != http.MethodConnect {
		_, _ = io.WriteString(c, "HTTP/1.1 405 Only CONNECT\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
		c.Close()
		return
	}
	br, s, err := dialPhone(m, r.Host)
	if err != nil {
		log.Print(err)
		_, _ = io.WriteString(c, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
		c.Close()
		return
	}
	_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\n\r\n")
	splice(c, br, s)
}
