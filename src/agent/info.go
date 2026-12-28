// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
)

// Structured read-only reports for the provider's mt-info --json and mt-ps.
// Everything comes from procfs and the guest's own files; no shell is started.

type procEntry struct {
	PID  int    `json:"pid"`
	PPID int    `json:"ppid"`
	RSS  int64  `json:"rss"`
	Stat string `json:"stat"`
	Comm string `json:"comm"`
	Cmd  string `json:"cmd"`
}

func readOSRelease() map[string]string {
	out := map[string]string{}
	b, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(b), "\n") {
		k, v, ok := strings.Cut(line, "=")
		if !ok || k == "" {
			continue
		}
		out[k] = strings.Trim(strings.TrimSpace(v), `"'`)
	}
	return out
}

func readMemInfo() map[string]int64 {
	out := map[string]int64{}
	b, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(b), "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		fields := strings.Fields(v)
		if len(fields) == 0 {
			continue
		}
		if n, err := strconv.ParseInt(fields[0], 10, 64); err == nil {
			out[strings.TrimSpace(k)] = n * 1024
		}
	}
	return out
}

func agentInfo() map[string]any {
	host, _ := os.Hostname()
	var u syscall.Utsname
	kernel := ""
	if syscall.Uname(&u) == nil {
		var b []byte
		for _, c := range u.Release {
			if c == 0 {
				break
			}
			b = append(b, byte(c))
		}
		kernel = string(b)
	}
	uptime := 0.0
	if b, err := os.ReadFile("/proc/uptime"); err == nil {
		uptime, _ = strconv.ParseFloat(strings.Fields(string(b))[0], 64)
	}
	var st syscall.Statfs_t
	var disk map[string]any
	if syscall.Statfs("/run/data", &st) == nil {
		bs := int64(st.Bsize)
		disk = map[string]any{
			"path":      "/run/data",
			"total":     int64(st.Blocks) * bs,
			"free":      int64(st.Bfree) * bs,
			"available": int64(st.Bavail) * bs,
		}
	}
	nameservers := []string{}
	if b, err := os.ReadFile("/etc/resolv.conf"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			f := strings.Fields(line)
			if len(f) >= 2 && f[0] == "nameserver" {
				nameservers = append(nameservers, f[1])
			}
		}
	}
	mem := readMemInfo()
	total, available := mem["MemTotal"], mem["MemAvailable"]
	return map[string]any{
		"version":   5,
		"hostname":  host,
		"osRelease": readOSRelease(),
		"kernel":    kernel,
		"arch":      "arm64",
		"uptime":    uptime,
		"memory":    map[string]any{"total": total, "available": available, "used": total - available},
		"disk":      disk,
		"processes": countProcesses(),
		"runs":      runs.count(),
		"dns":       nameservers,
	}
}

func countProcesses() int {
	entries, _ := os.ReadDir("/proc")
	n := 0
	for _, e := range entries {
		if _, err := strconv.Atoi(e.Name()); err == nil {
			n++
		}
	}
	return n
}

func agentPs(limit int) []procEntry {
	if limit <= 0 {
		limit = 25
	}
	if limit > 100 {
		limit = 100
	}
	pageSize := int64(os.Getpagesize())
	entries, _ := os.ReadDir("/proc")
	procs := make([]procEntry, 0, len(entries))
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		stat, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		text := string(stat)
		open := strings.LastIndexByte(text, ')')
		if open < 0 {
			continue
		}
		comm := text[strings.IndexByte(text, '(')+1 : open]
		fields := strings.Fields(text[open+1:])
		if len(fields) < 22 {
			continue
		}
		ppid, _ := strconv.Atoi(fields[1])
		rssPages, _ := strconv.ParseInt(fields[21], 10, 64)
		cmd := ""
		if b, err := os.ReadFile(filepath.Join("/proc", e.Name(), "cmdline")); err == nil {
			cmd = strings.TrimSpace(strings.ReplaceAll(string(b), "\x00", " "))
			if len(cmd) > 200 {
				cmd = cmd[:200]
			}
		}
		procs = append(procs, procEntry{PID: pid, PPID: ppid, RSS: rssPages * pageSize, Stat: fields[0], Comm: comm, Cmd: cmd})
	}
	sort.Slice(procs, func(i, j int) bool {
		if procs[i].RSS != procs[j].RSS {
			return procs[i].RSS > procs[j].RSS
		}
		return procs[i].PID < procs[j].PID
	})
	if len(procs) > limit {
		procs = procs[:limit]
	}
	return procs
}

func sendJSON(s *stream, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		s.close("bad report: " + err.Error())
		return
	}
	for len(b) > 0 {
		n := len(b)
		if n > maxFrame-16 {
			n = maxFrame - 16
		}
		if _, err := s.write(fData, b[:n]); err != nil {
			return
		}
		b = b[n:]
	}
	_ = s.m.send(fEOF, s.id, []byte(`{"exit":0}`))
	s.close("")
}
