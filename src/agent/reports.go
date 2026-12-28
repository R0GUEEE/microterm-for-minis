// SPDX-License-Identifier: Apache-2.0
package main

import (
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// Structured read-only reports for the provider's --json controls.
// No shell is started; everything comes from procfs, sysfs and Go's net package.

type serviceReport struct {
	Services  []string            `json:"services"`
	Runlevels map[string][]string `json:"runlevels"`
	Started   []string            `json:"started"`
}

func readDirNames(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return []string{}
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".") || e.Name() == "README" {
			continue
		}
		out = append(out, e.Name())
	}
	sort.Strings(out)
	return out
}

func agentServices() serviceReport {
	r := serviceReport{Services: readDirNames("/etc/init.d"), Runlevels: map[string][]string{}}
	for _, level := range readDirNames("/etc/runlevels") {
		r.Runlevels[level] = readDirNames(filepath.Join("/etc/runlevels", level))
	}
	r.Started = readDirNames("/run/openrc/started")
	return r
}

type netInterface struct {
	Name      string   `json:"name"`
	MAC       string   `json:"mac"`
	State     string   `json:"state"`
	Addresses []string `json:"addresses"`
}

type netRoute struct {
	Destination string `json:"destination"`
	Gateway     string `json:"gateway"`
	Mask        string `json:"mask"`
	Interface   string `json:"interface"`
	Metric      int    `json:"metric"`
}

type netReport struct {
	Interfaces []netInterface `json:"interfaces"`
	Routes     []netRoute     `json:"routes"`
	Nameservers []string      `json:"nameservers"`
}

func hexIP(hex string) string {
	if len(hex) != 8 {
		return ""
	}
	v, err := strconv.ParseUint(hex, 16, 32)
	if err != nil {
		return ""
	}
	return net.IPv4(byte(v), byte(v>>8), byte(v>>16), byte(v>>24)).String()
}

func agentNet() netReport {
	r := netReport{Interfaces: []netInterface{}, Routes: []netRoute{}, Nameservers: []string{}}
	if ifaces, err := net.Interfaces(); err == nil {
		for _, iface := range ifaces {
			one := netInterface{Name: iface.Name, MAC: iface.HardwareAddr.String(), Addresses: []string{}}
			if b, err := os.ReadFile("/sys/class/net/" + iface.Name + "/operstate"); err == nil {
				one.State = strings.TrimSpace(string(b))
			}
			if addrs, err := iface.Addrs(); err == nil {
				for _, a := range addrs {
					one.Addresses = append(one.Addresses, a.String())
				}
			}
			r.Interfaces = append(r.Interfaces, one)
		}
	}
	if b, err := os.ReadFile("/proc/net/route"); err == nil {
		for _, line := range strings.Split(string(b), "\n")[1:] {
			f := strings.Fields(line)
			if len(f) < 8 {
				continue
			}
			metric, _ := strconv.Atoi(f[6])
			r.Routes = append(r.Routes, netRoute{
				Destination: hexIP(f[1]), Gateway: hexIP(f[2]), Mask: hexIP(f[3]),
				Interface: f[0], Metric: metric,
			})
		}
	}
	if b, err := os.ReadFile("/etc/resolv.conf"); err == nil {
		for _, line := range strings.Split(string(b), "\n") {
			f := strings.Fields(line)
			if len(f) >= 2 && f[0] == "nameserver" {
				r.Nameservers = append(r.Nameservers, f[1])
			}
		}
	}
	return r
}

type usageEntry struct {
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
}

type usageReport struct {
	Path    string       `json:"path"`
	Entries []usageEntry `json:"entries"`
}

func dirSize(root string, maxDepth int) int64 {
	var total int64
	_ = filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			rel, _ := filepath.Rel(root, path)
			if rel != "." && strings.Count(filepath.ToSlash(rel), "/") >= maxDepth {
				return filepath.SkipDir
			}
			return nil
		}
		if info, err := d.Info(); err == nil && info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	})
	return total
}

func agentDiskUsage(path string, limit int) usageReport {
	if path == "" {
		path = "/run/data"
	}
	if !filepath.IsAbs(path) || strings.Contains(path, "..") {
		path = "/run/data"
	}
	if limit <= 0 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}
	r := usageReport{Path: path, Entries: []usageEntry{}}
	entries, err := os.ReadDir(path)
	if err != nil {
		return r
	}
	for _, e := range entries {
		full := filepath.Join(path, e.Name())
		info, err := os.Lstat(full)
		if err != nil {
			continue
		}
		var size int64
		if info.IsDir() {
			size = dirSize(full, 2)
		} else if info.Mode().IsRegular() {
			size = info.Size()
		}
		r.Entries = append(r.Entries, usageEntry{Path: full, Bytes: size})
	}
	sort.Slice(r.Entries, func(i, j int) bool {
		if r.Entries[i].Bytes != r.Entries[j].Bytes {
			return r.Entries[i].Bytes > r.Entries[j].Bytes
		}
		return r.Entries[i].Path < r.Entries[j].Path
	})
	if len(r.Entries) > limit {
		r.Entries = r.Entries[:limit]
	}
	return r
}
