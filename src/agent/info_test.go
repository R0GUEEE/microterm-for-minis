// SPDX-License-Identifier: Apache-2.0
package main

import (
	"encoding/json"
	"testing"
)

func TestAgentInfo(t *testing.T) {
	info := agentInfo()
	if info["version"] != 4 {
		t.Fatalf("version = %v, want 4", info["version"])
	}
	if info["arch"] != "arm64" {
		t.Fatalf("arch = %v, want arm64", info["arch"])
	}
	if _, ok := info["osRelease"].(map[string]string); !ok {
		t.Fatalf("osRelease missing: %v", info["osRelease"])
	}
	if _, ok := info["memory"].(map[string]any); !ok {
		t.Fatalf("memory missing: %v", info["memory"])
	}
	if b, err := json.Marshal(info); err != nil || len(b) < 40 {
		t.Fatalf("marshal: %v, %s", err, b)
	}
}

func TestAgentPs(t *testing.T) {
	procs := agentPs(5)
	if len(procs) == 0 || len(procs) > 5 {
		t.Fatalf("got %d processes", len(procs))
	}
	for i, p := range procs {
		if p.PID <= 0 || p.RSS < 0 || p.Comm == "" {
			t.Fatalf("bad entry %d: %+v", i, p)
		}
		if i > 0 && procs[i-1].RSS < p.RSS {
			t.Fatalf("not sorted by RSS: %+v before %+v", procs[i-1], p)
		}
	}
	if len(agentPs(200)) > 100 {
		t.Fatal("limit not capped")
	}
}
