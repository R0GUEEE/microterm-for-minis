// SPDX-License-Identifier: Apache-2.0
package main

// What can be checked without a phone, a network and a machine: the streams to
// the page, the made-up names, and UDP and ping as packets. The program is for
// Linux only, so these tests are too:
//
//	CGO_ENABLED=0 GOOS=linux go test -c -o agent.test .
//	docker run --rm --network none -v "$PWD/agent.test:/t:ro" alpine /t -test.v

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// --- the page's side of the pipe ---

type testFrame struct {
	kind byte
	id   uint32
	body []byte
}

type testPage struct {
	t      *testing.T
	in     *io.PipeWriter // to the mux
	frames chan testFrame // from the mux
}

func newTestPage(t *testing.T, accept func(*stream, []byte)) (*testPage, *mux) {
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	p := &testPage{t: t, in: inW, frames: make(chan testFrame, 1000)}
	go func() {
		for {
			var h [9]byte
			if _, err := io.ReadFull(outR, h[:]); err != nil {
				return
			}
			b := make([]byte, binary.LittleEndian.Uint32(h[5:]))
			if _, err := io.ReadFull(outR, b); err != nil {
				return
			}
			p.frames <- testFrame{h[0], binary.LittleEndian.Uint32(h[1:]), b}
		}
	}()
	m := newMux(outW)
	m.accept = accept
	m.reset = func([]byte) any { return map[string]int{"version": 3} }
	go m.serve(inR)
	t.Cleanup(func() { inW.Close(); outR.Close() })
	return p, m
}

func (p *testPage) send(kind byte, id uint32, body []byte) {
	b := binary.LittleEndian.AppendUint32([]byte{kind}, id)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(body)))
	if _, err := p.in.Write(append(b, body...)); err != nil {
		p.t.Fatal(err)
	}
}

// next is the next frame of this kind and stream; others are left out.
func (p *testPage) next(kind byte, id uint32) []byte {
	p.t.Helper()
	for end := time.After(5 * time.Second); ; {
		select {
		case f := <-p.frames:
			if f.kind == kind && f.id == id {
				return f.body
			}
		case <-end:
			p.t.Fatalf("no frame of type %d in stream %d", kind, id)
		}
	}
}

func TestReset(t *testing.T) {
	ended := make(chan error, 1)
	p, _ := newTestPage(t, func(s *stream, _ []byte) {
		go func() { _, err := io.ReadAll(s); ended <- err }()
	})
	p.send(fOpen, 1, []byte("{}"))
	p.send(fReset, 0, []byte("{}"))
	var hello struct{ Version int }
	if err := json.Unmarshal(p.next(fHello, 0), &hello); err != nil || hello.Version != 3 {
		t.Fatalf("hello: %+v %v", hello, err)
	}
	if err := <-ended; err == nil {
		t.Error("a stream outlived the reset")
	}
}

func TestEcho(t *testing.T) {
	p, _ := newTestPage(t, func(s *stream, what []byte) {
		go func() {
			b, _ := io.ReadAll(s)
			_, _ = s.Write(append(what, b...))
			end(s, 7)
		}()
	})
	p.send(fOpen, 1, []byte("open "))
	p.send(fData, 1, []byte("one "))
	p.send(fData, 1, []byte("two"))
	p.send(fEOF, 1, nil)
	if b := p.next(fData, 1); string(b) != "open one two" {
		t.Errorf("got %q", b)
	}
	if b := p.next(fEOF, 1); string(b) != `{"exit":7}` {
		t.Errorf("exit: %s", b)
	}
	p.next(fClose, 1)
}

// A side sends no more than the window until the other has taken something.
func TestWindow(t *testing.T) {
	const size = window + 1000
	wrote := make(chan error, 1)
	p, _ := newTestPage(t, func(s *stream, _ []byte) {
		go func() { _, err := s.Write(make([]byte, size)); wrote <- err }()
	})
	p.send(fOpen, 1, []byte("{}"))
	got := 0
	for got < window {
		b := p.next(fData, 1)
		if len(b) > maxFrame {
			t.Fatalf("a frame of %d bytes", len(b))
		}
		got += len(b)
	}
	select {
	case <-wrote:
		t.Fatal("the window was not kept")
	case <-time.After(100 * time.Millisecond):
	}
	p.send(fAck, 1, binary.LittleEndian.AppendUint32(nil, 1000))
	if got += len(p.next(fData, 1)); got != size {
		t.Errorf("%d bytes of %d", got, size)
	}
	if err := <-wrote; err != nil {
		t.Error(err)
	}
}

