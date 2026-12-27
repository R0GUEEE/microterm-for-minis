// SPDX-License-Identifier: Apache-2.0
package main

// A terminal: bash on a pseudo-terminal, in the same surroundings as a command
// (exec.go). When the stream goes, so does everything started in it.

import (
	"bytes"
	"io"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
	"unsafe"
)

// The system's own settings first; they set PATH anew.
const terminalScript = `rm -f "$MINIS_F0"
[ -r /etc/profile ] && . /etc/profile
export PATH="$MINIS_PATH"; unset MINIS_PATH MINIS_F0
exec bash`

// terminalText is a message of this program on the terminal.
type terminalText struct{ s *stream }

func (w terminalText) Write(p []byte) (int, error) {
	_, err := w.s.Write(bytes.ReplaceAll(p, []byte("\n"), []byte("\r\n")))
	return len(p), err
}

func ioctl(f *os.File, request uintptr, arg unsafe.Pointer) error {
	c, err := f.SyscallConn()
	if err != nil {
		return err
	}
	var no syscall.Errno
	if err := c.Control(func(fd uintptr) { _, _, no = syscall.Syscall(syscall.SYS_IOCTL, fd, request, uintptr(arg)) }); err != nil {
		return err
	}
	if no != 0 {
		return no
	}
	return nil
}

func openTerminal(cols, rows uint16) (master, slave *os.File, err error) {
	// Not blocking, so that closing it ends a read that waits.
	master, err = os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	var n uint32
	var unlock int32
	if err = ioctl(master, syscall.TIOCGPTN, unsafe.Pointer(&n)); err == nil {
		err = ioctl(master, syscall.TIOCSPTLCK, unsafe.Pointer(&unlock))
	}
	if err == nil {
		setSize(master, cols, rows)
		slave, err = os.OpenFile("/dev/pts/"+strconv.Itoa(int(n)), os.O_RDWR|syscall.O_NOCTTY, 0)
	}
	if err != nil {
		master.Close()
		return nil, nil, err
	}
	return master, slave, nil
}

func setSize(master *os.File, cols, rows uint16) {
	size := [4]uint16{max(rows, 1), max(cols, 1)}
	_ = ioctl(master, syscall.TIOCSWINSZ, unsafe.Pointer(&size))
}

func runTerminal(s *stream, r execRequest, cmd *exec.Cmd, group string, gfd *os.File, fail func(error)) {
	master, slave, err := openTerminal(r.Cols, r.Rows)
	if err != nil {
		fail(err)
		return
	}
	defer master.Close()
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Unshareflags: syscall.CLONE_NEWNS, UseCgroupFD: true, CgroupFD: int(gfd.Fd())}
	s.mu.Lock()
	gone := s.gone
	// An interactive shell does not mind SIGTERM.
	s.onGone = func() { stopGroup(group, syscall.SIGHUP, syscall.SIGCONT, syscall.SIGTERM) }
	s.onSize = func(cols, rows uint16) { setSize(master, cols, rows) }
	s.mu.Unlock()
	if gone {
		slave.Close()
		return
	}
	err = cmd.Start()
	slave.Close()
	if err != nil {
		fail(err)
		return
	}
	go func() { _, _ = io.Copy(master, struct{ io.Reader }{s}) }()
	read := make(chan struct{})
	go func() {
		defer close(read)
		_, _ = io.CopyBuffer(struct{ io.Writer }{s}, struct{ io.Reader }{master}, make([]byte, maxFrame))
	}()
	_ = cmd.Wait()
	// The last of the output. Something left in the background keeps it open.
	select {
	case <-read:
	case <-time.After(300 * time.Millisecond):
	}
	code := cmd.ProcessState.ExitCode()
	if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		code = 128 + int(ws.Signal())
	}
	s.mu.Lock()
	s.onGone, s.onSize = nil, nil
	s.mu.Unlock()
	stopGroup(group, syscall.SIGHUP, syscall.SIGCONT, syscall.SIGTERM)
	_ = os.Remove(group)
	end(s, code)
}
