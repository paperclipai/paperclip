package launcher

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

const (
	publishedDigestMarker = ".paperclip-published"
	maxSyncExtractBytes   = 256 * 1024 * 1024
	// MaxSyncArchiveBytes caps raw single-file and compressed-tar sync payloads
	// at 32 MiB so base64 + JSON envelope always stays below maxInvocationBytes (64 MiB).
	MaxSyncArchiveBytes = 32 * 1024 * 1024
)

type SyncInRequest struct {
	TargetPath         string              `json:"targetPath"`
	Kind               string              `json:"kind"` // "file" or "directory"
	ContentBase64      string              `json:"contentBase64,omitempty"`
	Mode               int                 `json:"mode,omitempty"`
	SkillDigest        string              `json:"skillDigest,omitempty"` // If matches <targetPath>/.paperclip-published, skip file transfer in 0ms!
	DigestProbe        bool                `json:"digestProbe,omitempty"`
	AllowedRoot        string              `json:"allowedRoot,omitempty"`
	PostUploadCommands []PostUploadCommand `json:"postUploadCommands,omitempty"`
}

type PostUploadCommand struct {
	Command   string `json:"command"`
	Cwd       string `json:"cwd,omitempty"`
	TimeoutMs int    `json:"timeoutMs,omitempty"`
}

type SyncInResult struct {
	TargetPath       string `json:"targetPath"`
	Skipped          bool   `json:"skipped"`
	CacheMiss        bool   `json:"cacheMiss,omitempty"`
	Reason           string `json:"reason,omitempty"`
	FilesTransferred int    `json:"filesTransferred"`
	BytesTransferred int64  `json:"bytesTransferred"`
}

type SyncOutRequest struct {
	SourcePath     string   `json:"sourcePath"`
	Kind           string   `json:"kind"` // "file" or "directory"
	Exclude        []string `json:"exclude,omitempty"`
	FollowSymlinks bool     `json:"followSymlinks,omitempty"`
	AllowedRoot    string   `json:"allowedRoot,omitempty"`
}

type SyncOutResult struct {
	SourcePath       string `json:"sourcePath"`
	Kind             string `json:"kind"`
	ContentBase64    string `json:"contentBase64"`
	FilesTransferred int    `json:"filesTransferred"`
	BytesTransferred int64  `json:"bytesTransferred"`
}

func evalSymlinksWithMissingTail(targetPath string, depth int) (string, error) {
	if depth > 40 {
		return "", fmt.Errorf("too many levels of symbolic links while resolving %q", targetPath)
	}
	existing := filepath.Clean(targetPath)
	var trailing []string
	var existingStat os.FileInfo
	for {
		st, err := os.Lstat(existing)
		if err == nil {
			existingStat = st
			break
		}
		parent := filepath.Dir(existing)
		if parent == existing {
			break
		}
		trailing = append([]string{filepath.Base(existing)}, trailing...)
		existing = parent
	}

	realExisting, err := filepath.EvalSymlinks(existing)
	if err != nil {
		if existingStat != nil && existingStat.Mode()&os.ModeSymlink != 0 {
			linkTarget, rlErr := os.Readlink(existing)
			if rlErr != nil {
				return "", rlErr
			}
			if !filepath.IsAbs(linkTarget) {
				linkTarget = filepath.Join(filepath.Dir(existing), linkTarget)
			}
			resolvedLink, recErr := evalSymlinksWithMissingTail(linkTarget, depth+1)
			if recErr != nil {
				return "", recErr
			}
			for _, seg := range trailing {
				resolvedLink = filepath.Join(resolvedLink, seg)
			}
			return resolvedLink, nil
		}
		return "", err
	}

	finalResolved := realExisting
	for _, seg := range trailing {
		finalResolved = filepath.Join(finalResolved, seg)
	}
	return finalResolved, nil
}

