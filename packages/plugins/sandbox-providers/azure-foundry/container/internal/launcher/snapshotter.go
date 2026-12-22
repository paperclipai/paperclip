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
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const hydratedMarkerFilename = ".paperclip-hydrated"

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
	homeDir                 string
	httpClient              *http.Client
	singlePutBlobLimitBytes int64
	blockBlobChunkBytes     int64
	blobReadIdleTimeout     time.Duration

	mu           sync.Mutex
	hydrateMu    sync.Mutex
	activeJob    *SnapshotJobStatus
	pendingReq   *SnapshotRequest
	pendingJob   *SnapshotJobStatus
	lastJob      *SnapshotJobStatus
	inFlightDone chan struct{}
	jobSeq       int64
	archiveSeq   int64
}

func NewSnapshotter(homeDir string) *Snapshotter {
	return &Snapshotter{
		homeDir: homeDir,
		httpClient: &http.Client{
			// Do not set a fixed client-wide Timeout that aborts multi-GiB streaming
			// transfers; bound response headers via Transport, per-chunk contexts, and idle readers.
			Timeout: 0,
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				ResponseHeaderTimeout: responseHeaderReceiveTimeout,
				IdleConnTimeout:       90 * time.Second,
			},
		},
		singlePutBlobLimitBytes: defaultSinglePutBlobLimit,
		blockBlobChunkBytes:     defaultBlockBlobChunkSize,
		blobReadIdleTimeout:     defaultBlobReadIdleTimeout,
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

	tarBin, hasTar := resolveTrustedTarBinary()
	if !hasTar {
		return nil, errors.New("trusted system tar binary not found")
	}
	zstdBin, useZstd := resolveTrustedZstdBinary()

	codec := "gzip"
	ext := "tar.gz"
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
		tarCmd := exec.CommandContext(ctx, tarBin, tarArgs...)
		tarCmd.Env = []string{trustedSystemPathEnv}
		zstdCmd := exec.CommandContext(ctx, zstdBin, "-q", "-3", "-o", archivePath)
		zstdCmd.Env = []string{trustedSystemPathEnv}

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
		cmd := exec.CommandContext(ctx, tarBin, tarArgs...)
		cmd.Env = []string{trustedSystemPathEnv}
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

	// Check existing manifest to deduplicate unchanged $HOME snapshots and identify
	// any superseded archive blob for post-commit cleanup.
	prevManifest, _, _ := s.fetchManifest(ctx, req.BlobContainerURL, sessionID, req.BlobSASToken, req.BearerToken)
	if prevManifest != nil &&
		strings.EqualFold(prevManifest.SHA256, sumHex) &&
		validateSnapshotArchiveKey(sessionID, prevManifest.ArchiveKey) == nil {
		return prevManifest, nil
	}

	// Upload each archive under a unique immutable key so an interrupted or failed
	// manifest PUT never corrupts the previous restorable backup.
	shortHash := sumHex
	if len(shortHash) > 12 {
		shortHash = shortHash[:12]
	}
	seq := atomic.AddInt64(&s.archiveSeq, 1)
	archiveKey := fmt.Sprintf("%s/home-%d-%d-%s.%s", sessionID, time.Now().UTC().UnixMilli(), seq, shortHash, ext)
	manifestKey := sessionID + "/manifest.json"

	archiveURL, err := buildBlobObjectURL(req.BlobContainerURL, archiveKey, req.BlobSASToken)
	if err != nil {
		return nil, fmt.Errorf("build archive blob URL: %w", err)
	}
	manifestURL, err := buildBlobObjectURL(req.BlobContainerURL, manifestKey, req.BlobSASToken)
	if err != nil {
		return nil, fmt.Errorf("build manifest blob URL: %w", err)
	}

	// Upload immutable archive first (single Put Blob <=64 MiB, or streamed 32 MiB
	// Azure Block Blob blocks + Put Block List for multi-GiB homes), then commit manifest.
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
	metaCtx, metaCancel := context.WithTimeout(ctx, blobMetadataTimeout)
	defer metaCancel()
	if err := s.putBlockBlobBytes(metaCtx, manifestURL, manifestBytes, "application/json", req.BearerToken); err != nil {
		return nil, fmt.Errorf("upload snapshot manifest: %w", err)
	}

	// Best-effort delete the superseded previous archive blob so old backups never accumulate.
	if prevManifest != nil &&
		prevManifest.ArchiveKey != "" &&
		prevManifest.ArchiveKey != archiveKey &&
		validateSnapshotArchiveKey(sessionID, prevManifest.ArchiveKey) == nil {
		if delErr := s.deleteBlob(ctx, req.BlobContainerURL, prevManifest.ArchiveKey, req.BlobSASToken, req.BearerToken); delErr != nil {
			log.Printf("[paperclip-foundry-runner] warning: failed to delete superseded snapshot blob %q: %v", prevManifest.ArchiveKey, delErr)
		}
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

// ensureSafeRestoreAncestors walks every directory component from cleanHome down
// to parentDir using os.Lstat, creating missing directories and immediately
// aborting if any existing ancestor is a symlink or non-directory.
func ensureSafeRestoreAncestors(cleanHome, parentDir string) error {
	relParent, err := filepath.Rel(cleanHome, parentDir)
	if err != nil || relParent == ".." || strings.HasPrefix(relParent, ".."+string(os.PathSeparator)) || filepath.IsAbs(relParent) {
		return fmt.Errorf("restore ancestor %q escapes $HOME %q", parentDir, cleanHome)
	}
	if relParent == "." || relParent == "" {
		return nil
	}
	cur := cleanHome
	for _, seg := range strings.Split(relParent, string(os.PathSeparator)) {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		st, lerr := os.Lstat(cur)
		if os.IsNotExist(lerr) {
			if mkErr := os.Mkdir(cur, 0o755); mkErr != nil {
				return mkErr
			}
			chownConfinedEntryForWorkloadUser(cleanHome, cur)
			continue
		}
		if lerr != nil {
			return lerr
		}
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return fmt.Errorf("refusing to extract through symlinked or non-directory ancestor %q", cur)
		}
	}
	return nil
}

// extractHomeTar safely extracts a $HOME snapshot stream directly using Go's
// archive/tar reader. It allows legitimate symlinks inside $HOME (such as Python
// .venv/bin/python3 -> /usr/bin/python3) while verifying every ancestor via
// os.Lstat and opening files with O_CREATE|O_EXCL so extraction can never write
// through a symlinked directory or leaf symlink outside homeDir.
func extractHomeTar(r io.Reader, homeDir string) error {
	cleanHome := filepath.Clean(homeDir)
	if !filepath.IsAbs(cleanHome) {
		return fmt.Errorf("homeDir must be absolute: %s", homeDir)
	}
	if err := os.MkdirAll(cleanHome, 0o755); err != nil {
		return err
	}

	tr := tar.NewReader(r)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read snapshot tar header: %w", err)
		}
		if strings.ContainsRune(hdr.Name, 0) || strings.ContainsRune(hdr.Linkname, 0) {
			return errors.New("snapshot tar entry contains NUL byte")
		}

		cleanRel := filepath.Clean(hdr.Name)
		if cleanRel == "." || cleanRel == "" {
			continue
		}
		if filepath.IsAbs(hdr.Name) || filepath.IsAbs(cleanRel) || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(os.PathSeparator)) {
			return fmt.Errorf("snapshot tar entry escapes $HOME: %q", hdr.Name)
		}
		target := filepath.Join(cleanHome, cleanRel)
		relCheck, relErr := filepath.Rel(cleanHome, target)
		if relErr != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(os.PathSeparator)) || filepath.IsAbs(relCheck) {
			return fmt.Errorf("snapshot tar entry escapes $HOME: %q", hdr.Name)
		}

		if err := ensureSafeRestoreAncestors(cleanHome, filepath.Dir(target)); err != nil {
			return err
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			dirMode := os.FileMode(hdr.Mode&0o777) | 0o700
			st, lerr := os.Lstat(target)
			if os.IsNotExist(lerr) {
				if err := os.Mkdir(target, dirMode); err != nil {
					return err
				}
				chownConfinedEntryForWorkloadUser(cleanHome, target)
			} else if lerr != nil {
				return lerr
			} else if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
				return fmt.Errorf("refusing to overwrite symlink or non-directory %q with directory", target)
			} else {
				_ = os.Chmod(target, dirMode)
			}

		case tar.TypeReg, tar.TypeRegA:
			if hdr.Size < 0 {
				return fmt.Errorf("negative tar entry size for %q", hdr.Name)
			}
			if err := removeExistingTarget(target); err != nil {
				return err
			}
			fileMode := os.FileMode(hdr.Mode & 0o777)
			if fileMode == 0 {
				fileMode = 0o644
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, fileMode)
			if err != nil {
				return err
			}
			n, copyErr := io.Copy(out, io.LimitReader(tr, hdr.Size))
			_ = out.Chmod(fileMode)
			closeErr := out.Close()
			if copyErr != nil {
				_ = os.Remove(target)
				return copyErr
			}
			if closeErr != nil {
				_ = os.Remove(target)
				return closeErr
			}
			if n != hdr.Size {
				_ = os.Remove(target)
				return fmt.Errorf("truncated tar entry %q (%d != %d)", hdr.Name, n, hdr.Size)
			}
			if !hdr.ModTime.IsZero() {
				_ = os.Chtimes(target, hdr.ModTime, hdr.ModTime)
			}
			chownConfinedEntryForWorkloadUser(cleanHome, target)

		case tar.TypeSymlink:
			if hdr.Linkname == "" {
				return fmt.Errorf("empty symlink target for %q", hdr.Name)
			}
			if err := removeExistingTarget(target); err != nil {
				return err
			}
			if err := os.Symlink(hdr.Linkname, target); err != nil {
				return err
			}
			chownConfinedEntryForWorkloadUser(cleanHome, target)

		case tar.TypeLink:
			linkRel := filepath.Clean(hdr.Linkname)
			if filepath.IsAbs(hdr.Linkname) || filepath.IsAbs(linkRel) || linkRel == ".." || strings.HasPrefix(linkRel, ".."+string(os.PathSeparator)) {
				return fmt.Errorf("snapshot tar hardlink %q escapes $HOME (%q)", hdr.Name, hdr.Linkname)
			}
			linkSrc := filepath.Join(cleanHome, linkRel)
			if err := ensureSafeRestoreAncestors(cleanHome, filepath.Dir(linkSrc)); err != nil {
				return err
			}
			srcStat, srcErr := os.Lstat(linkSrc)
			if srcErr != nil {
				return fmt.Errorf("hardlink source %q missing: %w", hdr.Linkname, srcErr)
			}
			if !srcStat.Mode().IsRegular() {
				return fmt.Errorf("hardlink source %q is not a regular file", hdr.Linkname)
			}
			if err := removeExistingTarget(target); err != nil {
				return err
			}
			if err := os.Link(linkSrc, target); err != nil {
				return err
			}

		case tar.TypeChar, tar.TypeBlock, tar.TypeFifo:
			return fmt.Errorf("snapshot tar contains forbidden device/FIFO entry %q", hdr.Name)

		default:
			// Ignore PAX/GNU metadata records already consumed by tar.Reader.
		}
	}
}

