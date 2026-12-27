// SPDX-License-Identifier: Apache-2.0
package main

// The machine has no network card. Programs still connect as they always do:
//
//   - every name resolves (127.0.0.1:53) to an address of 198.18.0.0/15 made up
//     for it, so the phone looks the name up itself, Tailscale names included;
//   - every TCP connection that leaves is redirected (nftables) to
//     127.0.0.1:relayPort, which asks the phone's entry to connect there
//     (CONNECT) with the token of a running command;
//   - 127.0.0.1:entryPort is the phone's entry itself: files, commands, proxy;
//   - UDP and ping leave by the device phone0 (packets.go).

import (
	"bufio"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/net/dns/dnsmessage"
)

const (
	entryPort = 7080
	relayPort = 7081
)

const nftRules = `
table ip minis
delete table ip minis
table ip minis {
  chain out {
    type nat hook output priority -100; policy accept;
    ip daddr { 127.0.0.0/8, 10.0.2.15 } return
    meta l4proto tcp redirect to :7081
  }
}
`

// setUpLinks needs the system (busybox), setUpRedirect also nftables.
func setUpLinks() {
	for _, c := range []string{
		"ip link set lo up",
		"ip addr replace 10.0.2.15/32 dev lo",
		"ip link set " + tunName + " mtu " + strconv.Itoa(tunMTU) + " up || true",
		"ip route replace default dev " + tunName + " src 10.0.2.15 || ip route replace default dev lo src 10.0.2.15",
	} {
		if out, err := exec.Command("sh", "-c", c).CombinedOutput(); err != nil {
			log.Printf("%s: %v %s", c, err, out)
		}
	}
	_ = os.WriteFile("/etc/resolv.conf", []byte("nameserver 127.0.0.1\n"), 0o644)
}

func setUpRedirect() {
	nft := exec.Command("nft", "-f", "-")
	nft.Stdin = strings.NewReader(nftRules)
	if out, err := nft.CombinedOutput(); err != nil {
		log.Printf("nft: %v %s", err, out)
	}
}

func setUpNetwork(m *mux) {
	servePackets(m) // makes the device
	if haveSystem() {
		setUpLinks()
	}
	go serveDNS()
	go listen(entryPort, func(c *net.TCPConn) {
		if s, err := m.open(map[string]string{"k": "phone"}); err == nil {
			splice(c, s, s)
		} else {
			c.Close()
		}
	})
	go listen(relayPort, func(c *net.TCPConn) { relay(m, c) })
	go listen(proxyPort, func(c *net.TCPConn) { proxyConnect(m, c) })
}

func listen(port int, f func(*net.TCPConn)) {
	ln, err := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		log.Printf("listen %d: %v", port, err)
		return
	}
	for {
		c, err := ln.Accept()
		if err != nil {
			time.Sleep(50 * time.Millisecond)
			continue
		}
		go f(c.(*net.TCPConn))
	}
}

// --- names ---

type nameTable struct {
	mu     sync.Mutex
	byName map[string]uint32
	byAddr map[uint32]string
	next   uint32
}

var names = nameTable{byName: map[string]uint32{}, byAddr: map[uint32]string{}}

const fakeBase, fakeSize = 198<<24 | 18<<16, 1 << 17

func (t *nameTable) addr(name string) [4]byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	a, ok := t.byName[name]
	if !ok {
		t.next = t.next%(fakeSize-2) + 1
		a = fakeBase + t.next
		if old, used := t.byAddr[a]; used {
			delete(t.byName, old)
		}
		t.byName[name], t.byAddr[a] = a, name
	}
	return [4]byte(binary.BigEndian.AppendUint32(nil, a))
}

func (t *nameTable) name(ip [4]byte) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.byAddr[binary.BigEndian.Uint32(ip[:])]
}

func serveDNS() {
	go func() {
		ln, err := net.Listen("tcp4", "127.0.0.1:53")
		if err != nil {
			return
		}
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				for {
					var n uint16
					if binary.Read(c, binary.BigEndian, &n) != nil {
						return
					}
					q := make([]byte, n)
					if _, err := io.ReadFull(c, q); err != nil {
						return
					}
					a := answer(q)
					if a == nil {
						return
					}
					_, _ = c.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(a))), a...))
				}
			}()
		}
	}()
	c, err := net.ListenPacket("udp4", "127.0.0.1:53")
	if err != nil {
		log.Printf("dns: %v", err)
		return
	}
	b := make([]byte, 4096)
	for {
		n, from, err := c.ReadFrom(b)
		if err != nil {
			return
		}
		if a := answer(b[:n]); a != nil {
			_, _ = c.WriteTo(a, from)
		}
	}
}