// ConfinePath ensures candidate stays lexically and (including dangling symlinks)
// symlink-resolved strictly inside allowedRoot.
func ConfinePath(allowedRoot, candidate string) (string, error) {
	rootClean := filepath.Clean(allowedRoot)
	if !filepath.IsAbs(rootClean) {
		return "", fmt.Errorf("allowed root must be absolute: %s", allowedRoot)
	}
	if strings.ContainsRune(candidate, 0) {
		return "", errors.New("path contains NUL byte")
	}
	clean := filepath.Clean(candidate)
	if !filepath.IsAbs(clean) {
		return "", fmt.Errorf("target path must be absolute: %s", candidate)
	}
	rel, err := filepath.Rel(rootClean, clean)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("path %q escapes allowed root %q", candidate, rootClean)
	}

	realRoot, err := evalSymlinksWithMissingTail(rootClean, 0)
	if err != nil {
		realRoot = rootClean
	}
	finalResolved, err := evalSymlinksWithMissingTail(clean, 0)
	if err != nil {
		return "", err
	}
	realRel, relErr := filepath.Rel(realRoot, finalResolved)
	if relErr != nil || realRel == ".." || strings.HasPrefix(realRel, ".."+string(os.PathSeparator)) || filepath.IsAbs(realRel) {
		return "", fmt.Errorf("symlink path %q escapes allowed root %q", candidate, rootClean)
	}
	return clean, nil
}

// confineLeafEntryInRoot verifies that candidate is lexically a strict child
// inside allowedRoot and that its parent directory (and all existing ancestors)
// resolve strictly inside allowedRoot via ConfinePath, without following an
// existing leaf symlink at candidate itself.
func confineLeafEntryInRoot(allowedRoot, candidate string) (string, error) {
	rootClean := filepath.Clean(allowedRoot)
	if !filepath.IsAbs(rootClean) {
		return "", fmt.Errorf("allowed root must be absolute: %s", allowedRoot)
	}
	if strings.ContainsRune(candidate, 0) {
		return "", errors.New("path contains NUL byte")
	}
	clean := filepath.Clean(candidate)
	if !filepath.IsAbs(clean) {
		return "", fmt.Errorf("target path must be absolute: %s", candidate)
	}
	rel, err := filepath.Rel(rootClean, clean)
	if err != nil || rel == "." || rel == "" || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("leaf path %q escapes allowed root %q", candidate, rootClean)
	}
	if _, err := ConfinePath(rootClean, filepath.Dir(clean)); err != nil {
		return "", err
	}
	return clean, nil
}

// atomicWriteSyncFileNoFollow writes a synced regular file inside rootDir after
// verifying every ancestor directory is a confined non-symlink directory via
// mkdirAllOwnedInHome. Unlike startup managed-config writes, if the leaf entry
// itself is an existing symlink, POSIX os.Rename atomically replaces the
// symlink directory entry with the new regular file without ever following it.
func atomicWriteSyncFileNoFollow(rootDir, filePath string, data []byte, perm os.FileMode) error {
	cleanRoot := filepath.Clean(rootDir)
	cleanFile, err := confineLeafEntryInRoot(cleanRoot, filePath)
	if err != nil {
		return err
	}
	parentDir := filepath.Dir(cleanFile)
	if err := mkdirAllOwnedInHome(cleanRoot, parentDir, 0o755); err != nil {
		return err
	}

	if st, statErr := os.Lstat(cleanFile); statErr == nil {
		if st.IsDir() {
			return fmt.Errorf("refusing to overwrite directory %q with file", cleanFile)
		}
	} else if !os.IsNotExist(statErr) {
		return statErr
	}

	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return err
	}
	tmpPath := filepath.Join(parentDir, ".paperclip-sync-"+hex.EncodeToString(rnd[:]))
	f, err := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, perm)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := f.Chmod(perm); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	chownConfinedEntryForWorkloadUser(cleanRoot, tmpPath)

	if st, statErr := os.Lstat(cleanFile); statErr == nil && st.IsDir() {
		return fmt.Errorf("refusing to overwrite directory %q with file", cleanFile)
	}
	if err := os.Rename(tmpPath, cleanFile); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func runSyncPostUploadCommands(
	ctx context.Context,
	executor *Executor,
	allowedRoot string,
	targetPath string,
	kind string,
	commands []PostUploadCommand,
) error {
	for _, postCmd := range commands {
		cwd := postCmd.Cwd
		if strings.TrimSpace(cwd) == "" {
			if kind == "directory" {
				cwd = targetPath
			} else {
				cwd = filepath.Dir(targetPath)
			}
		}
		if _, err := ConfinePath(allowedRoot, cwd); err != nil {
			return fmt.Errorf("postUploadCommand cwd escapes allowed root: %w", err)
		}
		execRes, err := executor.Run(ctx, ExecRequest{
			Command:   "/bin/sh",
			Args:      []string{"-c", postCmd.Command},
			Cwd:       cwd,
			TimeoutMs: postCmd.TimeoutMs,
		})
		if err != nil {
			return fmt.Errorf("postUploadCommand failed: %w", err)
		}
		if execRes.TimedOut || (execRes.ExitCode != nil && *execRes.ExitCode != 0) {
			return fmt.Errorf("postUploadCommand exited non-zero (%v): %s", execRes.ExitCode, strings.TrimSpace(execRes.Stderr))
		}
	}
	return nil
}

