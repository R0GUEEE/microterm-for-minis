// SPDX-License-Identifier: Apache-2.0
package main

// UDP and ping. What is no TCP leaves by a network device of this program
// (phone0), the default route: each packet is read here and its datagram sent
// over a stream to the phone's entry (GET /v1/packets, answered by the app),
// which has it leave from the phone. Answers come back as packets of the
// address the program sent to, made-up ones (net.go) included.
//
// A stream belongs to a running command's token, like a TCP connection, and
// ends with it. UDP port 443 is refused: programs then use HTTP/2 over TCP,
// which this way carries better than QUIC.

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	tunName = "phone0"
	tunMTU  = 9000 // what Apple sends in one UDP datagram at most, about

	kOpenUDP, kOpenPing, kData, kClose = 1, 2, 3, 4

	protoICMP, protoUDP = 1, 17
)

type addr4 = [4]byte

// flow is a program's socket and where it sends.
type flow struct {
	proto        byte
	src, dst     addr4
	sport, dport uint16 // ping: the identifier, 0
}

// link is a stream to the phone for one command's token.
type link struct {
	token string
	out   chan []byte // frames, one datagram's in each
	err   error       // why there is none; tried again after a while
	since time.Time
	next  uint32
	ids   map[flow]uint32
	flows map[uint32]flow
}

type tunnel struct {
	dev   io.ReadWriter
	token func() string
	open  func(token string) (io.Reader, io.WriteCloser, error)
	mu    sync.Mutex
	links map[string]*link
}

