package launcher

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	hydratedMarkerFilename = ".paperclip-hydrated"
	maxSnapshotUploadTime  = 5 * time.Minute
	maxRestoreDownloadTime = 3 * time.Minute
)

// SnapshotManifest is stored alongside the compressed $HOME archive in Azure Blob Storage.
type SnapshotManifest struct {
	Version    int    `json:"version"`
	SessionID  string `json:"sessionId"`
	Codec      string `json:"codec"` // "zstd" or "gzip"
	ArchiveKey string `json:"archiveKey"`
	SHA256     string `json:"sha256"`
	Bytes      int64  `json:"bytes"`
	CreatedAt  string `json:"createdAt"`
}

// SnapshotRequest triggers a 100% asynchronous out-of-band $HOME backup.
type SnapshotRequest struct {
	SessionID        string `json:"sessionId"`
	BlobContainerURL string `json:"blobContainerUrl"` // e.g. https://acct.blob.core.windows.net/container?sv=...
	BlobSASToken     string `json:"blobSasToken,omitempty"`
	BearerToken      string `json:"bearerToken,omitempty"` // Optional Azure Managed Identity / Entra storage bearer token
}

// SnapshotJobStatus tracks the latest background snapshot state (event-driven; never polled internally).
type SnapshotJobStatus struct {
	JobID       string            `json:"jobId"`
	SessionID   string            `json:"sessionId"`
	State       string            `json:"state"` // "queued", "running", "completed", "failed"
	QueuedAt    string            `json:"queuedAt"`
	CompletedAt string            `json:"completedAt,omitempty"`
	DurationMs  int64             `json:"durationMs,omitempty"`
	Manifest    *SnapshotManifest `json:"manifest,omitempty"`
	Error       string            `json:"error,omitempty"`
}

// RestoreRequest describes where to fetch a prior >30d snapshot on cold boot.
type RestoreRequest struct {
	SessionID        string `json:"sessionId"`
	BlobContainerURL string `json:"blobContainerUrl"`
	BlobSASToken     string `json:"blobSasToken,omitempty"`
	BearerToken      string `json:"bearerToken,omitempty"`
}

// HydrationResult reports whether cold-boot hydration ran or was skipped (0ms hot path).
type HydrationResult struct {
	Hydrated   bool   `json:"hydrated"`
	Source     string `json:"source"` // "already_hydrated", "blob_restored", "fresh", "skipped_no_blob"
	DurationMs int64  `json:"durationMs"`
	ArchiveKey string `json:"archiveKey,omitempty"`
	SHA256     string `json:"sha256,omitempty"`
}

// Snapshotter runs event-driven, one-shot background $HOME snapshots to Azure Blob
// Storage and handles cold-boot >30d eviction restoration.
// It uses ZERO background polling loops or tickers.
type Snapshotter struct {
	homeDir    string
	httpClient *http.Client

	mu           sync.Mutex
	hydrateMu    sync.Mutex
	activeJob    *SnapshotJobStatus
	pendingReq   *SnapshotRequest
	pendingJob   *SnapshotJobStatus
	lastJob      *SnapshotJobStatus
	inFlightDone chan struct{}
	jobSeq       int64
}

func NewSnapshotter(homeDir string) *Snapshotter {
	return &Snapshotter{
		homeDir: homeDir,
		httpClient: &http.Client{
			Timeout: maxSnapshotUploadTime,
		},
	}
}