func TestClosedByThePage(t *testing.T) {
	gone := make(chan struct{})
	p, _ := newTestPage(t, func(s *stream, _ []byte) { s.onGone = func() { close(gone) } })
	p.send(fOpen, 1, []byte("{}"))
	p.send(fClose, 1, []byte("stopped"))
	select {
	case <-gone:
	case <-time.After(5 * time.Second):
		t.Error("the stream does not know that it is over")
	}
}

// --- names ---

func question(t *testing.T, name string, kind dnsmessage.Type) dnsmessage.Message {
	t.Helper()
	q := dnsmessage.Message{Header: dnsmessage.Header{ID: 77, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name), Type: kind, Class: dnsmessage.ClassINET}}}
	b, err := q.Pack()
	if err != nil {
		t.Fatal(err)
	}
	var a dnsmessage.Message
	if err := a.Unpack(answer(b)); err != nil {
		t.Fatal(err)
	}
	if a.ID != 77 || !a.Response {
		t.Errorf("%s: not an answer to this question", name)
	}
	return a
}

func TestNames(t *testing.T) {
	address := func(name string) [4]byte {
		a := question(t, name, dnsmessage.TypeA)
		if len(a.Answers) != 1 {
			t.Fatalf("%s: %d answers", name, len(a.Answers))
		}
		return a.Answers[0].Body.(*dnsmessage.AResource).A
	}
	one, two := address("one.example."), address("two.example.")
	if one == two || one != address("ONE.example.") {
		t.Error("each name has one address of its own")
	}
	if one[0] != 198 || one[1]&^1 != 18 {
		t.Errorf("%v is not in 198.18.0.0/15", one)
	}
	if n := names.name(one); n != "one.example" {
		t.Errorf("%v is %q", one, n)
	}
	if a := address("localhost."); a != [4]byte{127, 0, 0, 1} {
		t.Errorf("localhost is %v", a)
	}
	if a := question(t, "one.example.", dnsmessage.TypeAAAA); len(a.Answers) != 0 || a.RCode != dnsmessage.RCodeSuccess {
		t.Error("a name has no IPv6 address, but it exists")
	}
	if a := question(t, "1.0.18.198.in-addr.arpa.", dnsmessage.TypePTR); a.RCode != dnsmessage.RCodeNameError {
		t.Error("addresses have no names")
	}
	if answer([]byte("no question")) != nil {
		t.Error("an answer to nonsense")
	}
}

// --- UDP and ping ---

type testDevice struct{ out chan []byte }

func (d testDevice) Read([]byte) (int, error) { select {} }
func (d testDevice) Write(p []byte) (int, error) {
	d.out <- bytes.Clone(p)
	return len(p), nil
}

func (d testDevice) next(t *testing.T) []byte {
	t.Helper()
	select {
	case p := <-d.out:
		if checksum(p[:20]) != 0 {
			t.Error("the header's checksum is wrong")
		}
		return p
	case <-time.After(5 * time.Second):
		t.Fatal("no packet for the program")
		return nil
	}
}

type testWriter struct{ *io.PipeWriter }

var here, there = addr4{10, 0, 2, 15}, addr4{192, 0, 2, 1}

func udpPacket(sport, dport uint16, data string) []byte {
	u := binary.BigEndian.AppendUint16(nil, sport)
	u = binary.BigEndian.AppendUint16(u, dport)
	u = binary.BigEndian.AppendUint16(u, uint16(8+len(data)))
	return ipv4(protoUDP, here, there, append(append(u, 0, 0), data...))
}

// newTestTunnel gives the tunnel and the phone's side of its one stream.
func newTestTunnel(token string, fail error) (*tunnel, testDevice, *io.PipeReader, *io.PipeWriter) {
	dev := testDevice{make(chan []byte, 100)}
	fromR, fromW := io.Pipe()
	toR, toW := io.Pipe()
	return &tunnel{dev: dev, token: func() string { return token }, links: map[string]*link{},
		open: func(string) (io.Reader, io.WriteCloser, error) { return toR, testWriter{fromW}, fail }}, dev, fromR, toW
}

