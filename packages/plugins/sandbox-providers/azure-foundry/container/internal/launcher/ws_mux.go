package launcher

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
)

const (
	wsMagicGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

	// Reserved multiplexed channel IDs on :8088 /invocations_ws:
	//   0: control / heartbeat / ping-pong
	//   1: PRP Runner duplex relay (for locked-down BYO-AKS VNets)
	//   2: reserved v1.1 xpra Desktop stream tunnel
	//   3: reserved v1.1 dev-server HTTP/WS preview tunnel
	ChannelControl   = 0
	ChannelPRPRelay  = 1
	ChannelXpraV11   = 2
	ChannelDevServer = 3
)

type MuxFrame struct {
	Channel int             `json:"channel"`
	Type    string          `json:"type"` // "ping", "pong", "open", "data", "exec", "close", "error", "capability"
	ID      string          `json:"id,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
	Error   string          `json:"error,omitempty"`
}

// HandleWebSocket upgrades an HTTP/1.1 connection to RFC 6455 WebSocket on
// /invocations or /invocations_ws using pure Go stdlib (zero external deps).
func (s *Server) HandleWebSocket(w http.ResponseWriter, r *http.Request) {
	if !s.auth.VerifyHTTP(r, nil) {
		http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
		return
	}

	wsKey := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if wsKey == "" || !headerContainsToken(r.Header.Get("Connection"), "upgrade") ||
		!strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		http.Error(w, `{"error":"invalid websocket upgrade request"}`, http.StatusBadRequest)
		return
	}

	hijacker, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, `{"error":"hijacking unsupported"}`, http.StatusInternalServerError)
		return
	}

	conn, rw, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()

	accept := computeWebSocketAccept(wsKey)
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, err := rw.WriteString(resp); err != nil {
		return
	}
	if err := rw.Flush(); err != nil {
		return
	}

	var writeMu sync.Mutex
	sendJSON := func(frame MuxFrame) error {
		payload, err := json.Marshal(frame)
		if err != nil {
			return err
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		return writeWSFrame(rw.Writer, 0x1, payload)
	}

	// Advertise multiplexer channel capabilities immediately upon connect.
	capPayload, _ := json.Marshal(map[string]interface{}{
		"protocolVersion": 1,
		"channels": map[string]interface{}{
			"control":    map[string]interface{}{"id": ChannelControl, "status": "active"},
			"prp_relay":  map[string]interface{}{"id": ChannelPRPRelay, "status": "active"},
			"xpra":       map[string]interface{}{"id": ChannelXpraV11, "status": "reserved_v1.1"},
			"dev_server": map[string]interface{}{"id": ChannelDevServer, "status": "reserved_v1.1"},
		},
	})
	_ = sendJSON(MuxFrame{Channel: ChannelControl, Type: "capability", Payload: capPayload})

	for {
		opcode, payload, err := readWSFrame(rw.Reader)
		if err != nil {
			return
		}
		switch opcode {
		case 0x8: // Close
			writeMu.Lock()
			_ = writeWSFrame(rw.Writer, 0x8, nil)
			writeMu.Unlock()
			return
		case 0x9: // Ping
			writeMu.Lock()
			_ = writeWSFrame(rw.Writer, 0xA, payload)
			writeMu.Unlock()
		case 0xA: // Pong
			continue
		case 0x1, 0x2: // Text / Binary JSON mux frame
			var frame MuxFrame
			if err := json.Unmarshal(payload, &frame); err != nil {
				_ = sendJSON(MuxFrame{Channel: ChannelControl, Type: "error", Error: "invalid mux frame JSON"})
				continue
			}
			s.dispatchMuxFrame(r.Context(), frame, sendJSON)
		}
	}
}

func (s *Server) dispatchMuxFrame(ctx context.Context, frame MuxFrame, send func(MuxFrame) error) {
	switch frame.Channel {
	case ChannelControl:
		if frame.Type == "ping" {
			_ = send(MuxFrame{Channel: ChannelControl, Type: "pong", ID: frame.ID})
			return
		}
		_ = send(MuxFrame{Channel: ChannelControl, Type: "error", ID: frame.ID, Error: fmt.Sprintf("unsupported control message %q", frame.Type)})

	case ChannelXpraV11:
		info, _ := json.Marshal(map[string]string{
			"status":  "reserved_v1.1",
			"channel": "xpra",
			"message": "Desktop (xpra) multiplexing channel is reserved for v1.1.",
		})
		_ = send(MuxFrame{Channel: ChannelXpraV11, Type: "capability", ID: frame.ID, Payload: info})

	case ChannelDevServer:
		info, _ := json.Marshal(map[string]string{
			"status":  "reserved_v1.1",
			"channel": "dev_server",
			"message": "Dev-server HTTP/WS preview tunneling channel is reserved for v1.1.",
		})
		_ = send(MuxFrame{Channel: ChannelDevServer, Type: "capability", ID: frame.ID, Payload: info})

	case ChannelPRPRelay:
		// Echo ack / dispatch runner_task over multiplexed PRP channel for locked-down VNets.
		if frame.Type == "runner_task" {
			var req RunnerTaskRequest
			if err := json.Unmarshal(frame.Payload, &req); err != nil {
				_ = send(MuxFrame{Channel: ChannelPRPRelay, Type: "error", ID: frame.ID, Error: err.Error()})
				return
			}
			res, err := s.runner.Handle(ctx, req)
			if err != nil {
				_ = send(MuxFrame{Channel: ChannelPRPRelay, Type: "error", ID: frame.ID, Error: err.Error()})
				return
			}
			raw, _ := json.Marshal(res)
			_ = send(MuxFrame{Channel: ChannelPRPRelay, Type: "data", ID: frame.ID, Payload: raw})
			return
		}
		_ = send(MuxFrame{Channel: ChannelPRPRelay, Type: "data", ID: frame.ID, Payload: frame.Payload})

	default:
		if frame.Type == "exec" {
			var req ExecRequest
			if err := json.Unmarshal(frame.Payload, &req); err != nil {
				_ = send(MuxFrame{Channel: frame.Channel, Type: "error", ID: frame.ID, Error: err.Error()})
				return
			}
			res, err := s.executor.Run(ctx, req)
			if err != nil {
				_ = send(MuxFrame{Channel: frame.Channel, Type: "error", ID: frame.ID, Error: err.Error()})
				return
			}
			raw, _ := json.Marshal(res)
			_ = send(MuxFrame{Channel: frame.Channel, Type: "data", ID: frame.ID, Payload: raw})
			return
		}
		_ = send(MuxFrame{Channel: frame.Channel, Type: "error", ID: frame.ID, Error: "unsupported channel operation"})
	}
}

func computeWebSocketAccept(key string) string {
	h := sha1.New()
	h.Write([]byte(key))
	h.Write([]byte(wsMagicGUID))
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

func headerContainsToken(header, token string) bool {
	for _, part := range strings.Split(header, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}

func readWSFrame(r *bufio.Reader) (byte, []byte, error) {
	hdr := make([]byte, 2)
	if _, err := io.ReadFull(r, hdr); err != nil {
		return 0, nil, err
	}
	opcode := hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	length := uint64(hdr[1] & 0x7F)

	switch length {
	case 126:
		ext := make([]byte, 2)
		if _, err := io.ReadFull(r, ext); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext))
	case 127:
		ext := make([]byte, 8)
		if _, err := io.ReadFull(r, ext); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext)
	}
	if length > 16*1024*1024 {
		return 0, nil, errors.New("websocket frame exceeds 16 MiB limit")
	}

	var maskKey [4]byte
	if masked {
		if _, err := io.ReadFull(r, maskKey[:]); err != nil {
			return 0, nil, err
		}
	}

	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= maskKey[i%4]
		}
	}
	return opcode, payload, nil
}

func writeWSFrame(w *bufio.Writer, opcode byte, payload []byte) error {
	var hdr [10]byte
	hdr[0] = 0x80 | (opcode & 0x0F)
	n := len(payload)
	var hdrLen int
	switch {
	case n < 126:
		hdr[1] = byte(n)
		hdrLen = 2
	case n <= 65535:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		hdrLen = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		hdrLen = 10
	}
	if _, err := w.Write(hdr[:hdrLen]); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := w.Write(payload); err != nil {
			return err
		}
	}
	return w.Flush()
}
