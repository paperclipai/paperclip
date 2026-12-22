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
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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

	// 4. Short-lived HMAC-SHA256 request signature (X-Paperclip-Launcher-Signature & in-body launcherSignature) -> 200
	nowSec := strconv.FormatInt(time.Now().Unix(), 10)
	sigMac := hmac.New(sha256.New, []byte(testLauncherSecret))
	sigMac.Write([]byte(nowSec + "\npc-agent-1\nping"))
	reqSig := "t=" + nowSec + ",v1=" + hex.EncodeToString(sigMac.Sum(nil))

	bodySigPayload := []byte(`{"op":"ping","launcherSignature":"` + reqSig + `"}`)
	respBodySig, err := http.Post(ts.URL+"/invocations?agent_session_id=pc-agent-1", "application/json", bytes.NewReader(bodySigPayload))
	if err != nil {
		t.Fatalf("body signature post: %v", err)
	}
	respBodySig.Body.Close()
	if respBodySig.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid in-body launcherSignature, got %d", respBodySig.StatusCode)
	}

	// Wrong session binding or expired timestamp on launcherSignature -> 401
	respWrongSession, err := http.Post(ts.URL+"/invocations?agent_session_id=pc-agent-other", "application/json", bytes.NewReader(bodySigPayload))
	if err != nil {
		t.Fatalf("wrong session signature post: %v", err)
	}
	respWrongSession.Body.Close()
	if respWrongSession.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when launcherSignature sessionId does not match request, got %d", respWrongSession.StatusCode)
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

func TestExecWithCwdOutsideHomeSucceedsWithoutOwnershipScan(t *testing.T) {
	home := t.TempDir()
	outsideCwd := t.TempDir()
	sentinel := filepath.Join(outsideCwd, "untouched.txt")
	if err := os.WriteFile(sentinel, []byte("ok"), 0o600); err != nil {
		t.Fatalf("write sentinel: %v", err)
	}
	beforeStat, err := os.Lstat(sentinel)
	if err != nil {
		t.Fatalf("lstat before: %v", err)
	}

	exec := NewExecutor(home)
	res, err := exec.Run(context.Background(), ExecRequest{
		Command: "pwd",
		Cwd:     outsideCwd,
	})
	if err != nil {
		t.Fatalf("Executor.Run outside homeDir failed: %v", err)
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		t.Fatalf("expected exit 0, got %+v", res)
	}
	afterStat, err := os.Lstat(sentinel)
	if err != nil || afterStat.Mode() != beforeStat.Mode() {
		t.Fatalf("expected outside file untouched, before=%v after=%v err=%v", beforeStat.Mode(), afterStat.Mode(), err)
	}
}

func TestExecResolvesDirectCommandFromChildHomePathWhenLauncherPathIsSystemOnly(t *testing.T) {
	home := t.TempDir()
	if err := EnsurePersistentHomeDirs(home); err != nil {
		t.Fatalf("EnsurePersistentHomeDirs: %v", err)
	}
	cowsayPath := filepath.Join(home, ".npm-global", "bin", "cowsay")
	if err := os.WriteFile(cowsayPath, []byte("#!/bin/sh\necho \"moo:$1\"\n"), 0o755); err != nil {
		t.Fatalf("write cowsay: %v", err)
	}

	// Restrict launcher process PATH strictly to system dirs (excluding homeDir!).
	t.Setenv("PATH", "/usr/bin:/bin")
	if strings.Contains(os.Getenv("PATH"), home) {
		t.Fatalf("launcher PATH unexpectedly contained homeDir")
	}

	exec := NewExecutor(home)
	res, err := exec.Run(context.Background(), ExecRequest{
		Command: "cowsay",
		Args:    []string{"hello"},
	})
	if err != nil {
		t.Fatalf("Executor.Run direct command from child $HOME PATH failed: %v", err)
	}
	if res.ExitCode == nil || *res.ExitCode != 0 {
		t.Fatalf("expected exitCode=0, got %+v", res)
	}
	if strings.TrimSpace(res.Stdout) != "moo:hello" {
		t.Fatalf("expected stdout 'moo:hello', got %q", res.Stdout)
	}
	if strings.Contains(os.Getenv("PATH"), home) {
		t.Fatalf("launcher process PATH must remain isolated from homeDir")
	}
}

func TestSyncInEmbeddedPublishedMarkerRemovedWhenPostUploadFails(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home, LauncherSecret: testLauncherSecret})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	digest := strings.Repeat("c", 64)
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