// TriggerAsync schedules a background snapshot job and returns immediately (<2ms)
// before tar/zstd compression even starts. If a snapshot is already in progress,
// it records a pending follow-up snapshot request so the latest $HOME mutations
// are guaranteed to be captured right after the active upload finishes.
func (s *Snapshotter) TriggerAsync(req SnapshotRequest) (SnapshotJobStatus, error) {
	sessionID := sanitizeSessionSegment(req.SessionID)
	if sessionID == "" {
		return SnapshotJobStatus{}, errors.New("sessionId is required for snapshot")
	}
	if strings.TrimSpace(req.BlobContainerURL) == "" {
		return SnapshotJobStatus{}, errors.New("blobContainerUrl is required for snapshot")
	}
	req.SessionID = sessionID

	s.mu.Lock()
	if s.activeJob != nil {
		reqCopy := req
		s.pendingReq = &reqCopy
		if s.pendingJob == nil {
			s.jobSeq++
			s.pendingJob = &SnapshotJobStatus{
				JobID:     fmt.Sprintf("snap-%d-%d", time.Now().UnixMilli(), s.jobSeq),
				SessionID: sessionID,
				State:     "queued",
				QueuedAt:  time.Now().UTC().Format(time.RFC3339Nano),
			}
		} else {
			s.pendingJob.SessionID = sessionID
			s.pendingJob.QueuedAt = time.Now().UTC().Format(time.RFC3339Nano)
		}
		cp := *s.pendingJob
		s.mu.Unlock()
		return cp, nil
	}

	s.jobSeq++
	job := &SnapshotJobStatus{
		JobID:     fmt.Sprintf("snap-%d-%d", time.Now().UnixMilli(), s.jobSeq),
		SessionID: sessionID,
		State:     "queued",
		QueuedAt:  time.Now().UTC().Format(time.RFC3339Nano),
	}
	done := make(chan struct{})
	s.activeJob = job
	s.lastJob = job
	s.inFlightDone = done
	snapshotCopy := *job
	s.mu.Unlock()

	// Fire-and-forget one-shot worker goroutine (event-driven, zero polling).
	go s.runSnapshotWorker(job, req, done)

	return snapshotCopy, nil
}

// Status returns the current or most recent snapshot job status.
// Reports "running" while either an active job or a coalesced pending job remains.
func (s *Snapshotter) Status() *SnapshotJobStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.activeJob != nil {
		cp := *s.activeJob
		if s.pendingReq != nil && cp.State != "queued" {
			cp.State = "running"
		}
		return &cp
	}
	if s.pendingJob != nil {
		cp := *s.pendingJob
		return &cp
	}
	if s.lastJob != nil {
		cp := *s.lastJob
		return &cp
	}
	return nil
}

// WaitInFlight waits up to timeout for all active and coalesced pending snapshots
// to finish (used during graceful SIGTERM shutdown).
func (s *Snapshotter) WaitInFlight(timeout time.Duration) {
	s.mu.Lock()
	done := s.inFlightDone
	s.mu.Unlock()
	if done == nil {
		return
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
	}
}

func (s *Snapshotter) runSnapshotWorker(initialJob *SnapshotJobStatus, initialReq SnapshotRequest, done chan struct{}) {
	defer close(done)

	job := initialJob
	req := initialReq

	for {
		started := time.Now()
		s.mu.Lock()
		job.State = "running"
		s.mu.Unlock()

		manifest, err := s.executeSnapshot(context.Background(), job.SessionID, req)
		elapsed := time.Since(started).Milliseconds()
		completedAt := time.Now().UTC().Format(time.RFC3339Nano)

		s.mu.Lock()
		job.DurationMs = elapsed
		job.CompletedAt = completedAt
		if err != nil {
			job.State = "failed"
			job.Error = err.Error()
		} else {
			job.State = "completed"
			job.Manifest = manifest
		}
		s.lastJob = job

		if s.pendingReq != nil && s.pendingJob != nil {
			nextReq := *s.pendingReq
			nextJob := s.pendingJob
			nextJob.State = "running"
			s.pendingReq = nil
			s.pendingJob = nil
			s.activeJob = nextJob
			s.lastJob = nextJob
			s.mu.Unlock()

			job = nextJob
			req = nextReq
			continue
		}

		s.activeJob = nil
		s.inFlightDone = nil
		s.mu.Unlock()
		return
	}
}

