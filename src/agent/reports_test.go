// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"testing"
)

func TestAgentServices(t *testing.T) {
	s := agentServices()
	if s.Runlevels == nil || s.Started == nil || s.Services == nil {
		t.Fatal("nil report field")
	}
	if b, err := json.Marshal(s); err != nil || len(b) < 2 {
		t.Fatalf("marshal: %v, %s", err, b)
	}
}

func TestAgentNet(t *testing.T) {
	n := agentNet()
	if n.Interfaces == nil || n.Routes == nil || n.Nameservers == nil {
		t.Fatal("nil report field")
	}
	if got := hexIP("0100007f"); got != "127.0.0.1" {
		t.Fatalf("hexIP = %q, want 127.0.0.1", got)
	}
	if got := hexIP("zzzzzzzz"); got != "" {
		t.Fatalf("hexIP bad = %q, want empty", got)
	}
}

func TestAgentDiskUsage(t *testing.T) {
	u := agentDiskUsage("/proc", 5)
	if u.Path != "/proc" || len(u.Entries) == 0 || len(u.Entries) > 5 {
		t.Fatalf("bad usage report: %+v", u)
	}
	for i := 1; i < len(u.Entries); i++ {
		if u.Entries[i-1].Bytes < u.Entries[i].Bytes {
			t.Fatalf("not sorted: %+v", u.Entries)
		}
	}
	if got := agentDiskUsage("relative/../x", 5); got.Path != "/run/data" {
		t.Fatalf("unsafe path not normalized: %q", got.Path)
	}
}