func readPhoneFrame(t *testing.T, r io.Reader) (kind byte, id uint32, body []byte) {
	t.Helper()
	var h [7]byte
	if _, err := io.ReadFull(r, h[:]); err != nil {
		t.Fatal(err)
	}
	body = make([]byte, int(binary.BigEndian.Uint16(h[:]))-5)
	if _, err := io.ReadFull(r, body); err != nil {
		t.Fatal(err)
	}
	return h[2], binary.BigEndian.Uint32(h[3:]), body
}

func TestUDP(t *testing.T) {
	d, dev, from, to := newTestTunnel("token", nil)
	d.packet(udpPacket(4000, 53, "ask"))
	kind, id, body := readPhoneFrame(t, from)
	if kind != kOpenUDP || string(body) != "192.0.2.1:53" {
		t.Fatalf("opened %d %q", kind, body)
	}
	if k, i, b := readPhoneFrame(t, from); k != kData || i != id || string(b) != "ask" {
		t.Fatalf("sent %d %d %q", k, i, b)
	}
	d.packet(udpPacket(4000, 53, "again")) // the same flow
	if k, i, b := readPhoneFrame(t, from); k != kData || i != id || string(b) != "again" {
		t.Fatalf("sent %d %d %q", k, i, b)
	}
	_, _ = to.Write(frame(nil, kData, id, []byte("told")))
	p := dev.next(t)
	if addr4(p[12:16]) != there || addr4(p[16:20]) != here || binary.BigEndian.Uint16(p[20:]) != 53 ||
		binary.BigEndian.Uint16(p[22:]) != 4000 || string(p[28:]) != "told" {
		t.Errorf("answer: % x", p)
	}
	_, _ = to.Write(frame(nil, kClose, id, []byte("refused")))
	if p := dev.next(t); p[20] != 3 || p[21] != 3 || checksum(p[20:]) != 0 {
		t.Errorf("not port unreachable: % x", p)
	}
}

func TestPing(t *testing.T) {
	d, dev, from, to := newTestTunnel("token", nil)
	d.packet(ipv4(protoICMP, here, there, icmpMessage(8, 0, 9<<16|2, []byte("data"))))
	kind, id, body := readPhoneFrame(t, from)
	if kind != kOpenPing || string(body) != "192.0.2.1" {
		t.Fatalf("opened %d %q", kind, body)
	}
	if _, _, b := readPhoneFrame(t, from); !bytes.Equal(b, append([]byte{0, 2, 64}, "data"...)) { // sequence, hops
		t.Fatalf("sent % x", b)
	}
	_, _ = to.Write(frame(nil, kData, id, append([]byte{0, 0, 0, 2, 4, 192, 0, 2, 1}, "data"...)))
	p := dev.next(t)
	if p[9] != protoICMP || p[20] != 0 || binary.BigEndian.Uint16(p[24:]) != 9 || binary.BigEndian.Uint16(p[26:]) != 2 ||
		string(p[28:]) != "data" || checksum(p[20:]) != 0 {
		t.Errorf("answer: % x", p)
	}
}

// What is not carried is refused at once, so that programs need not wait.
func TestRefused(t *testing.T) {
	code := func(d *tunnel, dev testDevice, p []byte) byte {
		d.packet(p)
		a := dev.next(t)
		if a[9] != protoICMP || a[20] != 3 {
			t.Fatalf("not unreachable: % x", a)
		}
		return a[21]
	}
	d, dev, _, _ := newTestTunnel("token", nil)
	if c := code(d, dev, udpPacket(4000, 443, "quic")); c != 3 {
		t.Errorf("QUIC: %d", c)
	}
	d, dev, _, _ = newTestTunnel("", nil)
	if c := code(d, dev, udpPacket(4000, 53, "ask")); c != 13 {
		t.Errorf("no command runs: %d", c)
	}
	d, dev, _, _ = newTestTunnel("token", errors.New("no"))
	if c := code(d, dev, udpPacket(4000, 53, "ask")); c != 13 {
		t.Errorf("the phone refuses: %d", c)
	}
}