func (s *Snapshotter) executeSnapshot(ctx context.Context, sessionID string, req SnapshotRequest) (*SnapshotManifest, error) {
	tmpDir, err := os.MkdirTemp("", "paperclip-home-snap-*")
	if err != nil {
		return nil, fmt.Errorf("create snapshot temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	codec := "gzip"
	ext := "tar.gz"
	useZstd := hasExecutable("zstd")
	if useZstd {
		codec = "zstd"
		ext = "tar.zst"
	}

	archivePath := filepath.Join(tmpDir, "home-snapshot."+ext)
	excludes := []string{
		"--exclude=.paperclip-snapshot-tmp",
		"--exclude=./.paperclip-snapshot-tmp",
		"--exclude=.cache/pip",
		"--exclude=./.cache/pip",
		"--exclude=.cache/npm",
		"--exclude=./.cache/npm",
		"--exclude=.cache/pnpm",
		"--exclude=./.cache/pnpm",
		"--exclude=.paperclip-hydrated",
		"--exclude=./.paperclip-hydrated",
		"--exclude=.paperclip-runtime/paperclip-runner/bin",
		"--exclude=*/.paperclip-runtime/paperclip-runner/bin",
	}

	if useZstd {
		tarArgs := append([]string{"-cf", "-"}, excludes...)
		tarArgs = append(tarArgs, "-C", s.homeDir, ".")
		tarCmd := exec.CommandContext(ctx, "tar", tarArgs...)
		zstdCmd := exec.CommandContext(ctx, "zstd", "-q", "-3", "-o", archivePath)

		pipeReader, pipeWriter := io.Pipe()
		tarCmd.Stdout = pipeWriter
		zstdCmd.Stdin = pipeReader

		var tarStderr, zstdStderr bytes.Buffer
		tarCmd.Stderr = &tarStderr
		zstdCmd.Stderr = &zstdStderr

		if err := tarCmd.Start(); err != nil {
			_ = pipeWriter.Close()
			_ = pipeReader.Close()
			return nil, fmt.Errorf("start tar for snapshot: %w", err)
		}
		if err := zstdCmd.Start(); err != nil {
			_ = pipeWriter.Close()
			_ = pipeReader.Close()
			_ = tarCmd.Process.Kill()
			_ = tarCmd.Wait()
			return nil, fmt.Errorf("start zstd for snapshot: %w", err)
		}

		tarErr := tarCmd.Wait()
		_ = pipeWriter.Close()
		zstdErr := zstdCmd.Wait()
		_ = pipeReader.Close()

		if tarErr != nil {
			var exitErr *exec.ExitError
			// GNU tar exits 1 when a file changes while reading; allow exit 1 only when archive is non-empty.
			if !(errors.As(tarErr, &exitErr) && exitErr.ExitCode() == 1) {
				return nil, fmt.Errorf("tar archive $HOME failed: %w: %s", tarErr, strings.TrimSpace(tarStderr.String()))
			}
		}
		if zstdErr != nil {
			return nil, fmt.Errorf("zstd compress $HOME failed: %w: %s", zstdErr, strings.TrimSpace(zstdStderr.String()))
		}
	} else {
		tarArgs := append([]string{"-czf", archivePath}, excludes...)
		tarArgs = append(tarArgs, "-C", s.homeDir, ".")
		cmd := exec.CommandContext(ctx, "tar", tarArgs...)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			var exitErr *exec.ExitError
			if !(errors.As(err, &exitErr) && exitErr.ExitCode() == 1) {
				return nil, fmt.Errorf("tar archive $HOME failed: %w: %s", err, strings.TrimSpace(stderr.String()))
			}
		}
	}

	info, statErr := os.Stat(archivePath)
	if statErr != nil || info.Size() == 0 {
		return nil, fmt.Errorf("snapshot archive was not produced at %s", archivePath)
	}

	sumHex, byteSize, err := sha256File(archivePath)
	if err != nil {
		return nil, fmt.Errorf("hash snapshot archive: %w", err)
	}

	// Upload each archive under a unique immutable key so an interrupted or failed
	// manifest PUT never corrupts the previous restorable backup.
	shortHash := sumHex
	if len(shortHash) > 12 {
		shortHash = shortHash[:12]
	}
	archiveKey := fmt.Sprintf("%s/home-%d-%s.%s", sessionID, time.Now().UTC().UnixMilli(), shortHash, ext)
	manifestKey := sessionID + "/manifest.json"

	archiveURL, err := buildBlobObjectURL(req.BlobContainerURL, archiveKey, req.BlobSASToken)
	if err != nil {
		return nil, fmt.Errorf("build archive blob URL: %w", err)
	}
	manifestURL, err := buildBlobObjectURL(req.BlobContainerURL, manifestKey, req.BlobSASToken)
	if err != nil {
		return nil, fmt.Errorf("build manifest blob URL: %w", err)
	}

	// Upload immutable archive first, then commit manifest atomically.
	if err := s.putBlockBlobFile(ctx, archiveURL, archivePath, byteSize, "application/octet-stream", req.BearerToken); err != nil {
		return nil, fmt.Errorf("upload home archive: %w", err)
	}

	manifest := &SnapshotManifest{
		Version:    1,
		SessionID:  sessionID,
		Codec:      codec,
		ArchiveKey: archiveKey,
		SHA256:     sumHex,
		Bytes:      byteSize,
		CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		return nil, err
	}
	if err := s.putBlockBlobBytes(ctx, manifestURL, manifestBytes, "application/json", req.BearerToken); err != nil {
		return nil, fmt.Errorf("upload snapshot manifest: %w", err)
	}
	return manifest, nil
}

// validateSnapshotArchiveKey enforces that manifest.ArchiveKey belongs strictly
// to the expected session prefix with no path traversal or foreign prefix.
func validateSnapshotArchiveKey(sessionID, archiveKey string) error {
	if archiveKey == "" ||
		strings.HasPrefix(archiveKey, "/") ||
		strings.Contains(archiveKey, "..") ||
		strings.Contains(archiveKey, "\\") ||
		strings.ContainsRune(archiveKey, 0) ||
		!strings.HasPrefix(archiveKey, sessionID+"/") {
		return fmt.Errorf("invalid snapshot manifest archiveKey %q for session %q", archiveKey, sessionID)
	}
	rest := strings.TrimPrefix(archiveKey, sessionID+"/")
	if rest == "" || strings.Contains(rest, "/") {
		return fmt.Errorf("invalid snapshot manifest archiveKey %q for session %q", archiveKey, sessionID)
	}
	return nil
}

func validateRestoreTarStream(r io.Reader, destDir string) error {
	tr := tar.NewReader(r)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read snapshot tar header: %w", err)
		}
		if strings.ContainsRune(hdr.Name, 0) {
			return errors.New("snapshot tar entry contains NUL byte")
		}
		clean := filepath.Clean(hdr.Name)
		if clean == "." || clean == "" {
			continue
		}
		if filepath.IsAbs(hdr.Name) || filepath.IsAbs(clean) || clean == ".." || strings.HasPrefix(clean, ".."+string(os.PathSeparator)) {
			return fmt.Errorf("snapshot tar entry escapes $HOME: %q", hdr.Name)
		}
		destPath, err := ConfinePath(destDir, filepath.Join(destDir, clean))
		if err != nil {
			return fmt.Errorf("snapshot tar confinement violation: %w", err)
		}

		switch hdr.Typeflag {
		case tar.TypeDir, tar.TypeReg, tar.TypeRegA:
			// Safe regular entry.
		case tar.TypeSymlink:
			linkTarget := hdr.Linkname
			if filepath.IsAbs(linkTarget) {
				if _, err := ConfinePath(destDir, linkTarget); err != nil {
					return fmt.Errorf("snapshot tar symlink %q targets outside $HOME (%q)", hdr.Name, linkTarget)
				}
			} else {
				resolved := filepath.Clean(filepath.Join(filepath.Dir(destPath), linkTarget))
				if _, err := ConfinePath(destDir, resolved); err != nil {
					return fmt.Errorf("snapshot tar symlink %q escapes $HOME: %w", hdr.Name, err)
				}
			}
		case tar.TypeLink:
			linkTarget := filepath.Clean(hdr.Linkname)
			if filepath.IsAbs(hdr.Linkname) || filepath.IsAbs(linkTarget) || linkTarget == ".." || strings.HasPrefix(linkTarget, ".."+string(os.PathSeparator)) {
				return fmt.Errorf("snapshot tar hardlink %q escapes $HOME (%q)", hdr.Name, hdr.Linkname)
			}
			if _, err := ConfinePath(destDir, filepath.Join(destDir, linkTarget)); err != nil {
				return fmt.Errorf("snapshot tar hardlink %q escapes $HOME: %w", hdr.Name, err)
			}
		case tar.TypeChar, tar.TypeBlock, tar.TypeFifo:
			return fmt.Errorf("snapshot tar contains forbidden device/FIFO entry %q", hdr.Name)
		default:
			// Ignore PAX/GNU extended headers.
		}
	}
}

