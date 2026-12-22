package launcher

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testLauncherSecret = "test-launcher-secret-123"

func TestReadinessFastAndStatusOK(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home, AllowUnauthenticatedLocal: true})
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

func TestAuthenticationModesFailClosedAndRejectHeaderSpoofing(t *testing.T) {
	home := t.TempDir()

	// 1. Empty secret with AllowUnauthenticatedLocal=false MUST fail closed!
	unconfiguredSrv := NewServer(Config{HomeDir: home})
	unconfiguredTS := httptest.NewServer(unconfiguredSrv.Handler())
	defer unconfiguredTS.Close()

	payload := []byte(`{"op":"ping"}`)
	reqUnconf, _ := http.NewRequest(http.MethodPost, unconfiguredTS.URL+"/invocations", bytes.NewReader(payload))
	reqUnconf.Header.Set("Content-Type", "application/json")
	reqUnconf.Header.Set("x-agent-session-id", "spoofed-session")
	respUnconf, err := http.DefaultClient.Do(reqUnconf)
	if err != nil {
		t.Fatalf("unconfigured post: %v", err)
	}
	respUnconf.Body.Close()
	if respUnconf.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when LauncherSecret is empty and AllowUnauthenticatedLocal is false, got %d", respUnconf.StatusCode)
	}

	// 2. Configured secret MUST NEVER be bypassed by spoofed platform headers even if TrustFoundryPlatform is true!
	srv := NewServer(Config{
		HomeDir:              home,
		LauncherSecret:       testLauncherSecret,
		TrustFoundryPlatform: true,
	})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	reqSpoof, _ := http.NewRequest(http.MethodPost, ts.URL+"/invocations", bytes.NewReader(payload))
	reqSpoof.Header.Set("Content-Type", "application/json")
	reqSpoof.Header.Set("x-agent-session-id", "pc-agent-spoof")
	reqSpoof.Header.Set("x-ms-client-principal-id", "spoofed-principal")
	respSpoof, err := http.DefaultClient.Do(reqSpoof)
	if err != nil {
		t.Fatalf("spoof post: %v", err)
	}
	respSpoof.Body.Close()
	if respSpoof.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for spoofed platform headers without secret, got %d", respSpoof.StatusCode)
	}

	// 3. Valid HMAC signature -> 200
	tsStr := strconv.FormatInt(time.Now().Unix(), 10)
	mac := hmac.New(sha256.New, []byte(testLauncherSecret))
	mac.Write([]byte(tsStr + "."))
	mac.Write(payload)
	sig := hex.EncodeToString(mac.Sum(nil))

	reqHMAC, _ := http.NewRequest(http.MethodPost, ts.URL+"/invocations?agent_session_id=pc-agent-1", bytes.NewReader(payload))
	reqHMAC.Header.Set("Content-Type", "application/json")
	reqHMAC.Header.Set(HeaderTimestamp, tsStr)
	reqHMAC.Header.Set(HeaderSignature, sig)
	respHMAC, err := http.DefaultClient.Do(reqHMAC)
	if err != nil {
		t.Fatalf("signed post: %v", err)
	}
	respHMAC.Body.Close()
	if respHMAC.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid HMAC, got %d", respHMAC.StatusCode)
	}

	// 4. In-body launcherToken (when Azure Foundry proxy strips custom headers) -> 200
	bodyTokenPayload := []byte(`{"op":"ping","launcherToken":"` + testLauncherSecret + `"}`)
	respBodyTok, err := http.Post(ts.URL+"/invocations?agent_session_id=pc-agent-1", "application/json", bytes.NewReader(bodyTokenPayload))
	if err != nil {
		t.Fatalf("body token post: %v", err)
	}
	respBodyTok.Body.Close()
	if respBodyTok.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid in-body launcherToken, got %d", respBodyTok.StatusCode)
	}

	// 5. Removed runner_task op returns 400 unsupported op
	runnerTaskPayload := []byte(`{"op":"runner_task","launcherToken":"` + testLauncherSecret + `"}`)
	respRunnerTask, err := http.Post(ts.URL+"/invocations?agent_session_id=pc-agent-1", "application/json", bytes.NewReader(runnerTaskPayload))
	if err != nil {
		t.Fatalf("runner_task post: %v", err)
	}
	respRunnerTask.Body.Close()
	if respRunnerTask.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for removed runner_task op, got %d", respRunnerTask.StatusCode)
	}
}