func answer(q []byte) []byte {
	var p dnsmessage.Parser
	h, err := p.Start(q)
	if err != nil {
		return nil
	}
	question, err := p.Question()
	if err != nil {
		return nil
	}
	m := dnsmessage.Message{
		Header:    dnsmessage.Header{ID: h.ID, Response: true, RecursionDesired: h.RecursionDesired, RecursionAvailable: true},
		Questions: []dnsmessage.Question{question},
	}
	name := strings.ToLower(strings.TrimSuffix(question.Name.String(), "."))
	switch {
	case name == "localhost" && question.Type == dnsmessage.TypeA:
		m.Answers = []dnsmessage.Resource{aRecord(question, [4]byte{127, 0, 0, 1})}
	case strings.HasSuffix(name, ".arpa") || !strings.Contains(name, ".") && question.Type != dnsmessage.TypeA:
		m.RCode = dnsmessage.RCodeNameError
	case question.Type == dnsmessage.TypeA:
		m.Answers = []dnsmessage.Resource{aRecord(question, names.addr(name))}
	}
	b, err := m.Pack()
	if err != nil {
		return nil
	}
	return b
}

func aRecord(q dnsmessage.Question, ip [4]byte) dnsmessage.Resource {
	return dnsmessage.Resource{
		Header: dnsmessage.ResourceHeader{Name: q.Name, Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET, TTL: 60},
		Body:   &dnsmessage.AResource{A: ip},
	}
}

// --- connections ---

func originalDst(c *net.TCPConn) (ip [4]byte, port uint16, err error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return ip, 0, err
	}
	var sa syscall.RawSockaddrInet4
	size := uint32(unsafe.Sizeof(sa))
	cerr := raw.Control(func(fd uintptr) {
		_, _, e := syscall.Syscall6(syscall.SYS_GETSOCKOPT, fd, syscall.SOL_IP, 80, // SO_ORIGINAL_DST
			uintptr(unsafe.Pointer(&sa)), uintptr(unsafe.Pointer(&size)), 0)
		if e != 0 {
			err = e
		}
	})
	if cerr != nil {
		err = cerr
	}
	p := (*[2]byte)(unsafe.Pointer(&sa.Port))
	return sa.Addr, binary.BigEndian.Uint16(p[:]), err
}

func relay(m *mux, c *net.TCPConn) {
	refuse := func(format string, a ...any) {
		log.Printf(format, a...)
		c.SetLinger(0)
		c.Close()
	}
	ip, port, err := originalDst(c)
	if err != nil {
		refuse("original address: %v", err)
		return
	}
	host := names.name(ip)
	if host == "" {
		host = netip.AddrFrom4(ip).String()
	}
	br, s, err := dialPhone(m, net.JoinHostPort(host, strconv.Itoa(int(port))))
	if err != nil {
		refuse("%v", err)
		return
	}
	splice(c, br, s)
}

// dialPhone has the phone connect to target, with a running command's token.
func dialPhone(m *mux, target string) (*bufio.Reader, *stream, error) {
	token := runs.networkToken()
	if token == "" {
		return nil, nil, fmt.Errorf("%s: no running command may use the phone's network", target)
	}
	s, err := m.open(map[string]string{"k": "phone"})
	if err != nil {
		return nil, nil, fmt.Errorf("%s: %w", target, err)
	}
	fmt.Fprintf(s, "CONNECT %s HTTP/1.1\r\nHost: %s\r\nProxy-Authorization: Basic %s\r\n\r\n", target, target,
		base64.StdEncoding.EncodeToString([]byte("minis:"+token)))
	br := bufio.NewReaderSize(s, 32<<10)
	r, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		s.close("")
		return nil, nil, fmt.Errorf("%s: %w", target, err)
	}
	if r.StatusCode != http.StatusOK {
		why, _ := io.ReadAll(io.LimitReader(r.Body, 500))
		s.close("")
		return nil, nil, fmt.Errorf("%s: %d %s", target, r.StatusCode, strings.TrimSpace(string(why)))
	}
	return br, s, nil
}

// splice joins a local connection and a stream, each direction ending by
// itself. The stream is read through r, which may hold its first bytes.
func splice(c *net.TCPConn, r io.Reader, s *stream) {
	s.mu.Lock()
	s.onGone = func() { c.SetLinger(0); c.Close() }
	s.mu.Unlock()
	done := make(chan struct{})
	go func() {
		_, _ = io.CopyBuffer(struct{ io.Writer }{s}, struct{ io.Reader }{c}, make([]byte, maxFrame))
		_ = s.CloseWrite()
		close(done)
	}()
	_, _ = io.CopyBuffer(struct{ io.Writer }{c}, struct{ io.Reader }{r}, make([]byte, maxFrame))
	_ = c.CloseWrite()
	<-done
	s.mu.Lock()
	s.onGone = nil
	s.mu.Unlock()
	s.close("")
	c.Close()
}