func openTun() (*os.File, error) {
	fd, err := syscall.Open("/dev/net/tun", syscall.O_RDWR|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	var r struct {
		name  [syscall.IFNAMSIZ]byte
		flags uint16
		_     [22]byte
	}
	copy(r.name[:], tunName)
	r.flags = syscall.IFF_TUN | syscall.IFF_NO_PI
	if _, _, e := syscall.Syscall(syscall.SYS_IOCTL, uintptr(fd), syscall.TUNSETIFF, uintptr(unsafe.Pointer(&r))); e != 0 {
		_ = syscall.Close(fd)
		return nil, e
	}
	return os.NewFile(uintptr(fd), tunName), nil
}

func servePackets(m *mux) {
	dev, err := openTun()
	if err != nil {
		log.Printf("no UDP, no ping: %v", err)
		return
	}
	t := &tunnel{dev: dev, token: runs.networkToken, links: map[string]*link{},
		open: func(token string) (io.Reader, io.WriteCloser, error) { return openPackets(m, token) }}
	go t.run()
}

func openPackets(m *mux, token string) (io.Reader, io.WriteCloser, error) {
	s, err := m.open(map[string]string{"k": "phone"})
	if err != nil {
		return nil, nil, err
	}
	br, err := upgrade(s, token)
	if err != nil {
		s.close("")
		return nil, nil, err
	}
	return br, closer{s}, nil
}

type closer struct{ *stream }

func (c closer) Close() error { c.close(""); return nil }

func upgrade(s io.ReadWriter, token string) (*bufio.Reader, error) {
	fmt.Fprintf(s, "GET /v1/packets HTTP/1.1\r\nHost: phone\r\nAuthorization: Bearer %s\r\nConnection: Upgrade\r\nUpgrade: minis-packets\r\n\r\n", token)
	br := bufio.NewReaderSize(s, 32<<10)
	r, err := http.ReadResponse(br, nil)
	if err != nil {
		return nil, err
	}
	if r.StatusCode != http.StatusSwitchingProtocols {
		if r.StatusCode == http.StatusNotFound {
			return nil, errors.New("this version of the app carries no UDP and no ping")
		}
		return nil, errors.New(r.Status)
	}
	return br, nil
}

func (t *tunnel) run() {
	b := make([]byte, 65536)
	for {
		n, err := t.dev.Read(b)
		if err != nil {
			log.Printf("%s: %v", tunName, err)
			return
		}
		t.packet(b[:n])
	}
}

// packet takes one that a program sends.
func (t *tunnel) packet(p []byte) {
	if len(p) < 20 || p[0]>>4 != 4 {
		return
	}
	h, total := int(p[0]&15)*4, int(binary.BigEndian.Uint16(p[2:]))
	if h < 20 || total < h+8 || total > len(p) || binary.BigEndian.Uint16(p[6:])&0x3fff != 0 { // no fragments
		return
	}
	body := p[h:total]
	f := flow{proto: p[9], src: addr4(p[12:16]), dst: addr4(p[16:20])}
	if a := netip.AddrFrom4(f.dst); a.IsMulticast() || f.dst == (addr4{255, 255, 255, 255}) {
		return
	}
	var data []byte
	switch {
	case f.proto == protoUDP:
		f.sport, f.dport = binary.BigEndian.Uint16(body), binary.BigEndian.Uint16(body[2:])
		if f.dport == 443 {
			t.unreachable(f, 3)
			return
		}
		data = body[8:]
	case f.proto == protoICMP && body[0] == 8:
		f.sport = binary.BigEndian.Uint16(body[4:])
		data = append([]byte{body[6], body[7], p[8]}, body[8:]...)
	default:
		return
	}
	if why := t.send(f, data); why != nil {
		log.Printf("%s: %v", t.name(f), why)
		t.unreachable(f, 13)
	}
}

func (t *tunnel) name(f flow) string {
	host := names.name(f.dst)
	if host == "" {
		host = netip.AddrFrom4(f.dst).String()
	}
	if f.proto == protoUDP {
		return host + ":" + strconv.Itoa(int(f.dport))
	}
	return host
}

func frame(b []byte, kind byte, id uint32, body []byte) []byte {
	b = binary.BigEndian.AppendUint16(b, uint16(5+len(body)))
	b = binary.BigEndian.AppendUint32(append(b, kind), id)
	return append(b, body...)
}

func (t *tunnel) send(f flow, data []byte) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	var l *link
	for _, x := range t.links { // an open flow stays where it is
		if _, ok := x.ids[f]; ok && x.err == nil {
			l = x
		}
	}
	if l == nil {
		token := t.token()
		if token == "" {
			return errors.New("no running command may use the phone's network")
		}
		if l = t.links[token]; l != nil && l.err != nil {
			if time.Since(l.since) < 5*time.Second {
				return l.err
			}
			l = nil
		}
		if l == nil {
			for k, x := range t.links {
				if x.err != nil {
					delete(t.links, k)
				}
			}
			l = &link{token: token, out: make(chan []byte, 256), ids: map[flow]uint32{}, flows: map[uint32]flow{}}
			t.links[token] = l
			go t.serve(l)
		}
	}
	id, known := l.ids[f]
	var b []byte
	if !known {
		l.next++
		id = l.next
		kind := byte(kOpenUDP)
		if f.proto == protoICMP {
			kind = kOpenPing
		}
		b = frame(b, kind, id, []byte(t.name(f)))
	}
	select {
	case l.out <- frame(b, kData, id, data):
		l.ids[f], l.flows[id] = id, f
	default: // more than the way to the phone takes: dropped
	}
	return nil
}

func (t *tunnel) serve(l *link) {
	r, w, err := t.open(l.token)
	if err == nil {
		done := make(chan struct{})
		go func() {
			for {
				select {
				case b := <-l.out:
					if _, err := w.Write(b); err != nil {
						return
					}
				case <-done:
					return
				}
			}
		}()
		t.answers(l, r)
		close(done)
		_ = w.Close()
	}
	t.mu.Lock()
	var waiting []flow
	if err != nil { // kept for a while: not asked again for every packet
		log.Printf("UDP and ping: %v", err)
		l.err, l.since = err, time.Now()
		for f := range l.ids {
			waiting = append(waiting, f)
		}
		l.ids, l.flows = map[flow]uint32{}, map[uint32]flow{}
	} else {
		delete(t.links, l.token)
	}
	t.mu.Unlock()
	for _, f := range waiting {
		t.unreachable(f, 13)
	}
}