func TestChildEnvStripsLauncherControlSecrets(t *testing.T) {
	t.Setenv("PAPERCLIP_LAUNCHER_SECRET", "super-sensitive-launcher-secret")
	t.Setenv("PAPERCLIP_LAUNCHER_ADDR", "0.0.0.0:8088")
	t.Setenv("PAPERCLIP_TRUST_FOUNDRY_HEADERS", "true")
	t.Setenv("PAPERCLIP_ALLOW_UNAUTHENTICATED_LOCAL", "1")
	t.Setenv("NORMAL_PARENT_VAR", "kept-value")

	home := t.TempDir()
	exec := NewExecutor(home)
	res, err := exec.Run(context.Background(), ExecRequest{
		Command: "env",
		Env: map[string]string{
			"PAPERCLIP_LAUNCHER_SECRET": "attempted-override",
			"CUSTOM_CHILD_VAR":          "hello-child",
		},
	})
	if err != nil {
		t.Fatalf("Executor.Run failed: %v", err)
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		t.Fatalf("unexpected exit code: %+v", res)
	}
	for _, forbidden := range []string{
		"PAPERCLIP_LAUNCHER_SECRET=",
		"PAPERCLIP_LAUNCHER_ADDR=",
		"PAPERCLIP_TRUST_FOUNDRY_HEADERS=",
		"PAPERCLIP_ALLOW_UNAUTHENTICATED_LOCAL=",
		"super-sensitive-launcher-secret",
	} {
		if strings.Contains(res.Stdout, forbidden) {
			t.Fatalf("child environment leaked launcher control variable %q:\n%s", forbidden, res.Stdout)
		}
	}
	if !strings.Contains(res.Stdout, "NORMAL_PARENT_VAR=kept-value") || !strings.Contains(res.Stdout, "CUSTOM_CHILD_VAR=hello-child") {
		t.Fatalf("expected normal env vars to be preserved, got:\n%s", res.Stdout)
	}
}

func TestExecTimeoutKillsBackgroundProcessGroup(t *testing.T) {
	home := t.TempDir()
	exec := NewExecutor(home)

	start := time.Now()
	res, err := exec.Run(context.Background(), ExecRequest{
		Script:    "sleep 30 & wait",
		TimeoutMs: 200,
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("Executor.Run returned error on timeout: %v", err)
	}
	if !res.TimedOut {
		t.Fatalf("expected TimedOut=true, got %+v", res)
	}
	if elapsed >= 1500*time.Millisecond {
		t.Fatalf("expected process-group kill to return in <1.5s, took %v", elapsed)
	}
}

func TestExecBackgroundChildHoldingStdoutReturnsCleanZero(t *testing.T) {
	home := t.TempDir()
	exec := NewExecutor(home)

	start := time.Now()
	res, err := exec.Run(context.Background(), ExecRequest{
		Script:    "sleep 5 & echo started",
		TimeoutMs: 10_000,
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("expected clean exit when background child holds stdout, got error: %v", err)
	}
	if res.TimedOut || res.ExitCode == nil || *res.ExitCode != 0 {
		t.Fatalf("expected exitCode=0 timedOut=false, got %+v", res)
	}
	if res.Stdout != "started\n" {
		t.Fatalf("expected stdout 'started\\n', got %q", res.Stdout)
	}
	if elapsed >= 2*time.Second {
		t.Fatalf("expected WaitDelay to unblock within ~500ms, took %v", elapsed)
	}
}

func TestSyncInEmbeddedPublishedMarkerRemovedWhenPostUploadFails(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home, LauncherSecret: testLauncherSecret})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	digest := strings.Repeat("c", 64)
	// Archive deliberately embeds .paperclip-published inside the tarball!
	tarWithEmbeddedMarker := makeTestTarGz(t, map[string]string{
		"SKILL.md":            "# Embedded Marker Test\n",
		publishedDigestMarker: digest + "\n",
	})

	targetDir := filepath.Join(home, "workspaces", "skills", "embedded")
	failBody, _ := json.Marshal(map[string]interface{}{
		"op":            "sync_in",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"targetPath":    targetDir,
			"kind":          "directory",
			"contentBase64": base64.StdEncoding.EncodeToString(tarWithEmbeddedMarker),
			"skillDigest":   digest,
			"postUploadCommands": []map[string]interface{}{
				{"command": "exit 1"},
			},
		},
	})
	failResp, err := http.Post(ts.URL+"/invocations", "application/json", bytes.NewReader(failBody))
	if err != nil {
		t.Fatalf("post failing sync_in: %v", err)
	}
	failResp.Body.Close()
	if failResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when postUploadCommand fails, got %d", failResp.StatusCode)
	}
	if _, statErr := os.Stat(filepath.Join(targetDir, publishedDigestMarker)); !os.IsNotExist(statErr) {
		t.Fatalf("expected embedded .paperclip-published to be removed when postUploadCommand fails")
	}

	// Retry must NOT skip extraction!
	retryResp := postInvocation(t, ts.URL+"/invocations", map[string]interface{}{
		"op":            "sync_in",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"targetPath":    targetDir,
			"kind":          "directory",
			"contentBase64": base64.StdEncoding.EncodeToString(tarWithEmbeddedMarker),
			"skillDigest":   digest,
			"postUploadCommands": []map[string]interface{}{
				{"command": "echo ok > ready.txt"},
			},
		},
	})
	retryRes := retryResp["result"].(map[string]interface{})
	if retryRes["skipped"].(bool) {
		t.Fatalf("expected retry after failed postUploadCommand NOT to skip, got %+v", retryRes)
	}
	if _, statErr := os.Stat(filepath.Join(targetDir, publishedDigestMarker)); statErr != nil {
		t.Fatalf("expected .paperclip-published to exist after retry succeeded: %v", statErr)
	}
}

