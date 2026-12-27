// SPDX-License-Identifier: Apache-2.0
package main

// Streams over one byte pipe (a virtio port) between this machine and the page
// it runs in. A frame is: type (1), stream (4), length (4), payload; numbers
// are little endian. The page opens odd streams, this side even ones.
//
// Each stream has a window: a side sends at most `window` bytes that the other
// has not taken. The emulator drops input beyond 256 KB, so the page also stays
// below that with what this machine has not read from the pipe.

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"sync"
)

const (
	fOpen  = 1 // JSON: what is wanted
	fData  = 2
	fErr   = 3 // a command's stderr
	fEOF   = 4 // no more data from the sender; a command: JSON {"exit"}
	fClose = 5 // the stream is over for both; payload: why
	fAck   = 6 // uint32: bytes taken; stream 0: bytes this machine read from the pipe
	fReset = 7 // the page starts anew: every stream is gone
	fHello = 8 // answer to fReset
	fSize  = 9 // a terminal's size: uint16 columns, uint16 rows

	window   = 256 << 10
	maxFrame = 16 << 10
)

type stream struct {
	m    *mux
	id   uint32
	mu   sync.Mutex
	cond *sync.Cond
	in   []byte
	eof  bool // the other side ends its data
	gone bool
	why  string
	room int
	sent int
	// Called once when the stream is over.
	onGone func()
	// A terminal's new size.
	onSize func(cols, rows uint16)
}

type mux struct {
	w       io.Writer
	wmu     sync.Mutex
	mu      sync.Mutex
	streams map[uint32]*stream
	next    uint32
	accept  func(*stream, []byte)
	reset   func([]byte) any
}

func newMux(w io.Writer) *mux { return &mux{w: w, streams: map[uint32]*stream{}, next: 2} }

func (m *mux) send(t byte, id uint32, p []byte) error {
	b := make([]byte, 9+len(p))
	b[0] = t
	binary.LittleEndian.PutUint32(b[1:], id)
	binary.LittleEndian.PutUint32(b[5:], uint32(len(p)))
	copy(b[9:], p)
	m.wmu.Lock()
	defer m.wmu.Unlock()
	_, err := m.w.Write(b)
	return err
}

func (m *mux) add(id uint32) *stream {
	s := &stream{m: m, id: id, room: window}
	s.cond = sync.NewCond(&s.mu)
	m.mu.Lock()
	m.streams[id] = s
	m.mu.Unlock()
	return s
}

func (m *mux) open(what any) (*stream, error) {
	b, err := json.Marshal(what)
	if err != nil {
		return nil, err
	}
	m.mu.Lock()
	id := m.next
	m.next += 2
	m.mu.Unlock()
	s := m.add(id)
	return s, m.send(fOpen, id, b)
}

func (m *mux) serve(r io.Reader) error {
	br := bufio.NewReaderSize(r, 64<<10)
	var h [9]byte
	unread := 0
	for {
		if _, err := io.ReadFull(br, h[:]); err != nil {
			return err
		}
		id, n := binary.LittleEndian.Uint32(h[1:]), binary.LittleEndian.Uint32(h[5:])
		if n > 8<<20 {
			return errors.New("bad frame")
		}
		p := make([]byte, n)
		if _, err := io.ReadFull(br, p); err != nil {
			return err
		}
		if unread += len(h) + len(p); unread >= 16<<10 {
			_ = m.send(fAck, 0, binary.LittleEndian.AppendUint32(nil, uint32(unread)))
			unread = 0
		}
		switch h[0] {
		case fReset:
			unread = 0
			m.mu.Lock()
			old := m.streams
			m.streams = map[uint32]*stream{}
			m.mu.Unlock()
			for _, s := range old {
				s.end("the connection was reset")
			}
			b, _ := json.Marshal(m.reset(p))
			_ = m.send(fHello, 0, b)
			continue
		case fOpen:
			m.accept(m.add(id), p)
			continue
		}
		m.mu.Lock()
		s := m.streams[id]
		if h[0] == fClose {
			delete(m.streams, id)
		}
		m.mu.Unlock()
		if s == nil {
			continue
		}
		switch h[0] {
		case fClose:
			s.end(string(p))
		case fSize:
			s.mu.Lock()
			f := s.onSize
			s.mu.Unlock()
			if f != nil && len(p) == 4 {
				f(binary.LittleEndian.Uint16(p), binary.LittleEndian.Uint16(p[2:]))
			}
		case fData, fEOF, fAck:
			s.mu.Lock()
			switch {
			case h[0] == fData:
				s.in = append(s.in, p...)
			case h[0] == fEOF:
				s.eof = true
			case len(p) == 4:
				s.room += int(binary.LittleEndian.Uint32(p))
			}
			s.cond.Broadcast()
			s.mu.Unlock()
		}
	}
}

func (s *stream) end(why string) {
	s.mu.Lock()
	was := s.gone
	s.gone, s.why = true, why
	f := s.onGone
	s.cond.Broadcast()
	s.mu.Unlock()
	if !was && f != nil {
		f()
	}
}

func (s *stream) Read(p []byte) (int, error) {
	s.mu.Lock()
	for len(s.in) == 0 && !s.eof && !s.gone {
		s.cond.Wait()
	}
	n := copy(p, s.in)
	s.in = s.in[n:]
	gone := s.gone
	why := s.why
	s.mu.Unlock()
	if n > 0 {
		_ = s.m.send(fAck, s.id, binary.LittleEndian.AppendUint32(nil, uint32(n)))
		return n, nil
	}
	if gone && why != "" {
		return 0, errors.New(why)
	}
	return 0, io.EOF
}

func (s *stream) write(t byte, p []byte) (int, error) {
	sent := 0
	for len(p) > 0 {
		s.mu.Lock()
		for s.room <= 0 && !s.gone {
			s.cond.Wait()
		}
		if s.gone {
			s.mu.Unlock()
			return sent, io.ErrClosedPipe
		}
		n := min(len(p), s.room, maxFrame)
		s.room -= n
		s.sent += n
		s.mu.Unlock()
		if err := s.m.send(t, s.id, p[:n]); err != nil {
			return sent, err
		}
		sent += n
		p = p[n:]
	}
	return sent, nil
}

func (s *stream) Write(p []byte) (int, error) { return s.write(fData, p) }

func (s *stream) CloseWrite() error { return s.m.send(fEOF, s.id, nil) }

func (s *stream) close(why string) {
	s.m.mu.Lock()
	_, live := s.m.streams[s.id]
	delete(s.m.streams, s.id)
	s.m.mu.Unlock()
	if live {
		_ = s.m.send(fClose, s.id, []byte(why))
	}
	s.end(why)
}
