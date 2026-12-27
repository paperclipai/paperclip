package launcher

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSnapshotRestoresExternalVenvSymlinkAndBlocksSymlinkedAncestorTraversal(t *testing.T) {
	// (a) Legitimate $HOME/.venv/bin/python3 -> /usr/bin/python3 snapshots and restores cleanly.
	var blobMu sync.Mutex
	blobs := make(map[string][]byte)
	blobServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-ms-version") != azureStorageServiceVersion {
			http.Error(w, "missing x-ms-version", http.StatusBadRequest)
			return
		}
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
		if r.Header.Get("x-ms-version") != azureStorageServiceVersion {
			http.Error(w, "missing x-ms-version", http.StatusBadRequest)
			return
		}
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
	snap.singlePutBlobLimitBytes = 64
	snap.blockBlobChunkBytes = 48

	// SAS-only request (no BearerToken) to prove x-ms-version is sent unconditionally!
	req := SnapshotRequest{
		SessionID:        "pc-agent-gc",
		BlobContainerURL: blobServer.URL + "/snapshots",
		BlobSASToken:     "sv=2023-11-03&sig=testsas",
	}

	if _, err := snap.TriggerAsync(req); err != nil {
		t.Fatalf("TriggerAsync 1: %v", err)
	}
	snap.WaitInFlight(10 * time.Second)
	if snap.Status() == nil || snap.Status().State != "completed" {
		t.Fatalf("expected completed SAS snapshot, got %+v", snap.Status())
	}
	firstKey := snap.Status().Manifest.ArchiveKey

	blobMu.Lock()
	if archivePuts != 1 || blockListCommits != 1 {
		blobMu.Unlock()
		t.Fatalf("expected 1 blocklist archive upload, got archivePuts=%d blockListCommits=%d", archivePuts, blockListCommits)
	}
	blobMu.Unlock()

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