// HandleSyncIn writes a single file atomically or extracts a validated gzipped
// tarball into TargetPath, skipping unchanged skill bundles in <1ms via
// .paperclip-published SHA-256 comparison without ever skipping PostUploadCommands.
func HandleSyncIn(ctx context.Context, homeDir string, executor *Executor, req SyncInRequest) (SyncInResult, error) {
	allowedRoot := req.AllowedRoot
	if strings.TrimSpace(allowedRoot) == "" {
		allowedRoot = homeDir
	}
	// AllowedRoot itself must stay inside $HOME.
	if _, err := ConfinePath(homeDir, allowedRoot); err != nil {
		return SyncInResult{}, fmt.Errorf("invalid allowedRoot: %w", err)
	}
	var targetPath string
	var err error
	if req.Kind == "file" {
		targetPath, err = confineLeafEntryInRoot(allowedRoot, req.TargetPath)
	} else {
		targetPath, err = ConfinePath(allowedRoot, req.TargetPath)
	}
	if err != nil {
		return SyncInResult{}, err
	}

	skillDigest := strings.TrimSpace(req.SkillDigest)
	hasContent := strings.TrimSpace(req.ContentBase64) != ""
	digestMatched := false

	// Fast-path O(1) .paperclip-published SHA-256 digest check for directory skills.
	if req.Kind == "directory" && skillDigest != "" {
		markerPath := filepath.Join(targetPath, publishedDigestMarker)
		if existingBytes, readErr := os.ReadFile(markerPath); readErr == nil {
			if strings.TrimSpace(string(existingBytes)) == skillDigest {
				digestMatched = true
			}
		}

		if digestMatched {
			// Never skip PostUploadCommands even when the directory digest matches.
			if len(req.PostUploadCommands) > 0 {
				if err := runSyncPostUploadCommands(ctx, executor, allowedRoot, targetPath, req.Kind, req.PostUploadCommands); err != nil {
					return SyncInResult{}, err
				}
			}
			return SyncInResult{
				TargetPath:       targetPath,
				Skipped:          true,
				Reason:           "digest_match",
				FilesTransferred: 0,
				BytesTransferred: 0,
			}, nil
		}

		// Digest probe with empty contentBase64 when remote marker is absent or changed:
		// return an explicit HTTP 200 cache-miss response so the host proceeds with full upload.
		if !hasContent || req.DigestProbe {
			return SyncInResult{
				TargetPath:       targetPath,
				Skipped:          false,
				CacheMiss:        true,
				Reason:           "digest_miss",
				FilesTransferred: 0,
				BytesTransferred: 0,
			}, nil
		}
	}

	raw, err := base64.StdEncoding.DecodeString(req.ContentBase64)
	if err != nil {
		return SyncInResult{}, fmt.Errorf("invalid base64 payload: %w", err)
	}
	if len(raw) > MaxSyncArchiveBytes {
		return SyncInResult{}, fmt.Errorf("sync_in payload (%d bytes) exceeds maximum limit (%d bytes)", len(raw), MaxSyncArchiveBytes)
	}

	var filesTransferred int
	var bytesTransferred int64

	switch req.Kind {
	case "file":
		if err := mkdirAllOwnedInHome(allowedRoot, filepath.Dir(targetPath), 0o755); err != nil {
			return SyncInResult{}, err
		}
		mode := os.FileMode(0o644)
		if req.Mode > 0 {
			mode = os.FileMode(req.Mode & 0o7777)
		}
		if err := atomicWriteSyncFileNoFollow(allowedRoot, targetPath, raw, mode); err != nil {
			return SyncInResult{}, err
		}
		chownConfinedEntryForWorkloadUser(allowedRoot, targetPath)
		filesTransferred = 1
		bytesTransferred = int64(len(raw))

	case "directory":
		if !hasContent {
			return SyncInResult{}, errors.New("contentBase64 is required for directory sync_in")
		}
		if err := mkdirAllOwnedInHome(allowedRoot, targetPath, 0o755); err != nil {
			return SyncInResult{}, err
		}
		chownConfinedEntryForWorkloadUser(allowedRoot, targetPath)
		// Remove any stale digest marker before extracting so a failed post-upload
		// command forces a retry on the next sync.
		if skillDigest != "" {
			_ = os.Remove(filepath.Join(targetPath, publishedDigestMarker))
		}
		count, written, err := extractGzipTarConfined(raw, targetPath)
		if err != nil {
			return SyncInResult{}, err
		}
		// Ensure an archive that embedded .paperclip-published never leaves the marker
		// on disk before PostUploadCommands complete.
		if skillDigest != "" || len(req.PostUploadCommands) > 0 {
			_ = os.Remove(filepath.Join(targetPath, publishedDigestMarker))
		}
		filesTransferred = count
		bytesTransferred = written

	default:
		return SyncInResult{}, fmt.Errorf("unsupported sync_in kind %q", req.Kind)
	}

	// Execute postUploadCommands verbatim, in order, fail-fast BEFORE writing the
	// .paperclip-published digest marker.
	if err := runSyncPostUploadCommands(ctx, executor, allowedRoot, targetPath, req.Kind, req.PostUploadCommands); err != nil {
		return SyncInResult{}, err
	}

	if req.Kind == "directory" && skillDigest != "" {
		markerFile := filepath.Join(targetPath, publishedDigestMarker)
		if err := atomicWriteSyncFileNoFollow(allowedRoot, markerFile, []byte(skillDigest+"\n"), 0o644); err != nil {
			return SyncInResult{}, err
		}
		chownConfinedEntryForWorkloadUser(allowedRoot, markerFile)
	}

	return SyncInResult{
		TargetPath:       targetPath,
		Skipped:          false,
		FilesTransferred: filesTransferred,
		BytesTransferred: bytesTransferred,
	}, nil
}