func validateRestoreArchiveFile(ctx context.Context, archivePath, codec, destDir string) error {
	if codec == "zstd" || strings.HasSuffix(archivePath, ".zst") {
		zstdCmd := exec.CommandContext(ctx, "zstd", "-dc", archivePath)
		stdout, err := zstdCmd.StdoutPipe()
		if err != nil {
			return err
		}
		var stderr bytes.Buffer
		zstdCmd.Stderr = &stderr
		if err := zstdCmd.Start(); err != nil {
			return fmt.Errorf("start zstd for snapshot validation: %w", err)
		}
		valErr := validateRestoreTarStream(stdout, destDir)
		if valErr != nil {
			_ = zstdCmd.Process.Kill()
			_ = zstdCmd.Wait()
			return valErr
		}
		_, _ = io.Copy(io.Discard, stdout)
		if err := zstdCmd.Wait(); err != nil {
			return fmt.Errorf("zstd validate snapshot failed: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
		return nil
	}

	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()
	gzr, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("open snapshot gzip archive: %w", err)
	}
	defer gzr.Close()
	return validateRestoreTarStream(gzr, destDir)
}

// EnsureHydrated checks $HOME/.paperclip-hydrated.
// On warm turns or <30d Foundry volume resumes, this is a single stat() (~0.01ms)
// and performs ZERO network or Blob work.
// Only if the marker is missing AND restoreReq has a BlobContainerURL does it
// attempt to download, verify, and extract the saved >30d snapshot.
func (s *Snapshotter) EnsureHydrated(ctx context.Context, restoreReq *RestoreRequest) (HydrationResult, error) {
	markerPath := filepath.Join(s.homeDir, hydratedMarkerFilename)
	// Fast path: lock-free stat check.
	if _, err := os.Stat(markerPath); err == nil {
		return HydrationResult{Hydrated: true, Source: "already_hydrated", DurationMs: 0}, nil
	}

	s.hydrateMu.Lock()
	defer s.hydrateMu.Unlock()

	if _, err := os.Stat(markerPath); err == nil {
		return HydrationResult{Hydrated: true, Source: "already_hydrated", DurationMs: 0}, nil
	}

	started := time.Now()
	if restoreReq == nil || strings.TrimSpace(restoreReq.BlobContainerURL) == "" || sanitizeSessionSegment(restoreReq.SessionID) == "" {
		_ = writeHydratedMarker(markerPath, "fresh")
		return HydrationResult{
			Hydrated:   true,
			Source:     "skipped_no_blob",
			DurationMs: time.Since(started).Milliseconds(),
		}, nil
	}

	sessionID := sanitizeSessionSegment(restoreReq.SessionID)
	manifestKey := sessionID + "/manifest.json"
	manifestURL, err := buildBlobObjectURL(restoreReq.BlobContainerURL, manifestKey, restoreReq.BlobSASToken)
	if err != nil {
		return HydrationResult{}, err
	}

	restoreCtx, cancel := context.WithTimeout(ctx, maxRestoreDownloadTime)
	defer cancel()

	manifestBytes, status, err := s.getBlobBytes(restoreCtx, manifestURL, restoreReq.BearerToken)
	if err != nil {
		return HydrationResult{}, fmt.Errorf("fetch snapshot manifest: %w", err)
	}
	if status == http.StatusNotFound {
		// Brand new session with no prior snapshot — mark hydrated so future turns pay 0ms.
		_ = writeHydratedMarker(markerPath, "fresh")
		return HydrationResult{
			Hydrated:   true,
			Source:     "fresh",
			DurationMs: time.Since(started).Milliseconds(),
		}, nil
	}
	if status < 200 || status >= 300 {
		return HydrationResult{}, fmt.Errorf("snapshot manifest fetch returned HTTP %d", status)
	}

	var manifest SnapshotManifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return HydrationResult{}, fmt.Errorf("parse snapshot manifest: %w", err)
	}
	if err := validateSnapshotArchiveKey(sessionID, manifest.ArchiveKey); err != nil {
		return HydrationResult{}, err
	}

	archiveURL, err := buildBlobObjectURL(restoreReq.BlobContainerURL, manifest.ArchiveKey, restoreReq.BlobSASToken)
	if err != nil {
		return HydrationResult{}, err
	}

	tmpDir, err := os.MkdirTemp("", "paperclip-home-restore-*")
	if err != nil {
		return HydrationResult{}, err
	}
	defer os.RemoveAll(tmpDir)

	archivePath := filepath.Join(tmpDir, filepath.Base(manifest.ArchiveKey))
	archiveStatus, err := s.downloadBlobToFile(restoreCtx, archiveURL, archivePath, restoreReq.BearerToken)
	if err != nil {
		return HydrationResult{}, fmt.Errorf("download snapshot archive: %w", err)
	}
	if archiveStatus != http.StatusOK {
		return HydrationResult{}, fmt.Errorf("snapshot archive download returned HTTP %d", archiveStatus)
	}

	if manifest.SHA256 != "" {
		actualHash, _, err := sha256File(archivePath)
		if err != nil {
			return HydrationResult{}, err
		}
		if !strings.EqualFold(actualHash, manifest.SHA256) {
			return HydrationResult{}, fmt.Errorf("snapshot archive sha256 mismatch: expected %s got %s", manifest.SHA256, actualHash)
		}
	}

	if err := os.MkdirAll(s.homeDir, 0o755); err != nil {
		return HydrationResult{}, err
	}
	if err := validateRestoreArchiveFile(restoreCtx, archivePath, manifest.Codec, s.homeDir); err != nil {
		return HydrationResult{}, err
	}

	if manifest.Codec == "zstd" || strings.HasSuffix(manifest.ArchiveKey, ".zst") {
		zstdCmd := exec.CommandContext(restoreCtx, "zstd", "-dc", archivePath)
		tarCmd := exec.CommandContext(restoreCtx, "tar", "--no-same-owner", "-xf", "-", "-C", s.homeDir)
		pipeReader, pipeWriter := io.Pipe()
		zstdCmd.Stdout = pipeWriter
		tarCmd.Stdin = pipeReader
		var zstdStderr, tarStderr bytes.Buffer
		zstdCmd.Stderr = &zstdStderr
		tarCmd.Stderr = &tarStderr
		if err := zstdCmd.Start(); err != nil {
			_ = pipeWriter.Close()
			_ = pipeReader.Close()
			return HydrationResult{}, fmt.Errorf("start zstd decompress: %w", err)
		}
		if err := tarCmd.Start(); err != nil {
			_ = pipeWriter.Close()
			_ = pipeReader.Close()
			_ = zstdCmd.Process.Kill()
			_ = zstdCmd.Wait()
			return HydrationResult{}, fmt.Errorf("start tar extract: %w", err)
		}
		zstdErr := zstdCmd.Wait()
		_ = pipeWriter.Close()
		tarErr := tarCmd.Wait()
		_ = pipeReader.Close()
		if zstdErr != nil {
			return HydrationResult{}, fmt.Errorf("zstd decompress restored $HOME failed: %w: %s", zstdErr, strings.TrimSpace(zstdStderr.String()))
		}
		if tarErr != nil {
			return HydrationResult{}, fmt.Errorf("extract restored $HOME archive: %w: %s", tarErr, strings.TrimSpace(tarStderr.String()))
		}
	} else {
		cmd := exec.CommandContext(restoreCtx, "tar", "--no-same-owner", "-xzf", archivePath, "-C", s.homeDir)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		if err := cmd.Run(); err != nil {
			return HydrationResult{}, fmt.Errorf("extract restored $HOME archive: %w: %s", err, strings.TrimSpace(stderr.String()))
		}
	}

	_ = EnsurePersistentHomeDirs(s.homeDir)
	_ = writeHydratedMarker(markerPath, "restored:"+manifest.SHA256)

	return HydrationResult{
		Hydrated:   true,
		Source:     "blob_restored",
		DurationMs: time.Since(started).Milliseconds(),
		ArchiveKey: manifest.ArchiveKey,
		SHA256:     manifest.SHA256,
	}, nil
}

