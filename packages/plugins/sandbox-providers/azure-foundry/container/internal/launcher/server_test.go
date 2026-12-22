package launcher

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestReadinessFastAndStatusOK(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	start := time.Now()
	resp, err := http.Get(ts.URL + "/readiness")
	if err != nil {
		t.Fatalf("GET /readiness failed: %v", err)
	}
	defer resp.Body.Close()
	elapsed := time.Since(start)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}
	if elapsed > 50*time.Millisecond {
		t.Fatalf("readiness took %v, expected <50ms", elapsed)
	}

	var body map[string]interface{}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode readiness body: %v", err)
	}
	if body["status"] != "ready" || body["mode"] != "paperclip-foundry-runner" {
		t.Fatalf("unexpected readiness body: %+v", body)
	}
}

func TestAuthenticationModes(t *testing.T) {
	home := t.TempDir()
	secret := "test-launcher-secret-123"
	srv := NewServer(Config{HomeDir: home, LauncherSecret: secret})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	payload := []byte(`{"op":"ping"}`)

	// Missing auth -> 401
	resp, err := http.Post(ts.URL+"/invocations", "application/json", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", resp.StatusCode)
	}

	// Valid HMAC signature -> 200
	tsStr := strconv.FormatInt(time.Now().Unix(), 10)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(tsStr + "."))
	mac.Write(payload)
	sig := hex.EncodeToString(mac.Sum(nil))

	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/invocations?agent_session_id=pc-agent-1", bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderTimestamp, tsStr)
	req.Header.Set(HeaderSignature, sig)
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("signed post: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid HMAC, got %d", resp.StatusCode)
	}
}

func TestSyncInDigestSkipAndConfinement(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Build a valid gzip tar with one skill file.
	tarData := makeTestTarGz(t, map[string]string{
		"SKILL.md": "# Foundry Skill\n",
	})

	targetDir := filepath.Join(home, "workspaces", "skills", "foundry")
	digest := strings.Repeat("a", 64)

	// First upload extracts the directory.
	firstResp := postInvocation(t, ts.URL+"/invocations", map[string]interface{}{
		"op": "sync_in",
		"payload": map[string]interface{}{
			"targetPath":    targetDir,
			"kind":          "directory",
			"contentBase64": base64.StdEncoding.EncodeToString(tarData),
			"skillDigest":   digest,
		},
	})
	res := firstResp["result"].(map[string]interface{})
	if res["skipped"].(bool) {
		t.Fatalf("expected initial sync_in not skipped")
	}

	// Second upload with same digest skips in <1ms without needing content.
	secondResp := postInvocation(t, ts.URL+"/invocations", map[string]interface{}{
		"op": "sync_in",
		"payload": map[string]interface{}{
			"targetPath":  targetDir,
			"kind":        "directory",
			"skillDigest": digest,
		},
	})
	res2 := secondResp["result"].(map[string]interface{})
	if !res2["skipped"].(bool) || res2["reason"] != "digest_match" {
		t.Fatalf("expected digest_match skip, got %+v", res2)
	}

	// Path traversal escape must fail closed.
	badBody, _ := json.Marshal(map[string]interface{}{
		"op": "sync_in",
		"payload": map[string]interface{}{
			"targetPath":    "/etc/passwd",
			"kind":          "file",
			"contentBase64": base64.StdEncoding.EncodeToString([]byte("nope")),
		},
	})
	resp, err := http.Post(ts.URL+"/invocations", "application/json", bytes.NewReader(badBody))
	if err != nil {
		t.Fatalf("post bad sync_in: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for escaped sync_in path, got %d", resp.StatusCode)
	}
}