// HandleSyncOut reads a confined file or packs a confined directory into a
// bounded gzipped tarball encoded as base64.
func HandleSyncOut(homeDir string, req SyncOutRequest) (SyncOutResult, error) {
	allowedRoot := req.AllowedRoot
	if strings.TrimSpace(allowedRoot) == "" {
		allowedRoot = homeDir
	}
	if _, err := ConfinePath(homeDir, allowedRoot); err != nil {
		return SyncOutResult{}, fmt.Errorf("invalid allowedRoot: %w", err)
	}
	sourcePath, err := ConfinePath(allowedRoot, req.SourcePath)
	if err != nil {
		return SyncOutResult{}, err
	}

	realAllowedRoot := allowedRoot
	if r, err := filepath.EvalSymlinks(allowedRoot); err == nil {
		realAllowedRoot = r
	}

	switch req.Kind {
	case "file":
		resolvedSource, err := filepath.EvalSymlinks(sourcePath)
		if err != nil {
			return SyncOutResult{}, err
		}
		if _, err := ConfinePath(realAllowedRoot, resolvedSource); err != nil {
			return SyncOutResult{}, err
		}
		info, err := os.Stat(resolvedSource)
		if err != nil {
			return SyncOutResult{}, err
		}
		if !info.Mode().IsRegular() {
			return SyncOutResult{}, fmt.Errorf("sync_out source %q is not a regular file", sourcePath)
		}
		if info.Size() > MaxSyncArchiveBytes {
			return SyncOutResult{}, fmt.Errorf("sync_out file %q (%d bytes) exceeds maximum limit (%d bytes)", sourcePath, info.Size(), MaxSyncArchiveBytes)
		}
		f, err := os.Open(resolvedSource)
		if err != nil {
			return SyncOutResult{}, err
		}
		defer f.Close()
		data, err := io.ReadAll(io.LimitReader(f, MaxSyncArchiveBytes+1))
		if err != nil {
			return SyncOutResult{}, err
		}
		if len(data) > MaxSyncArchiveBytes {
			return SyncOutResult{}, fmt.Errorf("sync_out file %q exceeds maximum limit (%d bytes)", sourcePath, MaxSyncArchiveBytes)
		}
		return SyncOutResult{
			SourcePath:       sourcePath,
			Kind:             "file",
			ContentBase64:    base64.StdEncoding.EncodeToString(data),
			FilesTransferred: 1,
			BytesTransferred: int64(len(data)),
		}, nil

	case "directory":
		archiveBytes, filesCount, totalBytes, err := createGzipTarConfined(sourcePath, allowedRoot, req.Exclude, req.FollowSymlinks, MaxSyncArchiveBytes)
		if err != nil {
			return SyncOutResult{}, err
		}
		return SyncOutResult{
			SourcePath:       sourcePath,
			Kind:             "directory",
			ContentBase64:    base64.StdEncoding.EncodeToString(archiveBytes),
			FilesTransferred: filesCount,
			BytesTransferred: totalBytes,
		}, nil

	default:
		return SyncOutResult{}, fmt.Errorf("unsupported sync_out kind %q", req.Kind)
	}
}