// IsHydrated checks whether the $HOME/.paperclip-hydrated marker exists.
func (s *Snapshotter) IsHydrated() bool {
	_, err := os.Stat(filepath.Join(s.homeDir, hydratedMarkerFilename))
	return err == nil
}

func (s *Snapshotter) putBlockBlobFile(ctx context.Context, targetURL, filePath string, size int64, contentType, bearerToken string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL, f)
	if err != nil {
		return err
	}
	req.ContentLength = size
	req.Header.Set("x-ms-blob-type", "BlockBlob")
	req.Header.Set("Content-Type", contentType)
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
		req.Header.Set("x-ms-version", "2023-11-03")
	}

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("PUT blob returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

func (s *Snapshotter) putBlockBlobBytes(ctx context.Context, targetURL string, data []byte, contentType, bearerToken string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.ContentLength = int64(len(data))
	req.Header.Set("x-ms-blob-type", "BlockBlob")
	req.Header.Set("Content-Type", contentType)
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
		req.Header.Set("x-ms-version", "2023-11-03")
	}

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("PUT blob returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

func (s *Snapshotter) getBlobBytes(ctx context.Context, targetURL, bearerToken string) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, 0, err
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
		req.Header.Set("x-ms-version", "2023-11-03")
	}
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	return data, resp.StatusCode, err
}