func TestAsyncBlobSnapshotAndColdBootHydration(t *testing.T) {
	// Local mock Azure Blob Storage server storing BlockBlobs in memory.
	var blobMu sync.Mutex
	blobs := make(map[string][]byte)
	blobServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.URL.Path, "/")
		switch r.Method {
		case http.MethodPut:
			if r.Header.Get("x-ms-blob-type") != "BlockBlob" {
				http.Error(w, "missing x-ms-blob-type", http.StatusBadRequest)
				return
			}
			data, _ := io.ReadAll(r.Body)
			blobMu.Lock()
			blobs[key] = data
			blobMu.Unlock()
			w.WriteHeader(http.StatusCreated)
		case http.MethodGet:
			blobMu.Lock()
			data, ok := blobs[key]
			blobMu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer blobServer.Close()

	// Container 1: write workspace + $HOME/.npm-global artifact, then trigger async snapshot.
	home1 := t.TempDir()
	srv1 := NewServer(Config{HomeDir: home1})
	ts1 := httptest.NewServer(srv1.Handler())
	defer ts1.Close()

	execResp := postInvocation(t, ts1.URL+"/invocations?agent_session_id=pc-agent-snap1", map[string]interface{}{
		"op": "exec",
		"payload": map[string]interface{}{
			"script": "mkdir -p \"$HOME/workspaces/app\" \"$HOME/.npm-global/bin\" && echo 'hello-foundry' > \"$HOME/workspaces/app/note.txt\" && printf '#!/bin/sh\\necho tool-v1\\n' > \"$HOME/.npm-global/bin/mytool\" && chmod +x \"$HOME/.npm-global/bin/mytool\" && mytool",
		},
	})
	execResult := execResp["result"].(map[string]interface{})
	if strings.TrimSpace(execResult["stdout"].(string)) != "tool-v1" {
		t.Fatalf("expected tool-v1 from persistent $HOME PATH, got %+v", execResult)
	}

	// Trigger async snapshot — MUST return in <15ms BEFORE tar completes.
	snapStart := time.Now()
	snapReqBody, _ := json.Marshal(map[string]interface{}{
		"op": "trigger_async_snapshot",
		"payload": map[string]interface{}{
			"sessionId":        "pc-agent-snap1",
			"blobContainerUrl": blobServer.URL + "/snapshots",
		},
	})
	resp, err := http.Post(ts1.URL+"/invocations?agent_session_id=pc-agent-snap1", "application/json", bytes.NewReader(snapReqBody))
	if err != nil {
		t.Fatalf("trigger_async_snapshot: %v", err)
	}
	snapElapsed := time.Since(snapStart)
	resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", resp.StatusCode)
	}
	if snapElapsed > 50*time.Millisecond {
		t.Fatalf("trigger_async_snapshot took %v, expected immediate async return", snapElapsed)
	}

	// Wait for background goroutine to finish uploading to mock Blob server.
	srv1.snapshotter.WaitInFlight(10 * time.Second)
	status := srv1.snapshotter.Status()
	if status == nil || status.State != "completed" || status.Manifest == nil {
		t.Fatalf("expected completed snapshot, got %+v", status)
	}

	// Container 2: completely EMPTY $HOME simulating >30-day Foundry session eviction!
	home2 := t.TempDir()
	srv2 := NewServer(Config{HomeDir: home2})
	ts2 := httptest.NewServer(srv2.Handler())
	defer ts2.Close()

	restoredResp := postInvocation(t, ts2.URL+"/invocations?agent_session_id=pc-agent-snap1", map[string]interface{}{
		"op": "exec",
		"restore": map[string]interface{}{
			"sessionId":        "pc-agent-snap1",
			"blobContainerUrl": blobServer.URL + "/snapshots",
		},
		"payload": map[string]interface{}{
			"script": "cat \"$HOME/workspaces/app/note.txt\" && mytool",
		},
	})
	hyd := restoredResp["hydration"].(map[string]interface{})
	if hyd["source"] != "blob_restored" {
		t.Fatalf("expected blob_restored hydration, got %+v", hyd)
	}
	restoredOut := restoredResp["result"].(map[string]interface{})["stdout"].(string)
	if !strings.Contains(restoredOut, "hello-foundry") || !strings.Contains(restoredOut, "tool-v1") {
		t.Fatalf("expected restored files and npm-global binary, got %q", restoredOut)
	}

	// Second turn on Container 2 MUST skip Blob hydration completely (0ms hot path).
	warmResp := postInvocation(t, ts2.URL+"/invocations?agent_session_id=pc-agent-snap1", map[string]interface{}{
		"op": "exec",
		"restore": map[string]interface{}{
			"sessionId":        "pc-agent-snap1",
			"blobContainerUrl": blobServer.URL + "/snapshots",
		},
		"payload": map[string]interface{}{
			"script": "echo warm",
		},
	})
	warmHyd := warmResp["hydration"].(map[string]interface{})
	if warmHyd["source"] != "already_hydrated" {
		t.Fatalf("expected already_hydrated on warm turn, got %+v", warmHyd)
	}
}

