package launcher

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const (
	publishedDigestMarker = ".paperclip-published"
	maxSyncExtractBytes   = 256 * 1024 * 1024
)

type SyncInRequest struct {
	TargetPath         string              `json:"targetPath"`
	Kind               string              `json:"kind"` // "file" or "directory"
	ContentBase64      string              `json:"contentBase64,omitempty"`
	Mode               int                 `json:"mode,omitempty"`
	SkillDigest        string              `json:"skillDigest,omitempty"` // If matches <targetPath>/.paperclip-published, skip in 0ms!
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

// ConfinePath ensures candidate stays lexically and (for existing ancestors)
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

	// Resolve symlinks on the root and deepest existing ancestor of candidate.
	realRoot := rootClean
	if resolved, err := filepath.EvalSymlinks(rootClean); err == nil {
		realRoot = resolved
	}
	existing := clean
	var trailing []string
	for {
		if _, err := os.Lstat(existing); err == nil {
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
	if err == nil {
		finalResolved := realExisting
		for _, seg := range trailing {
			finalResolved = filepath.Join(finalResolved, seg)
		}
		realRel, relErr := filepath.Rel(realRoot, finalResolved)
		if relErr != nil || realRel == ".." || strings.HasPrefix(realRel, ".."+string(os.PathSeparator)) || filepath.IsAbs(realRel) {
			return "", fmt.Errorf("symlink path %q escapes allowed root %q", candidate, rootClean)
		}
	}
	return clean, nil
}

// HandleSyncIn writes a single file atomically or extracts a validated gzipped
// tarball into TargetPath, skipping unchanged skill bundles in <1ms via
// .paperclip-published SHA-256 comparison.
func HandleSyncIn(ctx context.Context, homeDir string, executor *Executor, req SyncInRequest) (SyncInResult, error) {
	allowedRoot := req.AllowedRoot
	if strings.TrimSpace(allowedRoot) == "" {
		allowedRoot = homeDir
	}
	// AllowedRoot itself must stay inside $HOME.
	if _, err := ConfinePath(homeDir, allowedRoot); err != nil {
		return SyncInResult{}, fmt.Errorf("invalid allowedRoot: %w", err)
	}
	targetPath, err := ConfinePath(allowedRoot, req.TargetPath)
	if err != nil {
		return SyncInResult{}, err
	}

	// Fast-path O(1) .paperclip-published SHA-256 digest check for skills.
	if req.Kind == "directory" && strings.TrimSpace(req.SkillDigest) != "" {
		markerPath := filepath.Join(targetPath, publishedDigestMarker)
		if existingBytes, readErr := os.ReadFile(markerPath); readErr == nil {
			if strings.TrimSpace(string(existingBytes)) == strings.TrimSpace(req.SkillDigest) {
				return SyncInResult{
					TargetPath:       targetPath,
					Skipped:          true,
					Reason:           "digest_match",
					FilesTransferred: 0,
					BytesTransferred: 0,
				}, nil
			}
		}
	}

	raw, err := base64.StdEncoding.DecodeString(req.ContentBase64)
	if err != nil {
		return SyncInResult{}, fmt.Errorf("invalid base64 payload: %w", err)
	}

	var filesTransferred int
	var bytesTransferred int64

	switch req.Kind {
	case "file":
		if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
			return SyncInResult{}, err
		}
		mode := os.FileMode(0o644)
		if req.Mode > 0 {
			mode = os.FileMode(req.Mode & 0o7777)
		}
		if err := atomicWriteFile(targetPath, raw, mode); err != nil {
			return SyncInResult{}, err
		}
		filesTransferred = 1
		bytesTransferred = int64(len(raw))

	case "directory":
		if err := os.MkdirAll(targetPath, 0o755); err != nil {
			return SyncInResult{}, err
		}
		count, written, err := extractGzipTarConfined(raw, targetPath)
		if err != nil {
			return SyncInResult{}, err
		}
		filesTransferred = count
		bytesTransferred = written
		if strings.TrimSpace(req.SkillDigest) != "" {
			_ = atomicWriteFile(filepath.Join(targetPath, publishedDigestMarker), []byte(strings.TrimSpace(req.SkillDigest)+"\n"), 0o644)
		}

	default:
		return SyncInResult{}, fmt.Errorf("unsupported sync_in kind %q", req.Kind)
	}

	// Execute postUploadCommands verbatim, in order, fail-fast.
	for _, postCmd := range req.PostUploadCommands {
		cwd := postCmd.Cwd
		if strings.TrimSpace(cwd) == "" {
			if req.Kind == "directory" {
				cwd = targetPath
			} else {
				cwd = filepath.Dir(targetPath)
			}
		}
		if _, err := ConfinePath(allowedRoot, cwd); err != nil {
			return SyncInResult{}, fmt.Errorf("postUploadCommand cwd escapes allowed root: %w", err)
		}
		execRes, err := executor.Run(ctx, ExecRequest{
			Command:   "/bin/sh",
			Args:      []string{"-c", postCmd.Command},
			Cwd:       cwd,
			TimeoutMs: postCmd.TimeoutMs,
		})
		if err != nil {
			return SyncInResult{}, fmt.Errorf("postUploadCommand failed: %w", err)
		}
		if execRes.TimedOut || (execRes.ExitCode != nil && *execRes.ExitCode != 0) {
			return SyncInResult{}, fmt.Errorf("postUploadCommand exited non-zero (%v): %s", execRes.ExitCode, strings.TrimSpace(execRes.Stderr))
		}
	}

	return SyncInResult{
		TargetPath:       targetPath,
		Skipped:          false,
		FilesTransferred: filesTransferred,
		BytesTransferred: bytesTransferred,
	}, nil
}

// HandleSyncOut reads a confined file or packs a confined directory into a
// gzipped tarball encoded as base64.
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

	switch req.Kind {
	case "file":
		info, err := os.Lstat(sourcePath)
		if err != nil {
			return SyncOutResult{}, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			if _, err := ConfinePath(allowedRoot, sourcePath); err != nil {
				return SyncOutResult{}, err
			}
		}
		data, err := os.ReadFile(sourcePath)
		if err != nil {
			return SyncOutResult{}, err
		}
		return SyncOutResult{
			SourcePath:       sourcePath,
			Kind:             "file",
			ContentBase64:    base64.StdEncoding.EncodeToString(data),
			FilesTransferred: 1,
			BytesTransferred: int64(len(data)),
		}, nil

	case "directory":
		archiveBytes, filesCount, totalBytes, err := createGzipTarConfined(sourcePath, allowedRoot, req.Exclude, req.FollowSymlinks)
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

func atomicWriteFile(dest string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(dest)
	tmp, err := os.CreateTemp(dir, ".paperclip-sync-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, dest); err != nil {
		return err
	}
	cleanup = false
	return nil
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
		destPath, err := ConfinePath(destDir, filepath.Join(destDir, name))
		if err != nil {
			return 0, 0, fmt.Errorf("tar entry confinement violation: %w", err)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(destPath, os.FileMode(hdr.Mode&0o777)|0o700); err != nil {
				return 0, 0, err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
				return 0, 0, err
			}
			if totalBytes+hdr.Size > maxSyncExtractBytes {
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
			if err := atomicWriteFile(destPath, buf, mode); err != nil {
				return 0, 0, err
			}
			files++
			totalBytes += int64(len(buf))
		case tar.TypeSymlink:
			linkTarget := hdr.Linkname
			if filepath.IsAbs(linkTarget) {
				return 0, 0, fmt.Errorf("tar symlink %q uses forbidden absolute target %q", hdr.Name, linkTarget)
			}
			resolvedTarget := filepath.Clean(filepath.Join(filepath.Dir(destPath), linkTarget))
			if _, err := ConfinePath(destDir, resolvedTarget); err != nil {
				return 0, 0, fmt.Errorf("tar symlink %q escapes destination: %w", hdr.Name, err)
			}
			if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
				return 0, 0, err
			}
			_ = os.Remove(destPath)
			if err := os.Symlink(linkTarget, destPath); err != nil {
				return 0, 0, err
			}
			files++
		case tar.TypeLink:
			return 0, 0, fmt.Errorf("tar hardlink %q is not permitted", hdr.Name)
		default:
			// Ignore PAX extended headers and metadata blocks.
		}
	}
	return files, totalBytes, nil
}

func createGzipTarConfined(sourceDir, allowedRoot string, excludes []string, followSymlinks bool) ([]byte, int, int64, error) {
	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)

	var files int
	var totalBytes int64

	err := filepath.Walk(sourceDir, func(current string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if current == sourceDir {
			return nil
		}
		rel, err := filepath.Rel(sourceDir, current)
		if err != nil {
			return err
		}
		relPosix := filepath.ToSlash(rel)
		for _, ex := range excludes {
			if matched, _ := filepath.Match(ex, filepath.Base(current)); matched || relPosix == ex || strings.HasPrefix(relPosix, ex+"/") {
				if info.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
		}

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
			// Reject symlinks escaping sourceDir/allowedRoot.
			candidate := linkTarget
			if !filepath.IsAbs(candidate) {
				candidate = filepath.Join(filepath.Dir(current), linkTarget)
			}
			if _, err := ConfinePath(allowedRoot, candidate); err != nil {
				return fmt.Errorf("symlink %q escapes allowed root: %w", relPosix, err)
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
			return nil
		}

		if isSymlink && followSymlinks {
			resolved, err := filepath.EvalSymlinks(current)
			if err != nil {
				return err
			}
			if _, err := ConfinePath(allowedRoot, resolved); err != nil {
				return fmt.Errorf("dereferenced symlink %q escapes allowed root: %w", relPosix, err)
			}
			info, err = os.Stat(resolved)
			if err != nil {
				return err
			}
		}

		if info.IsDir() {
			hdr := &tar.Header{
				Name:     relPosix + "/",
				Mode:     int64(info.Mode().Perm()),
				Typeflag: tar.TypeDir,
				ModTime:  info.ModTime(),
			}
			return tw.WriteHeader(hdr)
		}

		if !info.Mode().IsRegular() {
			return nil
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
		f, err := os.Open(current)
		if err != nil {
			return err
		}
		n, copyErr := io.Copy(tw, f)
		_ = f.Close()
		if copyErr != nil {
			return copyErr
		}
		files++
		totalBytes += n
		return nil
	})
	if err != nil {
		return nil, 0, 0, err
	}
	if err := tw.Close(); err != nil {
		return nil, 0, 0, err
	}
	if err := gzw.Close(); err != nil {
		return nil, 0, 0, err
	}
	return buf.Bytes(), files, totalBytes, nil
}