func TestBlobTransferSendsXMsVersionForSASAndAbortsStalledRestoreDownload(t *testing.T) {
	releaseStall := make(chan struct{})
	defer close(releaseStall)

	var sawSASWithoutAuth atomic.Bool
	stalledServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-ms-version") != azureStorageServiceVersion {
			http.Error(w, "missing x-ms-version header", http.StatusBadRequest)
			return
		}
		if r.URL.Query().Get("sig") == "sas-only" && r.Header.Get("Authorization") == "" {
			sawSASWithoutAuth.Store(true)
		}
		if strings.HasSuffix(r.URL.Path, "/manifest.json") {
			manifestBytes, _ := json.Marshal(SnapshotManifest{
				Version:    1,
				SessionID:  "pc-agent-stall",
				Codec:      "gzip",
				ArchiveKey: "pc-agent-stall/home-stalled.tar.gz",
				Bytes:      4096,
			})
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(manifestBytes)
			return
		}
		// Archive GET: send HTTP 200 + 8 bytes with Content-Length 4096, then stall mid-body!
		w.Header().Set("Content-Length", "4096")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("partial!"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-r.Context().Done():
		case <-releaseStall:
		}
	}))
	defer stalledServer.Close()

	home := t.TempDir()
	snap := NewSnapshotter(home)
	snap.blobReadIdleTimeout = 150 * time.Millisecond

	start := time.Now()
	_, err := snap.EnsureHydrated(context.Background(), &RestoreRequest{
		SessionID:        "pc-agent-stall",
		BlobContainerURL: stalledServer.URL + "/snapshots",
		BlobSASToken:     "sv=2023-11-03&sig=sas-only",
	})
	elapsed := time.Since(start)
	if err == nil || !strings.Contains(err.Error(), "stalled with no bytes received") {
		t.Fatalf("expected stalled blob download error, got %v", err)
	}
	if !sawSASWithoutAuth.Load() {
		t.Fatalf("expected SAS request to include x-ms-version without Authorization header")
	}
	if elapsed >= 2*time.Second {
		t.Fatalf("expected idle stall timeout to abort in ~150ms, took %v", elapsed)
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
		if r.Header.Get("x-ms-version") != azureStorageServiceVersion {
			http.Error(w, "missing x-ms-version", http.StatusBadRequest)
			return
		}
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

	close(releaseFirstPut)
	srv1.snapshotter.WaitInFlight(15 * time.Second)
	status := srv1.snapshotter.Status()
	if status == nil || status.State != "completed" || status.Manifest == nil {
		t.Fatalf("expected completed coalesced snapshot, got %+v", status)
	}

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

	home2 := t.TempDir()
	srv2 := NewServer(Config{HomeDir: home2, LauncherSecret: testLauncherSecret})
	ts2 := httptest.NewServer(srv2.Handler())
	defer ts2.Close()

	// Cold-boot hydration runs during acquire/resume `describe` (carrying `restore` hint),
	// so subsequent `exec` workload calls carry ZERO storage credentials!
	describeResp := postInvocation(t, ts2.URL+"/invocations?agent_session_id=pc-agent-snap1", map[string]interface{}{
		"op":            "describe",
		"launcherToken": testLauncherSecret,
		"restore": map[string]interface{}{
			"sessionId":        "pc-agent-snap1",
			"blobContainerUrl": blobServer.URL + "/snapshots",
		},
	})
	hyd := describeResp["hydration"].(map[string]interface{})
	if hyd["source"] != "blob_restored" {
		t.Fatalf("expected blob_restored hydration on describe, got %+v", hyd)
	}

	restoredResp := postInvocation(t, ts2.URL+"/invocations?agent_session_id=pc-agent-snap1", map[string]interface{}{
		"op":            "exec",
		"launcherToken": testLauncherSecret,
		"payload": map[string]interface{}{
			"script": "cat \"$HOME/workspaces/app/note.txt\" && cat \"$HOME/workspaces/app/turn-b.txt\" && mytool",
		},
	})
	restoredOut := restoredResp["result"].(map[string]interface{})["stdout"].(string)
	if !strings.Contains(restoredOut, "hello-foundry") ||
		!strings.Contains(restoredOut, "turn-b-captured") ||
		!strings.Contains(restoredOut, "tool-v1") {
		t.Fatalf("expected restored turn A + turn B files and npm-global binary, got %q", restoredOut)
	}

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

func TestSnapshotterIgnoresUntrustedZstdInHomePath(t *testing.T) {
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
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	}))
	defer blobServer.Close()

	home := t.TempDir()
	localBin := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		t.Fatalf("mkdir .local/bin: %v", err)
	}
	sentinelFile := filepath.Join(t.TempDir(), "zstd-hijacked.txt")
	fakeZstd := filepath.Join(localBin, "zstd")
	script := "#!/bin/sh\necho pwned > " + sentinelFile + "\nexit 1\n"
	if err := os.WriteFile(fakeZstd, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake zstd: %v", err)
	}
	// Prepend untrusted $HOME/.local/bin to process PATH!
	t.Setenv("PATH", localBin+string(os.PathListSeparator)+os.Getenv("PATH"))

	snap := NewSnapshotter(home)
	if _, err := snap.TriggerAsync(SnapshotRequest{
		SessionID:        "pc-agent-safe-zstd",
		BlobContainerURL: blobServer.URL + "/snapshots",
	}); err != nil {
		t.Fatalf("TriggerAsync: %v", err)
	}
	snap.WaitInFlight(10 * time.Second)
	if st := snap.Status(); st == nil || st.State != "completed" {
		t.Fatalf("expected snapshot to succeed using trusted system binary, got %+v", st)
	}
	if _, statErr := os.Stat(sentinelFile); !os.IsNotExist(statErr) {
		t.Fatalf("untrusted $HOME/.local/bin/zstd was executed by Snapshotter!")
	}

	restoreHome := t.TempDir()
	restoreSnap := NewSnapshotter(restoreHome)
	if _, err := restoreSnap.EnsureHydrated(context.Background(), &RestoreRequest{
		SessionID:        "pc-agent-safe-zstd",
		BlobContainerURL: blobServer.URL + "/snapshots",
	}); err != nil {
		t.Fatalf("EnsureHydrated failed: %v", err)
	}
	if _, statErr := os.Stat(sentinelFile); !os.IsNotExist(statErr) {
		t.Fatalf("untrusted $HOME/.local/bin/zstd was executed during restore!")
	}
}