func extractGzipTarConfined(archive []byte, destDir string) (int, int64, error) {
	gzr, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return 0, 0, fmt.Errorf("open gzip tar: %w", err)
	}
	defer gzr.Close()

	tr := tar.NewReader(gzr)
	var files int
	var totalBytes int64

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return 0, 0, fmt.Errorf("read tar header: %w", err)
		}
		name := filepath.Clean(hdr.Name)
		if name == "." || name == "" {
			continue
		}
		if filepath.IsAbs(name) || name == ".." || strings.HasPrefix(name, ".."+string(os.PathSeparator)) {
			return 0, 0, fmt.Errorf("tar entry escapes destination: %q", hdr.Name)
		}
		candidatePath := filepath.Join(destDir, name)
		switch hdr.Typeflag {
		case tar.TypeDir:
			destPath, err := ConfinePath(destDir, candidatePath)
			if err != nil {
				return 0, 0, fmt.Errorf("tar entry confinement violation: %w", err)
			}
			if err := mkdirAllOwnedInHome(destDir, destPath, os.FileMode(hdr.Mode&0o777)|0o700); err != nil {
				return 0, 0, err
			}
			chownConfinedEntryForWorkloadUser(destDir, destPath)
		case tar.TypeReg, tar.TypeRegA:
			destPath, err := confineLeafEntryInRoot(destDir, candidatePath)
			if err != nil {
				return 0, 0, fmt.Errorf("tar entry confinement violation: %w", err)
			}
			if err := mkdirAllOwnedInHome(destDir, filepath.Dir(destPath), 0o755); err != nil {
				return 0, 0, err
			}
			if hdr.Size < 0 || totalBytes+hdr.Size > maxSyncExtractBytes {
				return 0, 0, errors.New("tar archive exceeds max extract size limit")
			}
			mode := os.FileMode(hdr.Mode & 0o7777)
			if mode == 0 {
				mode = 0o644
			}
			buf := make([]byte, hdr.Size)
			if _, err := io.ReadFull(tr, buf); err != nil {
				return 0, 0, err
			}
			if err := atomicWriteSyncFileNoFollow(destDir, destPath, buf, mode); err != nil {
				return 0, 0, err
			}
			chownConfinedEntryForWorkloadUser(destDir, destPath)
			files++
			totalBytes += int64(len(buf))
		case tar.TypeSymlink:
			destPath, err := confineLeafEntryInRoot(destDir, candidatePath)
			if err != nil {
				return 0, 0, fmt.Errorf("tar entry confinement violation: %w", err)
			}
			linkTarget := hdr.Linkname
			if filepath.IsAbs(linkTarget) {
				return 0, 0, fmt.Errorf("tar symlink %q uses forbidden absolute target %q", hdr.Name, linkTarget)
			}
			resolvedTarget := filepath.Clean(filepath.Join(filepath.Dir(destPath), linkTarget))
			if _, err := ConfinePath(destDir, resolvedTarget); err != nil {
				return 0, 0, fmt.Errorf("tar symlink %q escapes destination: %w", hdr.Name, err)
			}
			if err := mkdirAllOwnedInHome(destDir, filepath.Dir(destPath), 0o755); err != nil {
				return 0, 0, err
			}
			if _, lerr := os.Lstat(destPath); lerr == nil {
				if rmErr := os.Remove(destPath); rmErr != nil {
					return 0, 0, fmt.Errorf("refusing to overwrite non-empty directory %q with symlink: %w", destPath, rmErr)
				}
			}
			if err := os.Symlink(linkTarget, destPath); err != nil {
				return 0, 0, err
			}
			chownConfinedEntryForWorkloadUser(destDir, destPath)
			files++
		case tar.TypeLink:
			return 0, 0, fmt.Errorf("tar hardlink %q is not permitted", hdr.Name)
		case tar.TypeChar, tar.TypeBlock, tar.TypeFifo:
			return 0, 0, fmt.Errorf("tar special entry %q (type %c) is not permitted", hdr.Name, hdr.Typeflag)
		default:
			// Ignore PAX extended headers and metadata blocks.
		}
	}
	return files, totalBytes, nil
}

type limitedArchiveBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (l *limitedArchiveBuffer) Write(p []byte) (int, error) {
	if l.limit > 0 && l.buf.Len()+len(p) > l.limit {
		return 0, fmt.Errorf("sync_out compressed archive exceeds maximum limit (%d bytes)", l.limit)
	}
	return l.buf.Write(p)
}

func isSyncExcluded(relPosix string, baseName string, excludes []string) bool {
	for _, ex := range excludes {
		if matched, _ := filepath.Match(ex, baseName); matched || relPosix == ex || strings.HasPrefix(relPosix, ex+"/") {
			return true
		}
	}
	return false
}

func createGzipTarConfined(sourceDir, allowedRoot string, excludes []string, followSymlinks bool, maxCompressedBytes int) ([]byte, int, int64, error) {
	realAllowedRoot := allowedRoot
	if r, err := filepath.EvalSymlinks(allowedRoot); err == nil {
		realAllowedRoot = r
	}
	resolvedSourceDir, err := filepath.EvalSymlinks(sourceDir)
	if err != nil {
		return nil, 0, 0, err
	}
	if _, err := ConfinePath(realAllowedRoot, resolvedSourceDir); err != nil {
		return nil, 0, 0, err
	}
	rootInfo, err := os.Stat(resolvedSourceDir)
	if err != nil {
		return nil, 0, 0, err
	}
	if !rootInfo.IsDir() {
		return nil, 0, 0, fmt.Errorf("sync_out directory source %q is not a directory", sourceDir)
	}

	outBuf := &limitedArchiveBuffer{limit: maxCompressedBytes}
	gzw := gzip.NewWriter(outBuf)
	tw := tar.NewWriter(gzw)

	var files int
	var totalBytes int64
	activeDirs := map[string]bool{resolvedSourceDir: true}

	var walkDir func(diskDir string, relPrefix string) error
	walkDir = func(diskDir string, relPrefix string) error {
		entries, err := os.ReadDir(diskDir)
		if err != nil {
			return err
		}
		sort.Slice(entries, func(i, j int) bool {
			return entries[i].Name() < entries[j].Name()
		})

		for _, entry := range entries {
			name := entry.Name()
			relPosix := name
			if relPrefix != "" {
				relPosix = relPrefix + "/" + name
			}
			if isSyncExcluded(relPosix, name, excludes) {
				continue
			}

			current := filepath.Join(diskDir, name)
			linfo, err := os.Lstat(current)
			if err != nil {
				return err
			}
			isSymlink := linfo.Mode()&os.ModeSymlink != 0

			if isSymlink && !followSymlinks {
				linkTarget, err := os.Readlink(current)
				if err != nil {
					return err
				}
				candidate := linkTarget
				if !filepath.IsAbs(candidate) {
					candidate = filepath.Join(filepath.Dir(current), linkTarget)
				}
				if _, err := ConfinePath(realAllowedRoot, candidate); err != nil {
					return fmt.Errorf("symlink %q escapes allowed root: %w", relPosix, err)
				}
				// Ensure relative link target also stays inside exported directory tree.
				if filepath.IsAbs(linkTarget) {
					return fmt.Errorf("symlink %q uses absolute target %q without followSymlinks", relPosix, linkTarget)
				}
				if _, err := ConfinePath(resolvedSourceDir, filepath.Join(diskDir, linkTarget)); err != nil {
					return fmt.Errorf("symlink %q escapes exported directory root: %w", relPosix, err)
				}
				hdr := &tar.Header{
					Name:     relPosix,
					Mode:     int64(linfo.Mode().Perm()),
					Typeflag: tar.TypeSymlink,
					Linkname: linkTarget,
					ModTime:  linfo.ModTime(),
				}
				if err := tw.WriteHeader(hdr); err != nil {
					return err
				}
				files++
				continue
			}

			targetPath := current
			info := linfo
			if isSymlink && followSymlinks {
				resolved, err := filepath.EvalSymlinks(current)
				if err != nil {
					return err
				}
				if _, err := ConfinePath(realAllowedRoot, resolved); err != nil {
					return fmt.Errorf("dereferenced symlink %q escapes allowed root: %w", relPosix, err)
				}
				info, err = os.Stat(resolved)
				if err != nil {
					return err
				}
				targetPath = resolved
			}

			if info.IsDir() {
				realDir, err := filepath.EvalSymlinks(targetPath)
				if err != nil {
					return err
				}
				if _, err := ConfinePath(realAllowedRoot, realDir); err != nil {
					return fmt.Errorf("directory %q escapes allowed root: %w", relPosix, err)
				}
				if activeDirs[realDir] {
					return fmt.Errorf("symlink directory cycle detected at %q", relPosix)
				}
				hdr := &tar.Header{
					Name:     relPosix + "/",
					Mode:     int64(info.Mode().Perm()),
					Typeflag: tar.TypeDir,
					ModTime:  info.ModTime(),
				}
				if err := tw.WriteHeader(hdr); err != nil {
					return err
				}
				activeDirs[realDir] = true
				walkErr := walkDir(realDir, relPosix)
				delete(activeDirs, realDir)
				if walkErr != nil {
					return walkErr
				}
				continue
			}

			if !info.Mode().IsRegular() {
				continue
			}
			if totalBytes+info.Size() > maxSyncExtractBytes {
				return fmt.Errorf("sync_out directory uncompressed content exceeds %d bytes", maxSyncExtractBytes)
			}

			hdr := &tar.Header{
				Name:     relPosix,
				Mode:     int64(info.Mode().Perm()),
				Size:     info.Size(),
				Typeflag: tar.TypeReg,
				ModTime:  info.ModTime(),
			}
			if err := tw.WriteHeader(hdr); err != nil {
				return err
			}
			f, err := os.Open(targetPath)
			if err != nil {
				return err
			}
			n, copyErr := io.Copy(tw, io.LimitReader(f, info.Size()))
			_ = f.Close()
			if copyErr != nil {
				return copyErr
			}
			if n != info.Size() {
				return fmt.Errorf("short read on %q (%d != %d)", relPosix, n, info.Size())
			}
			files++
			totalBytes += n
		}
		return nil
	}

	if err := walkDir(resolvedSourceDir, ""); err != nil {
		return nil, 0, 0, err
	}
	if err := tw.Close(); err != nil {
		return nil, 0, 0, err
	}
	if err := gzw.Close(); err != nil {
		return nil, 0, 0, err
	}
	return outBuf.buf.Bytes(), files, totalBytes, nil
}