func TestWebSocketMultiplexer(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	addr := strings.TrimPrefix(ts.URL, "http://")
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	handshake := "GET /invocations_ws?api-version=v1&agent_session_id=pc-agent-ws HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(handshake)); err != nil {
		t.Fatalf("write handshake: %v", err)
	}

	br := bufio.NewReader(conn)
	bw := bufio.NewWriter(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101 Switching Protocols") {
		t.Fatalf("expected 101 Switching Protocols, got %q err=%v", statusLine, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read header: %v", err)
		}
		if line == "\r\n" {
			break
		}
	}

	// Read initial capability frame.
	_, capBytes, err := readWSFrame(br)
	if err != nil {
		t.Fatalf("read cap frame: %v", err)
	}
	var capFrame MuxFrame
	if err := json.Unmarshal(capBytes, &capFrame); err != nil || capFrame.Type != "capability" {
		t.Fatalf("unexpected cap frame: %s", string(capBytes))
	}

	// Send control ping frame (client frames are unmasked helper for direct test; server accepts both).
	pingPayload, _ := json.Marshal(MuxFrame{Channel: ChannelControl, Type: "ping", ID: "p1"})
	if err := writeWSFrame(bw, 0x1, pingPayload); err != nil {
		t.Fatalf("write ping: %v", err)
	}
	_, pongBytes, err := readWSFrame(br)
	if err != nil {
		t.Fatalf("read pong: %v", err)
	}
	var pongFrame MuxFrame
	if err := json.Unmarshal(pongBytes, &pongFrame); err != nil || pongFrame.Type != "pong" || pongFrame.ID != "p1" {
		t.Fatalf("expected pong p1, got %s", string(pongBytes))
	}
}

func TestPersistentHomeWritesNpmrcPrefix(t *testing.T) {
	home := t.TempDir()
	if err := EnsurePersistentHomeDirs(home); err != nil {
		t.Fatalf("EnsurePersistentHomeDirs: %v", err)
	}
	npmrcBytes, err := os.ReadFile(filepath.Join(home, ".npmrc"))
	if err != nil {
		t.Fatalf("read .npmrc: %v", err)
	}
	want := "prefix=" + filepath.Join(home, ".npm-global") + "\n"
	if string(npmrcBytes) != want {
		t.Fatalf("expected .npmrc %q, got %q", want, string(npmrcBytes))
	}
}

func postInvocation(t *testing.T, url string, payload map[string]interface{}) map[string]interface{} {
	t.Helper()
	raw, _ := json.Marshal(payload)
	resp, err := http.Post(url, "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("POST %s: %v", url, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		t.Fatalf("POST %s returned %d: %s", url, resp.StatusCode, string(body))
	}
	var parsed map[string]interface{}
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatalf("decode response: %v (%s)", err, string(body))
	}
	return parsed
}

func makeTestTarGz(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	for name, content := range files {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o644,
			Size: int64(len(content)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("tar header: %v", err)
		}
		if _, err := tw.Write([]byte(content)); err != nil {
			t.Fatalf("tar write: %v", err)
		}
	}
	_ = tw.Close()
	_ = gzw.Close()
	return buf.Bytes()
}