func removeExistingTarget(target string) error {
	st, lerr := os.Lstat(target)
	if os.IsNotExist(lerr) {
		return nil
	}
	if lerr != nil {
		return lerr
	}
	if st.IsDir() {
		return os.RemoveAll(target)
	}
	return os.Remove(target)
}

func extractHomeArchiveFile(ctx context.Context, archivePath, codec, homeDir string) error {
	if codec == "zstd" || strings.HasSuffix(archivePath, ".zst") {
		zstdBin, ok := resolveTrustedZstdBinary()
		if !ok {
			return errors.New("trusted system zstd binary not found for snapshot restore")
		}
		zstdCmd := exec.CommandContext(ctx, zstdBin, "-dc", archivePath)
		zstdCmd.Env = []string{trustedSystemPathEnv}
		stdout, err := zstdCmd.StdoutPipe()
		if err != nil {
			return err
		}
		var stderr bytes.Buffer
		zstdCmd.Stderr = &stderr
		if err := zstdCmd.Start(); err != nil {
			return fmt.Errorf("start zstd decompress: %w", err)
		}
		extractErr := extractHomeTar(stdout, homeDir)
		if extractErr != nil {
			_ = zstdCmd.Process.Kill()
			_ = zstdCmd.Wait()
			return extractErr
		}
		_, _ = io.Copy(io.Discard, stdout)
		if err := zstdCmd.Wait(); err != nil {
			return fmt.Errorf("zstd decompress restored $HOME failed: %w: %s", err, strings.TrimSpace(stderr.String()))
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
	return extractHomeTar(gzr, homeDir)
}

// EnsureHydrated checks $HOME/.paperclip-hydrated.
// On warm turns or <30d Foundry volume resumes, this is a single stat() (~0.01ms)
// and performs ZERO network or Blob work.
// Only if the marker is missing AND restoreReq has a BlobContainerURL does it
// attempt to download, verify, and extract the saved >30d snapshot.
func (s *Snapshotter) EnsureHydrated(ctx context.Context, restoreReq *RestoreRequest) (HydrationResult, error) {
	markerPath := filepath.Join(s.homeDir, hydratedMarkerFilename)
	if st, err := os.Lstat(markerPath); err == nil && st.Mode().IsRegular() {
		return HydrationResult{Hydrated: true, Source: "already_hydrated", DurationMs: 0}, nil
	}

	s.hydrateMu.Lock()
	defer s.hydrateMu.Unlock()

	if st, err := os.Lstat(markerPath); err == nil && st.Mode().IsRegular() {
		return HydrationResult{Hydrated: true, Source: "already_hydrated", DurationMs: 0}, nil
	}

	started := time.Now()
	if restoreReq == nil || strings.TrimSpace(restoreReq.BlobContainerURL) == "" || sanitizeSessionSegment(restoreReq.SessionID) == "" {
		_ = writeHydratedMarker(s.homeDir, markerPath, "fresh")
		return HydrationResult{
			Hydrated:   true,
			Source:     "skipped_no_blob",
			DurationMs: time.Since(started).Milliseconds(),
		}, nil
	}

	sessionID := sanitizeSessionSegment(restoreReq.SessionID)
	manifest, status, err := s.fetchManifest(ctx, restoreReq.BlobContainerURL, sessionID, restoreReq.BlobSASToken, restoreReq.BearerToken)
	if err != nil {
		return HydrationResult{}, fmt.Errorf("fetch snapshot manifest: %w", err)
	}
	if status == http.StatusNotFound || manifest == nil {
		_ = writeHydratedMarker(s.homeDir, markerPath, "fresh")
		return HydrationResult{
			Hydrated:   true,
			Source:     "fresh",
			DurationMs: time.Since(started).Milliseconds(),
		}, nil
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
	archiveStatus, err := s.downloadBlobToFile(ctx, archiveURL, archivePath, restoreReq.BearerToken)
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

	if err := extractHomeArchiveFile(ctx, archivePath, manifest.Codec, s.homeDir); err != nil {
		return HydrationResult{}, err
	}

	_ = EnsurePersistentHomeDirs(s.homeDir)
	_ = writeHydratedMarker(s.homeDir, markerPath, "restored:"+manifest.SHA256)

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
	st, err := os.Lstat(filepath.Join(s.homeDir, hydratedMarkerFilename))
	return err == nil && st.Mode().IsRegular()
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

func writeHydratedMarker(homeDir, markerPath, value string) error {
	payload := fmt.Sprintf("%s\n%s\n", value, time.Now().UTC().Format(time.RFC3339Nano))
	return writeManagedHomeFileNoFollow(homeDir, markerPath, []byte(payload), 0o644)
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