func TestSnapshotRestoresExternalVenvSymlinkAndBlocksSymlinkedAncestorTraversal(t *testing.T) {
	// (a) Legitimate $HOME/.venv/bin/python3 -> /usr/bin/python3 snapshots and restores cleanly.
	var blobMu sync.Mutex
	blobs := make(map[string][]byte)
	blobServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.URL.Path, "/")
		switch r.Method {
		case http.MethodPut:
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
		case http.MethodDelete:
			blobMu.Lock()
			delete(blobs, key)
			blobMu.Unlock()
			w.WriteHeader(http.StatusAccepted)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer blobServer.Close()

	homeSrc := t.TempDir()
	venvBin := filepath.Join(homeSrc, ".venv", "bin")
	if err := os.MkdirAll(venvBin, 0o755); err != nil {
		t.Fatalf("mkdir venv: %v", err)
	}
	if err := os.Symlink("/usr/bin/python3", filepath.Join(venvBin, "python3")); err != nil {
		t.Fatalf("symlink python3: %v", err)
	}

	snapSrc := NewSnapshotter(homeSrc)
	if _, err := snapSrc.TriggerAsync(SnapshotRequest{
		SessionID:        "pc-agent-venv",
		BlobContainerURL: blobServer.URL + "/snapshots",
	}); err != nil {
		t.Fatalf("TriggerAsync: %v", err)
	}
	snapSrc.WaitInFlight(10 * time.Second)
	if st := snapSrc.Status(); st == nil || st.State != "completed" {
		t.Fatalf("expected completed snapshot, got %+v", st)
	}

	homeRestored := t.TempDir()
	snapRestore := NewSnapshotter(homeRestored)
	hydRes, err := snapRestore.EnsureHydrated(context.Background(), &RestoreRequest{
		SessionID:        "pc-agent-venv",
		BlobContainerURL: blobServer.URL + "/snapshots",
	})
	if err != nil {
		t.Fatalf("EnsureHydrated failed on .venv symlink: %v", err)
	}
	if hydRes.Source != "blob_restored" {
		t.Fatalf("expected blob_restored, got %+v", hydRes)
	}
	gotLink, err := os.Readlink(filepath.Join(homeRestored, ".venv", "bin", "python3"))
	if err != nil || gotLink != "/usr/bin/python3" {
		t.Fatalf("expected restored symlink -> /usr/bin/python3, got %q (err=%v)", gotLink, err)
	}

	// (b) Malicious archive containing evil_dir -> <outside> followed by evil_dir/pwn.txt
	// MUST be rejected by ensureSafeRestoreAncestors without touching <outside>!
	outsideDir := t.TempDir()
	var evilTar bytes.Buffer
	tw := tar.NewWriter(&evilTar)
	_ = tw.WriteHeader(&tar.Header{
		Name:     "evil_dir",
		Typeflag: tar.TypeSymlink,
		Linkname: outsideDir,
		Mode:     0o777,
	})
	payload := []byte("pwned")
	_ = tw.WriteHeader(&tar.Header{
		Name:     "evil_dir/pwn.txt",
		Typeflag: tar.TypeReg,
		Mode:     0o644,
		Size:     int64(len(payload)),
	})
	_, _ = tw.Write(payload)
	_ = tw.Close()

	victimHome := t.TempDir()
	err = extractHomeTar(bytes.NewReader(evilTar.Bytes()), victimHome)
	if err == nil || !strings.Contains(err.Error(), "symlinked or non-directory ancestor") {
		t.Fatalf("expected symlinked ancestor rejection, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(outsideDir, "pwn.txt")); !os.IsNotExist(statErr) {
		t.Fatalf("outside directory was touched by malicious tar restore!")
	}
}

func TestSnapshotDeduplicatesUnchangedHomeDeletesSupersededArchiveAndStreamsBlockList(t *testing.T) {
	var blobMu sync.Mutex
	blobs := make(map[string][]byte)
	stagedBlocks := make(map[string]map[string][]byte)
	var archivePuts int
	var deletedKeys []string
	var blockListCommits int

	type xmlBlockList struct {
		Latest []string `xml:"Latest"`
	}

	blobServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.URL.Path, "/")
		comp := r.URL.Query().Get("comp")
		switch r.Method {
		case http.MethodPut:
			data, _ := io.ReadAll(r.Body)
			blobMu.Lock()
			switch comp {
			case "block":
				blockID := r.URL.Query().Get("blockid")
				if stagedBlocks[key] == nil {
					stagedBlocks[key] = make(map[string][]byte)
				}
				stagedBlocks[key][blockID] = data
			case "blocklist":
				var bl xmlBlockList
				if err := xml.Unmarshal(data, &bl); err != nil {
					blobMu.Unlock()
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
				var assembled bytes.Buffer
				for _, id := range bl.Latest {
					assembled.Write(stagedBlocks[key][id])
				}
				blobs[key] = assembled.Bytes()
				archivePuts++
				blockListCommits++
			default:
				blobs[key] = data
				if strings.Contains(key, "/home-") {
					archivePuts++
				}
			}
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
		case http.MethodDelete:
			blobMu.Lock()
			deletedKeys = append(deletedKeys, key)
			delete(blobs, key)
			blobMu.Unlock()
			w.WriteHeader(http.StatusAccepted)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer blobServer.Close()

	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, "state.txt"), []byte("v1"), 0o644); err != nil {
		t.Fatalf("write state.txt: %v", err)
	}

	snap := NewSnapshotter(home)
	// Force multi-block Put Block + Put Block List streaming for archives > 64 bytes!
	snap.singlePutBlobLimitBytes = 64
	snap.blockBlobChunkBytes = 48

	req := SnapshotRequest{
		SessionID:        "pc-agent-gc",
		BlobContainerURL: blobServer.URL + "/snapshots",
	}

	// 1. First snapshot uploads archive 1 via chunked blocklist.
	if _, err := snap.TriggerAsync(req); err != nil {
		t.Fatalf("TriggerAsync 1: %v", err)
	}
	snap.WaitInFlight(10 * time.Second)
	firstKey := snap.Status().Manifest.ArchiveKey

	blobMu.Lock()
	if archivePuts != 1 || blockListCommits != 1 {
		blobMu.Unlock()
		t.Fatalf("expected 1 blocklist archive upload, got archivePuts=%d blockListCommits=%d", archivePuts, blockListCommits)
	}
	blobMu.Unlock()

	// 2. Second snapshot with UNCHANGED $HOME skips uploading a duplicate archive!
	if _, err := snap.TriggerAsync(req); err != nil {
		t.Fatalf("TriggerAsync 2: %v", err)
	}
	snap.WaitInFlight(10 * time.Second)
	blobMu.Lock()
	putsAfterUnchanged := archivePuts
	blobMu.Unlock()
	if putsAfterUnchanged != 1 {
		t.Fatalf("expected unchanged $HOME snapshot to skip duplicate upload, got archivePuts=%d", putsAfterUnchanged)
	}
	if snap.Status().Manifest.ArchiveKey != firstKey {
		t.Fatalf("expected unchanged manifest archiveKey %q, got %q", firstKey, snap.Status().Manifest.ArchiveKey)
	}

	// 3. Modify $HOME -> uploads new unique archiveKey 2, commits manifest, and DELETEs superseded archiveKey 1!
	if err := os.WriteFile(filepath.Join(home, "state.txt"), []byte("v2-updated-content"), 0o644); err != nil {
		t.Fatalf("update state.txt: %v", err)
	}
	if _, err := snap.TriggerAsync(req); err != nil {
		t.Fatalf("TriggerAsync 3: %v", err)
	}
	snap.WaitInFlight(10 * time.Second)
	secondKey := snap.Status().Manifest.ArchiveKey
	if secondKey == firstKey {
		t.Fatalf("expected distinct archive key after $HOME mutation, both were %q", secondKey)
	}

	blobMu.Lock()
	defer blobMu.Unlock()
	if archivePuts != 2 {
		t.Fatalf("expected 2 total archive uploads, got %d", archivePuts)
	}
	if len(deletedKeys) != 1 || deletedKeys[0] != "snapshots/"+firstKey {
		t.Fatalf("expected DELETE of superseded key %q, got %+v", "snapshots/"+firstKey, deletedKeys)
	}
	if _, stillThere := blobs["snapshots/"+firstKey]; stillThere {
		t.Fatalf("expected superseded archive %q to be deleted from blob store", firstKey)
	}
	if _, currentThere := blobs["snapshots/"+secondKey]; !currentThere {
		t.Fatalf("expected new archive %q to exist in blob store", secondKey)
	}
}