func (t *tunnel) answers(l *link, r io.Reader) {
	var h [7]byte
	for {
		if _, err := io.ReadFull(r, h[:]); err != nil {
			return
		}
		n := int(binary.BigEndian.Uint16(h[:])) - 5
		if n < 0 {
			return
		}
		b := make([]byte, n)
		if _, err := io.ReadFull(r, b); err != nil {
			return
		}
		id := binary.BigEndian.Uint32(h[3:])
		t.mu.Lock()
		f, ok := l.flows[id]
		if h[2] == kClose && ok {
			delete(l.flows, id)
			if l.ids[f] == id {
				delete(l.ids, f)
			}
		}
		t.mu.Unlock()
		switch {
		case !ok:
		case h[2] == kData && f.proto == protoUDP:
			t.udp(f, b)
		case h[2] == kData:
			t.pong(f, b)
		case h[2] == kClose && string(b) == "refused":
			t.unreachable(f, 3)
		case h[2] == kClose && len(b) > 0:
			log.Printf("%s: %s", t.name(f), b)
			t.unreachable(f, 1)
		}
	}
}

// --- packets for a program ---

func checksum(b []byte) uint16 {
	var s uint32
	for i := 0; i+1 < len(b); i += 2 {
		s += uint32(b[i])<<8 | uint32(b[i+1])
	}
	if len(b)&1 == 1 {
		s += uint32(b[len(b)-1]) << 8
	}
	for s > 0xffff {
		s = s>>16 + s&0xffff
	}
	return ^uint16(s)
}

func ipv4(proto byte, src, dst addr4, body []byte) []byte {
	p := make([]byte, 20, 20+len(body))
	p[0], p[8], p[9] = 0x45, 64, proto
	binary.BigEndian.PutUint16(p[2:], uint16(20+len(body)))
	copy(p[12:], src[:])
	copy(p[16:], dst[:])
	binary.BigEndian.PutUint16(p[10:], checksum(p))
	return append(p, body...)
}

func icmpMessage(kind, code byte, rest uint32, data []byte) []byte {
	m := binary.BigEndian.AppendUint32([]byte{kind, code, 0, 0}, rest)
	m = append(m, data...)
	binary.BigEndian.PutUint16(m[2:], checksum(m))
	return m
}

func (t *tunnel) udp(f flow, data []byte) {
	if len(data) > 65535-28 {
		return
	}
	u := binary.BigEndian.AppendUint16(nil, f.dport)
	u = binary.BigEndian.AppendUint16(u, f.sport)
	u = binary.BigEndian.AppendUint16(u, uint16(8+len(data)))
	u = append(u, 0, 0) // no checksum: it comes from here
	_, _ = t.dev.Write(ipv4(protoUDP, f.dst, f.src, append(u, data...)))
}

// pong is an answer, or an error on the way there: type, code, sequence, the
// sender's address, data.
func (t *tunnel) pong(f flow, b []byte) {
	if len(b) < 5 || len(b) < 5+int(b[4]) {
		return
	}
	seq, from, data := binary.BigEndian.Uint16(b[2:]), b[5:5+int(b[4])], b[5+int(b[4]):]
	id := uint32(f.sport)<<16 | uint32(seq)
	if b[0] == 0 {
		_, _ = t.dev.Write(ipv4(protoICMP, f.dst, f.src, icmpMessage(0, 0, id, data)))
		return
	}
	src := f.dst
	if len(from) == 4 {
		src = addr4(from)
	}
	sent := ipv4(protoICMP, f.src, f.dst, icmpMessage(8, 0, id, nil))
	_, _ = t.dev.Write(ipv4(protoICMP, src, f.src, icmpMessage(b[0], b[1], 0, sent)))
}

// unreachable tells the program that its datagram went nowhere: 1 the host,
// 3 the port, 13 not allowed.
func (t *tunnel) unreachable(f flow, code byte) {
	if f.proto == protoICMP {
		return // a ping that gets no answer says so itself
	}
	u := binary.BigEndian.AppendUint16(nil, f.sport)
	u = binary.BigEndian.AppendUint16(u, f.dport)
	u = append(u, 0, 8, 0, 0)
	_, _ = t.dev.Write(ipv4(protoICMP, f.dst, f.src, icmpMessage(3, code, 0, ipv4(protoUDP, f.src, f.dst, u))))
}
