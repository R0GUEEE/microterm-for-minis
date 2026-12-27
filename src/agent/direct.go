// SPDX-License-Identifier: Apache-2.0
package main

// The phone's folders without WebDAV: the third 9p share of the emulator is
// answered by the app (page.html), which has a folder for each chat that a
// command was sent for. It is mounted once, as a share takes one mount.

import (
	"errors"
	"log"
	"os"
	"sync"
	"syscall"
	"time"
)

const (
	directDir = "/run/minis/phone"
	magic9P   = 0x01021997
	// mmap: programs may share a file's memory (SQLite's WAL does), what is
	// read is kept until the file changes, and what is written goes out soon
	// after (syncDirect), at the latest when the file is closed.
	directOptions = "trans=virtio,version=9p2000.L,msize=512000,aname=minis,cache=mmap"
)

var direct struct {
	sync.Mutex
	users int // running commands
}

// openDirect returns the chat's folder, or an error when WebDAV must do.
func openDirect(chat string) (string, error) {
	direct.Lock()
	defer direct.Unlock()
	dir := directDir + "/" + chat
	err := isFolder(dir)
	if err == nil {
		return dir, nil
	}
	var st syscall.Statfs_t
	if syscall.Statfs(directDir, &st) == nil && st.Type == magic9P {
		return "", err // it is mounted and answers: only this chat is not there
	}
	// Not mounted yet, or by a machine that was saved and whose open files the
	// app no longer knows: what still uses that mount keeps it, but the share
	// takes a new one only once it is gone.
	_ = os.MkdirAll(directDir, 0o755)
	_ = syscall.Unmount(directDir, syscall.MNT_DETACH)
	for i := 0; ; i++ {
		err = syscall.Mount("wasi2", directDir, "9p", 0, directOptions)
		if !errors.Is(err, syscall.EBUSY) || i == 20 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err == nil {
		err = isFolder(dir)
	}
	if err != nil {
		log.Printf("the phone's folders come over WebDAV: %v", err)
		_ = syscall.Unmount(directDir, syscall.MNT_DETACH)
		return "", err
	}
	return dir, nil
}

func isFolder(dir string) error {
	st, err := os.Stat(dir + "/workspace")
	if err == nil && !st.IsDir() {
		err = syscall.ENOTDIR
	}
	return err
}

// useDirect passes on what commands write while they run, so that a log can be
// read on the phone. The returned function passes on the rest.
func useDirect() func() {
	direct.Lock()
	defer direct.Unlock()
	if direct.users++; direct.users == 1 {
		go func() {
			for {
				time.Sleep(2 * time.Second)
				direct.Lock()
				over := direct.users == 0
				direct.Unlock()
				if over {
					return
				}
				syncDirect()
			}
		}()
	}
	return func() {
		syncDirect()
		direct.Lock()
		direct.users--
		direct.Unlock()
	}
}

func syncDirect() {
	d, err := os.Open(directDir)
	if err != nil {
		return
	}
	defer d.Close()
	_, _, _ = syscall.Syscall(sysSyncfs, d.Fd(), 0, 0)
}

const sysSyncfs = 267 // arm64
