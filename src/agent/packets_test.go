// SPDX-License-Identifier: Apache-2.0
package main

import (
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// TestPhoneDevice needs what this repository does not have: a running phone's
// entry, or a stand-in for it, that serves GET /v1/packets at MINIS_GATE and
// takes the token below. Without MINIS_GATE it is skipped. MINIS_TTL_HOST is an
// address more than one hop away. It runs in a Linux container with NET_ADMIN
// and /dev/net/tun, and asks public name servers:
//
//	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go test -c -o agent.test .
//	docker run --rm --cap-add NET_ADMIN --device /dev/net/tun -e MINIS_GATE=<ip>:<port> \
//	  -v $PWD/agent.test:/t alpine sh -c 'apk add iputils bind-tools mtr; /t -test.v -test.run PhoneDevice'
func TestPhoneDevice(t *testing.T) {
	gate := os.Getenv("MINIS_GATE")
	if gate == "" {
		t.Skip("MINIS_GATE is not set")
	}
	log.SetOutput(os.Stdout)
	host, _, _ := net.SplitHostPort(gate)
	sh := func(c string) string {
		b, err := exec.Command("sh", "-c", c).CombinedOutput()
		if err != nil {
			t.Logf("%s: %v", c, err)
		}
		return string(b)
	}
	sh("ip route add " + host + " via $(ip route | awk '/^default/{print $3}')")
	dev, err := openTun()
	if err != nil {
		t.Fatal(err)
	}
	token := "exec-token-0123456789"
	d := &tunnel{dev: dev, token: func() string { return token }, links: map[string]*link{},
		open: func(tok string) (io.Reader, io.WriteCloser, error) {
			c, err := net.Dial("tcp", gate)
			if err != nil {
				return nil, nil, err
			}
			r, err := upgrade(c, tok)
			return r, c, err
		}}
	go d.run()
	setUpLinks()
	go serveDNS()
	time.Sleep(300 * time.Millisecond)
	for _, c := range []struct{ cmd, want string }{
		{"ping -c 3 -i 0.2 -W 3 one.one.one.one", "3 received"},
		{"ping -c 2 -i 0.2 -W 3 -s 1400 223.5.5.5", "2 received"},
		{"busybox ping -c 2 -W 3 223.5.5.5", "2 packets received"},
		{"ping -c 1 -W 3 phone.minis", "1 received"},
		{"dig +short +time=3 @223.5.5.5 one.one.one.one A", "1.1.1.1"},
		{"dig +short +time=3 @dns.google one.one.one.one A", "1.0.0.1"},
		{"dig +tries=1 +time=5 @127.0.0.1 -p 53 x.test A", "198.18."},
		{"dig +tries=1 +time=5 -p 9 @phone.minis x.test", "refused"},
		{"dig +tries=1 +time=5 -p 443 @1.1.1.1 x.test", "refused"},
		{"ping -c 1 -W 3 -t 1 " + os.Getenv("MINIS_TTL_HOST"), "Time to live exceeded"},
		{"traceroute -I -n -q 1 -w 2 -m 6 " + os.Getenv("MINIS_TTL_HOST"), os.Getenv("MINIS_TTL_HOST") + "  "},
	} {
		out := sh(c.cmd)
		ok := strings.Contains(out, c.want)
		t.Logf("%v %s\n%s", ok, c.cmd, out)
		if !ok {
			t.Errorf("%s: no %q", c.cmd, c.want)
		}
	}
	token = ""
	d.mu.Lock()
	for k := range d.links {
		delete(d.links, k)
	}
	d.mu.Unlock()
	if out := sh("ping -c 1 -W 1 223.5.5.5"); !strings.Contains(out, "0 received") {
		t.Error("no command runs, but: ", out)
	}
}
