// SPDX-License-Identifier: Apache-2.0

// minis-agent is the first program of the machine: it runs the commands the
// page sends and connects the machine to the phone.
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const portName = "minis"

func findPort() string {
	dirs, _ := filepath.Glob("/sys/class/virtio-ports/vport*")
	for _, d := range dirs {
		if b, err := os.ReadFile(d + "/name"); err == nil && strings.TrimSpace(string(b)) == portName {
			return "/dev/" + filepath.Base(d)
		}
	}
	return ""
}

// openPort says on the second console that the machine is up, which makes the
// page open the port, and waits for it.
func openPort() *os.File {
	hvc, _ := os.OpenFile("/dev/hvc1", os.O_RDWR|syscall.O_NOCTTY, 0)
	for i := 0; ; i++ {
		if p := findPort(); p != "" {
			if f, err := os.OpenFile(p, os.O_RDWR, 0); err == nil {
				return f
			}
		} else if hvc != nil && i%50 == 0 {
			fmt.Fprint(hvc, "minis-agent up\n")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// setClock follows the phone's clock: this one stood still while the machine
// was saved.
func setClock(unixMs int64) {
	if d := time.Since(time.UnixMilli(unixMs)); unixMs > 0 && (d > 500*time.Millisecond || d < -500*time.Millisecond) {
		tv := syscall.NsecToTimeval(unixMs * 1e6)
		_ = syscall.Settimeofday(&tv)
	}
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "--check" {
		return // it can be started: the disk is usable
	}
	if n := filepath.Base(os.Args[0]); n != "minis-agent" {
		os.Exit(phoneCommand(n))
	}
	log.SetFlags(0)
	log.SetPrefix("minis-agent: ")
	if f, err := os.OpenFile("/run/minis-agent.log", os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600); err == nil {
		log.SetOutput(f)
	}
	signal.Ignore(syscall.SIGHUP, syscall.SIGPIPE)
	_ = os.Setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
	setUpCgroups()

	port := openPort()
	m := newMux(port)
	m.accept = func(s *stream, what []byte) {
		var o struct {
			K string `json:"k"`
			execRequest
			systemRequest
			Time int64 `json:"time"`
		}
		if err := json.Unmarshal(what, &o); err != nil {
			s.close("bad request: " + err.Error())
			return
		}
		setClock(o.Time)
		switch o.K {
		case "exec":
			go runCommand(s, o.execRequest)
		case "system":
			go installSystem(m, s, o.systemRequest)
		case "info":
			go sendJSON(s, agentInfo())
		case "ps":
			var o struct {
				Limit int `json:"limit"`
			}
			_ = json.Unmarshal(what, &o)
			go sendJSON(s, agentPs(o.Limit))
		case "services":
			go sendJSON(s, agentServices())
		case "net":
			go sendJSON(s, agentNet())
		case "diskusage":
			var o struct {
				Path  string `json:"path"`
				Limit int    `json:"limit"`
			}
			_ = json.Unmarshal(what, &o)
			go sendJSON(s, agentDiskUsage(o.Path, o.Limit))
		case "sync":
			go func() {
				syscall.Sync()
				_ = s.CloseWrite()
				s.close("")
			}()
		default:
			s.close("unknown request " + o.K)
		}
	}
	m.reset = func(p []byte) any {
		var o struct {
			Time int64 `json:"time"`
		}
		_ = json.Unmarshal(p, &o)
		setClock(o.Time)
		_, err := os.Stat("/etc/.microterm-safe-mode")
		return map[string]any{"version": 5, "safeMode": err == nil, "system": haveSystem()}
	}
	setUpNetwork(m)
	for {
		err := m.serve(port)
		log.Printf("port: %v", err)
		time.Sleep(100 * time.Millisecond)
	}
}