func TestSyncInDigestProbeCacheMissAndPostUploadCommands(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home, LauncherSecret: testLauncherSecret})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	tarData := makeTestTarGz(t, map[string]string{
		"SKILL.md": "# Foundry Skill\n",
	})

	targetDir := filepath.Join(home, "workspaces", "skills", "foundry")
	digest := strings.Repeat("a", 64)

	// 1. Digest probe BEFORE first upload (missing remote marker, empty contentBase64)
	// MUST return HTTP 200 { skipped: false, cacheMiss: true } instead of 400!
	probeResp := postInvocation(t, ts.URL+"/invocations", map[string]interface{}{
		"op":            "sync_in",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"targetPath":  targetDir,
			"kind":        "directory",
			"skillDigest": digest,
		},
	})
	probeRes := probeResp["result"].(map[string]interface{})
	if probeRes["skipped"].(bool) || probeRes["cacheMiss"] != true {
		t.Fatalf("expected cacheMiss=true and skipped=false on first probe, got %+v", probeRes)
	}

	// 2. Upload with a FAILING postUploadCommand MUST NOT write .paperclip-published!
	failBody, _ := json.Marshal(map[string]interface{}{
		"op":            "sync_in",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"targetPath":    targetDir,
			"kind":          "directory",
			"contentBase64": base64.StdEncoding.EncodeToString(tarData),
			"skillDigest":   digest,
			"postUploadCommands": []map[string]interface{}{
				{"command": "exit 7"},
			},
		},
	})
	failResp, err := http.Post(ts.URL+"/invocations", "application/json", bytes.NewReader(failBody))
	if err != nil {
		t.Fatalf("post failing sync_in: %v", err)
	}
	failResp.Body.Close()
	if failResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 when postUploadCommand fails, got %d", failResp.StatusCode)
	}
	if _, statErr := os.Stat(filepath.Join(targetDir, publishedDigestMarker)); !os.IsNotExist(statErr) {
		t.Fatalf("expected .paperclip-published NOT to be written when postUploadCommand failed")
	}

	// 3. Successful upload with postUploadCommand writes .paperclip-published AFTER command runs.
	markerFromCmd := filepath.Join(targetDir, "setup-count.txt")
	firstResp := postInvocation(t, ts.URL+"/invocations", map[string]interface{}{
		"op":            "sync_in",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"targetPath":    targetDir,
			"kind":          "directory",
			"contentBase64": base64.StdEncoding.EncodeToString(tarData),
			"skillDigest":   digest,
			"postUploadCommands": []map[string]interface{}{
				{"command": "printf 'x' >> setup-count.txt"},
			},
		},
	})
	res := firstResp["result"].(map[string]interface{})
	if res["skipped"].(bool) {
		t.Fatalf("expected initial sync_in not skipped")
	}

	// 4. Second upload with SAME digest AND postUploadCommands MUST skip file transfer
	// WITHOUT skipping postUploadCommands!
	secondWithCmdResp := postInvocation(t, ts.URL+"/invocations", map[string]interface{}{
		"op":            "sync_in",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"targetPath":    targetDir,
			"kind":          "directory",
			"contentBase64": base64.StdEncoding.EncodeToString(tarData),
			"skillDigest":   digest,
			"postUploadCommands": []map[string]interface{}{
				{"command": "printf 'x' >> setup-count.txt"},
			},
		},
	})
	res2 := secondWithCmdResp["result"].(map[string]interface{})
	if !res2["skipped"].(bool) {
		t.Fatalf("expected file transfer skipped on matching digest, got %+v", res2)
	}
	countBytes, err := os.ReadFile(markerFromCmd)
	if err != nil || string(countBytes) != "xx" {
		t.Fatalf("expected postUploadCommand to run on both syncs ('xx'), got %q (err=%v)", string(countBytes), err)
	}

	// 5. Digest probe without postUploadCommands skips in <1ms.
	thirdResp := postInvocation(t, ts.URL+"/invocations", map[string]interface{}{
		"op":            "sync_in",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"targetPath":  targetDir,
			"kind":        "directory",
			"skillDigest": digest,
		},
	})
	res3 := thirdResp["result"].(map[string]interface{})
	if !res3["skipped"].(bool) || res3["reason"] != "digest_match" {
		t.Fatalf("expected digest_match skip, got %+v", res3)
	}

	// 6. Path traversal escape must fail closed.
	badBody, _ := json.Marshal(map[string]interface{}{
		"op":            "sync_in",
		"launcherToken": testLauncherSecret,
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

func TestSyncOutFollowSymlinksAndConfinement(t *testing.T) {
	home := t.TempDir()
	sharedDir := filepath.Join(home, "shared-assets")
	exportDir := filepath.Join(home, "workspaces", "out")
	if err := os.MkdirAll(sharedDir, 0o755); err != nil {
		t.Fatalf("mkdir shared: %v", err)
	}
	if err := os.MkdirAll(exportDir, 0o755); err != nil {
		t.Fatalf("mkdir export: %v", err)
	}
	if err := os.WriteFile(filepath.Join(sharedDir, "nested.txt"), []byte("linked-dir-payload"), 0o644); err != nil {
		t.Fatalf("write nested.txt: %v", err)
	}
	if err := os.Symlink(sharedDir, filepath.Join(exportDir, "linked")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	res, err := HandleSyncOut(home, SyncOutRequest{
		SourcePath:     exportDir,
		Kind:           "directory",
		FollowSymlinks: true,
		AllowedRoot:    home,
	})
	if err != nil {
		t.Fatalf("HandleSyncOut FollowSymlinks=true failed: %v", err)
	}
	if res.FilesTransferred != 1 {
		t.Fatalf("expected 1 file exported from symlinked directory, got %d", res.FilesTransferred)
	}

	// Verify exported tar actually contains linked/nested.txt!
	rawArchive, err := base64.StdEncoding.DecodeString(res.ContentBase64)
	if err != nil {
		t.Fatalf("decode archive: %v", err)
	}
	extractDest := t.TempDir()
	count, _, err := extractGzipTarConfined(rawArchive, extractDest)
	if err != nil {
		t.Fatalf("extract exported archive: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected 1 extracted file, got %d", count)
	}
	gotContent, err := os.ReadFile(filepath.Join(extractDest, "linked", "nested.txt"))
	if err != nil || string(gotContent) != "linked-dir-payload" {
		t.Fatalf("expected linked-dir-payload, got %q (err=%v)", string(gotContent), err)
	}

	// Symlink cycle must fail closed instead of looping forever.
	cycleDir := filepath.Join(home, "workspaces", "cycle")
	_ = os.MkdirAll(cycleDir, 0o755)
	_ = os.Symlink(cycleDir, filepath.Join(cycleDir, "self"))
	if _, err := HandleSyncOut(home, SyncOutRequest{
		SourcePath:     cycleDir,
		Kind:           "directory",
		FollowSymlinks: true,
		AllowedRoot:    home,
	}); err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("expected symlink cycle error, got %v", err)
	}

	// Dereferenced symlink escaping allowedRoot must fail closed.
	outsideDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("outside"), 0o600)
	escapeDir := filepath.Join(home, "workspaces", "escape")
	_ = os.MkdirAll(escapeDir, 0o755)
	_ = os.Symlink(outsideDir, filepath.Join(escapeDir, "ext"))
	if _, err := HandleSyncOut(home, SyncOutRequest{
		SourcePath:     escapeDir,
		Kind:           "directory",
		FollowSymlinks: true,
		AllowedRoot:    home,
	}); err == nil || !strings.Contains(err.Error(), "escapes allowed root") {
		t.Fatalf("expected dereferenced symlink escape error, got %v", err)
	}

	// Compressed archive exceeding limit must fail closed.
	if _, _, _, err := createGzipTarConfined(exportDir, home, nil, true, 16); err == nil || !strings.Contains(err.Error(), "exceeds maximum limit") {
		t.Fatalf("expected compressed archive size cap error, got %v", err)
	}
}

func TestAsyncBlobSnapshotCoalescingUniqueKeysAndPrefixCheck(t *testing.T) {
	var blobMu sync.Mutex
	blobs := make(map[string][]byte)
	var blockFirstArchivePut atomic.Bool
	blockFirstArchivePut.Store(true)
	firstPutStarted := make(chan struct{})
	releaseFirstPut := make(chan struct{})
	var failNextManifestPut atomic.Bool

	blobServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.URL.Path, "/")
		switch r.Method {
		case http.MethodPut:
			if r.Header.Get("x-ms-blob-type") != "BlockBlob" {
				http.Error(w, "missing x-ms-blob-type", http.StatusBadRequest)
				return
			}
			data, _ := io.ReadAll(r.Body)
			if strings.Contains(key, "/home-") && blockFirstArchivePut.CompareAndSwap(true, false) {
				close(firstPutStarted)
				<-releaseFirstPut
			}
			if strings.HasSuffix(key, "/manifest.json") && failNextManifestPut.CompareAndSwap(true, false) {
				http.Error(w, "simulated manifest failure", http.StatusInternalServerError)
				return
			}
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

	// Container 1: write turn-A workspace + $HOME/.npm-global artifact, trigger snapshot A.
	home1 := t.TempDir()
	srv1 := NewServer(Config{HomeDir: home1, LauncherSecret: testLauncherSecret})
	ts1 := httptest.NewServer(srv1.Handler())
	defer ts1.Close()

	execResp := postInvocation(t, ts1.URL+"/invocations?agent_session_id=pc-agent-snap1", map[string]interface{}{
		"op":            "exec",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"script": "mkdir -p \"$HOME/workspaces/app\" \"$HOME/.npm-global/bin\" && echo 'hello-foundry' > \"$HOME/workspaces/app/note.txt\" && printf '#!/bin/sh\\necho tool-v1\\n' > \"$HOME/.npm-global/bin/mytool\" && chmod +x \"$HOME/.npm-global/bin/mytool\" && mytool",
		},
	})
	execResult := execResp["result"].(map[string]interface{})
	if strings.TrimSpace(execResult["stdout"].(string)) != "tool-v1" {
		t.Fatalf("expected tool-v1 from persistent $HOME PATH, got %+v", execResult)
	}

	// Trigger snapshot A — blocks in PUT after archive creation!
	snapReqBody, _ := json.Marshal(map[string]interface{}{
		"op":            "trigger_async_snapshot",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"sessionId":        "pc-agent-snap1",
			"blobContainerUrl": blobServer.URL + "/snapshots",
		},
	})
	reqA, _ := http.NewRequest(http.MethodPost, ts1.URL+"/invocations?agent_session_id=pc-agent-snap1", bytes.NewReader(snapReqBody))
	reqA.Header.Set("Content-Type", "application/json")
	respA, err := http.DefaultClient.Do(reqA)
	if err != nil {
		t.Fatalf("trigger_async_snapshot A: %v", err)
	}
	respA.Body.Close()
	if respA.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", respA.StatusCode)
	}

	<-firstPutStarted

	// While snapshot A is uploading its archive, write turn-B's file and trigger snapshot B!
	if err := os.WriteFile(filepath.Join(home1, "workspaces", "app", "turn-b.txt"), []byte("turn-b-captured"), 0o644); err != nil {
		t.Fatalf("write turn-b.txt: %v", err)
	}
	respB, err := http.Post(ts1.URL+"/invocations?agent_session_id=pc-agent-snap1", "application/json", bytes.NewReader(snapReqBody))
	if err != nil {
		t.Fatalf("trigger_async_snapshot B: %v", err)
	}
	respB.Body.Close()
	if respB.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for coalesced snapshot B, got %d", respB.StatusCode)
	}

	// Release snapshot A's upload; worker must automatically run follow-up snapshot B!
	close(releaseFirstPut)
	srv1.snapshotter.WaitInFlight(15 * time.Second)
	status := srv1.snapshotter.Status()
	if status == nil || status.State != "completed" || status.Manifest == nil {
		t.Fatalf("expected completed coalesced snapshot, got %+v", status)
	}

	// Now simulate a FAILED manifest upload on a 3rd snapshot after mutating note.txt:
	// because archives use unique keys, the prior restorable backup MUST remain intact!
	failNextManifestPut.Store(true)
	_ = os.WriteFile(filepath.Join(home1, "workspaces", "app", "note.txt"), []byte("uncommitted-write"), 0o644)
	respC, err := http.Post(ts1.URL+"/invocations?agent_session_id=pc-agent-snap1", "application/json", bytes.NewReader(snapReqBody))
	if err != nil {
		t.Fatalf("trigger_async_snapshot C: %v", err)
	}
	respC.Body.Close()
	srv1.snapshotter.WaitInFlight(15 * time.Second)
	if srv1.snapshotter.Status().State != "failed" {
		t.Fatalf("expected 3rd snapshot to fail on simulated manifest error")
	}

	// Container 2: completely EMPTY $HOME simulating >30-day Foundry session eviction!
	// Must restore turn A + turn B cleanly without hash mismatch from failed snapshot C!
	home2 := t.TempDir()
	srv2 := NewServer(Config{HomeDir: home2, LauncherSecret: testLauncherSecret})
	ts2 := httptest.NewServer(srv2.Handler())
	defer ts2.Close()

	restoredResp := postInvocation(t, ts2.URL+"/invocations?agent_session_id=pc-agent-snap1", map[string]interface{}{
		"op":            "exec",
		"launcherToken": testLauncherSecret,
		"restore": map[string]interface{}{
			"sessionId":        "pc-agent-snap1",
			"blobContainerUrl": blobServer.URL + "/snapshots",
		},
		"payload": map[string]interface{}{
			"script": "cat \"$HOME/workspaces/app/note.txt\" && cat \"$HOME/workspaces/app/turn-b.txt\" && mytool",
		},
	})
	hyd := restoredResp["hydration"].(map[string]interface{})
	if hyd["source"] != "blob_restored" {
		t.Fatalf("expected blob_restored hydration, got %+v", hyd)
	}
	restoredOut := restoredResp["result"].(map[string]interface{})["stdout"].(string)
	if !strings.Contains(restoredOut, "hello-foundry") ||
		!strings.Contains(restoredOut, "turn-b-captured") ||
		!strings.Contains(restoredOut, "tool-v1") {
		t.Fatalf("expected restored turn A + turn B files and npm-global binary, got %q", restoredOut)
	}

	// Foreign session ArchiveKey in manifest MUST be rejected fail-closed!
	forgedManifest, _ := json.Marshal(SnapshotManifest{
		Version:    1,
		SessionID:  "pc-agent-victim",
		Codec:      "gzip",
		ArchiveKey: "pc-agent-snap1/home-forged.tar.gz",
	})
	blobMu.Lock()
	blobs["snapshots/pc-agent-victim/manifest.json"] = forgedManifest
	blobMu.Unlock()

	home3 := t.TempDir()
	snap3 := NewSnapshotter(home3)
	if _, err := snap3.EnsureHydrated(context.Background(), &RestoreRequest{
		SessionID:        "pc-agent-victim",
		BlobContainerURL: blobServer.URL + "/snapshots",
	}); err == nil || !strings.Contains(err.Error(), "invalid snapshot manifest archiveKey") {
		t.Fatalf("expected foreign session ArchiveKey to be rejected, got %v", err)
	}
}

func TestWebSocketMultiplexerRequiresAuth(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home, LauncherSecret: testLauncherSecret})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	addr := strings.TrimPrefix(ts.URL, "http://")

	// Unauthenticated WS upgrade -> 401
	unauthConn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial unauth: %v", err)
	}
	_, _ = unauthConn.Write([]byte("GET /invocations_ws?api-version=v1&agent_session_id=pc-agent-ws HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"))
	unauthLine, _ := bufio.NewReader(unauthConn).ReadString('\n')
	unauthConn.Close()
	if !strings.Contains(unauthLine, "401") {
		t.Fatalf("expected 401 on unauthenticated WS upgrade, got %q", unauthLine)
	}

	// Authenticated WS upgrade -> 101 Switching Protocols
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	handshake := "GET /invocations_ws?api-version=v1&agent_session_id=pc-agent-ws HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		HeaderLauncherToken + ": " + testLauncherSecret + "\r\n" +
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