func (s *Snapshotter) downloadBlobToFile(ctx context.Context, targetURL, destPath, bearerToken string) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return 0, err
	}
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
		req.Header.Set("x-ms-version", "2023-11-03")
	}
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return resp.StatusCode, nil
	}
	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, err
	}
	defer out.Close()
	if _, err := io.Copy(out, resp.Body); err != nil {
		return 0, err
	}
	return resp.StatusCode, nil
}

func buildBlobObjectURL(containerURL, objectPath, sasToken string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(containerURL))
	if err != nil {
		return "", err
	}
	if parsed.Scheme != "https" && parsed.Scheme != "http" {
		return "", fmt.Errorf("unsupported blob URL scheme: %s", parsed.Scheme)
	}
	cleanPath := strings.TrimRight(parsed.Path, "/") + "/" + strings.TrimLeft(objectPath, "/")
	parsed.Path = cleanPath

	sas := strings.TrimPrefix(strings.TrimSpace(sasToken), "?")
	if sas != "" {
		if parsed.RawQuery != "" {
			parsed.RawQuery = parsed.RawQuery + "&" + sas
		} else {
			parsed.RawQuery = sas
		}
	}
	return parsed.String(), nil
}

func sanitizeSessionSegment(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	for _, r := range trimmed {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		}
	}
	out := b.String()
	if out == "" || out == "." || out == ".." || strings.Contains(out, "..") {
		return ""
	}
	if len(out) > 128 {
		out = out[:128]
	}
	return out
}

func writeHydratedMarker(markerPath, value string) error {
	payload := fmt.Sprintf("%s\n%s\n", value, time.Now().UTC().Format(time.RFC3339Nano))
	return os.WriteFile(markerPath, []byte(payload), 0o644)
}

func sha256File(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

func hasExecutable(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}