func TestSyncInReplacesExistingLeafSymlinksAtomicallyWithoutFollowingTarget(t *testing.T) {
	home := t.TempDir()
	outsideDir := t.TempDir()
	outsideTarget := filepath.Join(outsideDir, "do-not-touch.txt")
	if err := os.WriteFile(outsideTarget, []byte("original-outside"), 0o644); err != nil {
		t.Fatalf("write outside target: %v", err)
	}

	targetDir := filepath.Join(home, "workspaces", "app")
	if err := os.MkdirAll(filepath.Join(targetDir, "releases"), 0o755); err != nil {
		t.Fatalf("mkdir releases: %v", err)
	}
	releaseTarget := filepath.Join(targetDir, "releases", "tool")
	if err := os.WriteFile(releaseTarget, []byte("v1-release-binary"), 0o755); err != nil {
		t.Fatalf("write release tool: %v", err)
	}

	// Pre-existing leaf symlinks inside workspace:
	// 1. in-tree relative symlink: tool -> releases/tool
	// 2. external leaf symlink: ext -> <outsideDir>/do-not-touch.txt
	// 3. single-file leaf symlink: direct-link.txt -> <outsideDir>/do-not-touch.txt
	if err := os.Symlink("releases/tool", filepath.Join(targetDir, "tool")); err != nil {
		t.Fatalf("symlink tool: %v", err)
	}
	if err := os.Symlink(outsideTarget, filepath.Join(targetDir, "ext")); err != nil {
		t.Fatalf("symlink ext: %v", err)
	}
	directLink := filepath.Join(targetDir, "direct-link.txt")
	if err := os.Symlink(outsideTarget, directLink); err != nil {
		t.Fatalf("symlink direct-link: %v", err)
	}

	exec := NewExecutor(home)

	// Directory sync_in where `tool` and `ext` are now regular files!
	updatedTar := makeTestTarGz(t, map[string]string{
		"tool": "v2-regular-tool",
		"ext":  "v2-regular-ext",
	})
	if _, err := HandleSyncIn(context.Background(), home, exec, SyncInRequest{
		TargetPath:    targetDir,
		Kind:          "directory",
		ContentBase64: base64.StdEncoding.EncodeToString(updatedTar),
		AllowedRoot:   home,
	}); err != nil {
		t.Fatalf("directory HandleSyncIn replacing leaf symlinks failed: %v", err)
	}

	// Single-file sync_in replacing `direct-link.txt` with a regular file!
	if _, err := HandleSyncIn(context.Background(), home, exec, SyncInRequest{
		TargetPath:    directLink,
		Kind:          "file",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte("v2-direct-file")),
		AllowedRoot:   home,
	}); err != nil {
		t.Fatalf("single-file HandleSyncIn replacing leaf symlink failed: %v", err)
	}

	// Verify all 3 leaf paths are now regular files (NOT symlinks!) with updated bytes,
	// AND neither `releases/tool` nor `outsideTarget` was modified!
	for pathToCheck, wantContent := range map[string]string{
		filepath.Join(targetDir, "tool"): "v2-regular-tool",
		filepath.Join(targetDir, "ext"):  "v2-regular-ext",
		directLink:                       "v2-direct-file",
	} {
		st, err := os.Lstat(pathToCheck)
		if err != nil {
			t.Fatalf("lstat %s: %v", pathToCheck, err)
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.Mode().IsRegular() {
			t.Fatalf("expected %s to be replaced by a regular file, mode=%v", pathToCheck, st.Mode())
		}
		got, err := os.ReadFile(pathToCheck)
		if err != nil || string(got) != wantContent {
			t.Fatalf("expected %s=%q, got %q (err=%v)", pathToCheck, wantContent, string(got), err)
		}
	}

	if gotRelease, _ := os.ReadFile(releaseTarget); string(gotRelease) != "v1-release-binary" {
		t.Fatalf("in-tree symlink target releases/tool was overwritten: %q", string(gotRelease))
	}
	if gotOutside, _ := os.ReadFile(outsideTarget); string(gotOutside) != "original-outside" {
		t.Fatalf("external symlink target was overwritten: %q", string(gotOutside))
	}

	// Symlinked ANCESTOR directory (`evil_sub -> outsideDir`) MUST still be rejected!
	_ = os.Symlink(outsideDir, filepath.Join(targetDir, "evil_sub"))
	if _, err := HandleSyncIn(context.Background(), home, exec, SyncInRequest{
		TargetPath:    filepath.Join(targetDir, "evil_sub", "pwn.txt"),
		Kind:          "file",
		ContentBase64: base64.StdEncoding.EncodeToString([]byte("nope")),
		AllowedRoot:   home,
	}); err == nil {
		t.Fatalf("expected single-file sync_in through symlinked ancestor directory to fail!")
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

	if _, _, _, err := createGzipTarConfined(exportDir, home, nil, true, 16); err == nil || !strings.Contains(err.Error(), "exceeds maximum limit") {
		t.Fatalf("expected compressed archive size cap error, got %v", err)
	}
}

func TestWebSocketMultiplexerRequiresAuth(t *testing.T) {
	home := t.TempDir()
	srv := NewServer(Config{HomeDir: home, LauncherSecret: testLauncherSecret})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	addr := strings.TrimPrefix(ts.URL, "http://")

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

func TestPersistentHomeWritesNpmrcPrefixAndRefusesPrePlantedSymlinks(t *testing.T) {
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

	// Pre-plant symlinks at $HOME/.npmrc -> <outside>/outside-target and $HOME/.config -> <outside>/outside-dir:
	// EnsurePersistentHomeDirs MUST refuse to follow both symlinks and never touch <outside>!
	poisonedHome := t.TempDir()
	outsideSandbox := t.TempDir()
	outsideFile := filepath.Join(outsideSandbox, "outside-target")
	outsideDir := filepath.Join(outsideSandbox, "outside-dir")

	if err := os.Symlink(outsideFile, filepath.Join(poisonedHome, ".npmrc")); err != nil {
		t.Fatalf("plant .npmrc symlink: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(poisonedHome, ".config")); err != nil {
		t.Fatalf("plant .config symlink: %v", err)
	}

	err = EnsurePersistentHomeDirs(poisonedHome)
	if err == nil {
		t.Fatalf("expected EnsurePersistentHomeDirs to reject pre-planted symlinks")
	}
	if _, statErr := os.Lstat(outsideFile); !os.IsNotExist(statErr) {
		t.Fatalf("outside file target %q was created through .npmrc symlink!", outsideFile)
	}
	if _, statErr := os.Lstat(outsideDir); !os.IsNotExist(statErr) {
		t.Fatalf("outside dir target %q was created through .config symlink!", outsideDir)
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
