package launcher

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"time"
)

const (
	azureStorageServiceVersion   = "2023-11-03"
	blobMetadataTimeout          = 60 * time.Second
	blobBlockRequestTimeout      = 10 * time.Minute
	defaultBlobReadIdleTimeout   = 60 * time.Second
	defaultSinglePutBlobLimit    = 64 * 1024 * 1024
	defaultBlockBlobChunkSize    = 32 * 1024 * 1024
	responseHeaderReceiveTimeout = 60 * time.Second
)

// applyAzureBlobAuthHeaders sets x-ms-version unconditionally on every Azure
// Blob Storage REST request (required by Azure Storage for both SAS-token and
// Entra Bearer-token requests) and attaches Authorization when bearerToken is provided.
func applyAzureBlobAuthHeaders(req *http.Request, bearerToken string) {
	req.Header.Set("x-ms-version", azureStorageServiceVersion)
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
}

func appendQueryParams(rawURL string, extra url.Values) (string, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return "", err
	}
	encoded := extra.Encode()
	if encoded != "" {
		if parsed.RawQuery != "" {
			parsed.RawQuery = parsed.RawQuery + "&" + encoded
		} else {
			parsed.RawQuery = encoded
		}
	}
	return parsed.String(), nil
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

func (s *Snapshotter) fetchManifest(
	ctx context.Context,
	blobContainerURL string,
	sessionID string,
	sasToken string,
	bearerToken string,
) (*SnapshotManifest, int, error) {
	manifestKey := sessionID + "/manifest.json"
	manifestURL, err := buildBlobObjectURL(blobContainerURL, manifestKey, sasToken)
	if err != nil {
		return nil, 0, err
	}
	metaCtx, cancel := context.WithTimeout(ctx, blobMetadataTimeout)
	defer cancel()

	manifestBytes, status, err := s.getBlobBytes(metaCtx, manifestURL, bearerToken)
	if err != nil {
		return nil, status, err
	}
	if status == http.StatusNotFound {
		return nil, status, nil
	}
	if status < 200 || status >= 300 {
		return nil, status, fmt.Errorf("snapshot manifest fetch returned HTTP %d", status)
	}
	var manifest SnapshotManifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return nil, status, fmt.Errorf("parse snapshot manifest: %w", err)
	}
	return &manifest, status, nil
}

func (s *Snapshotter) putBlockBlobFile(ctx context.Context, targetURL, filePath string, size int64, contentType, bearerToken string) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()

	singleLimit := s.singlePutBlobLimitBytes
	if singleLimit <= 0 {
		singleLimit = defaultSinglePutBlobLimit
	}
	if size <= singleLimit {
		putCtx, cancel := context.WithTimeout(ctx, blobBlockRequestTimeout)
		defer cancel()

		req, err := http.NewRequestWithContext(putCtx, http.MethodPut, targetURL, f)
		if err != nil {
			return err
		}
		req.ContentLength = size
		req.Header.Set("x-ms-blob-type", "BlockBlob")
		req.Header.Set("Content-Type", contentType)
		applyAzureBlobAuthHeaders(req, bearerToken)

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

	return s.putBlockBlobStreamedBlocks(ctx, targetURL, f, size, contentType, bearerToken)
}

// putBlockBlobStreamedBlocks uploads archives >64 MiB as 32 MiB Azure Block Blob
// blocks (`PUT ?comp=block&blockid=...`) followed by `PUT ?comp=blocklist`,
// supporting multi-GiB $HOME archives with bounded RAM and per-chunk timeouts.
func (s *Snapshotter) putBlockBlobStreamedBlocks(
	ctx context.Context,
	targetURL string,
	f *os.File,
	size int64,
	contentType string,
	bearerToken string,
) error {
	chunkSize := s.blockBlobChunkBytes
	if chunkSize <= 0 {
		chunkSize = defaultBlockBlobChunkSize
	}

	var blockIDs []string
	var offset int64
	for blockIndex := 0; offset < size; blockIndex++ {
		partLen := chunkSize
		if offset+partLen > size {
			partLen = size - offset
		}
		blockID := base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("pcblock-%08d", blockIndex)))
		blockURL, err := appendQueryParams(targetURL, url.Values{
			"comp":    {"block"},
			"blockid": {blockID},
		})
		if err != nil {
			return err
		}

		section := io.NewSectionReader(f, offset, partLen)
		if err := func() error {
			blockCtx, cancel := context.WithTimeout(ctx, blobBlockRequestTimeout)
			defer cancel()

			req, err := http.NewRequestWithContext(blockCtx, http.MethodPut, blockURL, section)
			if err != nil {
				return err
			}
			req.ContentLength = partLen
			req.Header.Set("Content-Type", "application/octet-stream")
			applyAzureBlobAuthHeaders(req, bearerToken)

			resp, err := s.httpClient.Do(req)
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
				return fmt.Errorf("PUT block %d returned HTTP %d: %s", blockIndex, resp.StatusCode, strings.TrimSpace(string(body)))
			}
			return nil
		}(); err != nil {
			return err
		}

		blockIDs = append(blockIDs, blockID)
		offset += partLen
	}

	blockListURL, err := appendQueryParams(targetURL, url.Values{"comp": {"blocklist"}})
	if err != nil {
		return err
	}
	var xmlBuf strings.Builder
	xmlBuf.WriteString(`<?xml version="1.0" encoding="utf-8"?><BlockList>`)
	for _, id := range blockIDs {
		xmlBuf.WriteString("<Latest>")
		xmlBuf.WriteString(id)
		xmlBuf.WriteString("</Latest>")
	}
	xmlBuf.WriteString(`</BlockList>`)
	xmlBytes := []byte(xmlBuf.String())

	commitCtx, cancel := context.WithTimeout(ctx, blobMetadataTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(commitCtx, http.MethodPut, blockListURL, bytes.NewReader(xmlBytes))
	if err != nil {
		return err
	}
	req.ContentLength = int64(len(xmlBytes))
	req.Header.Set("Content-Type", "application/xml")
	req.Header.Set("x-ms-blob-content-type", contentType)
	applyAzureBlobAuthHeaders(req, bearerToken)

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("PUT blocklist returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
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
	applyAzureBlobAuthHeaders(req, bearerToken)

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

func (s *Snapshotter) deleteBlob(ctx context.Context, containerURL, objectKey, sasToken, bearerToken string) error {
	targetURL, err := buildBlobObjectURL(containerURL, objectKey, sasToken)
	if err != nil {
		return err
	}
	delCtx, cancel := context.WithTimeout(ctx, blobMetadataTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(delCtx, http.MethodDelete, targetURL, nil)
	if err != nil {
		return err
	}
	applyAzureBlobAuthHeaders(req, bearerToken)

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound || (resp.StatusCode >= 200 && resp.StatusCode < 300) {
		return nil
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	return fmt.Errorf("DELETE blob returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
}

func (s *Snapshotter) getBlobBytes(ctx context.Context, targetURL, bearerToken string) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, 0, err
	}
	applyAzureBlobAuthHeaders(req, bearerToken)

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	return data, resp.StatusCode, err
}

// idleTimeoutReader cancels a download's child context if no bytes arrive within
// idleTimeout, resetting the timer on every non-empty Read so multi-GiB active
// streams never hit a fixed wall-clock ceiling while stalled connections fail fast.
type idleTimeoutReader struct {
	r           io.Reader
	idleTimeout time.Duration
	timer       *time.Timer
	timedOut    atomic.Bool
}

func newIdleTimeoutReader(r io.Reader, idleTimeout time.Duration, cancel context.CancelFunc) *idleTimeoutReader {
	ir := &idleTimeoutReader{
		r:           r,
		idleTimeout: idleTimeout,
	}
	ir.timer = time.AfterFunc(idleTimeout, func() {
		ir.timedOut.Store(true)
		cancel()
	})
	return ir
}

func (ir *idleTimeoutReader) Read(p []byte) (int, error) {
	n, err := ir.r.Read(p)
	if n > 0 {
		ir.timer.Reset(ir.idleTimeout)
	}
	return n, err
}

func (ir *idleTimeoutReader) Stop() {
	if ir.timer != nil {
		ir.timer.Stop()
	}
}

func (s *Snapshotter) downloadBlobToFile(ctx context.Context, targetURL, destPath, bearerToken string) (int, error) {
	idleTimeout := s.blobReadIdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = defaultBlobReadIdleTimeout
	}

	dlCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	req, err := http.NewRequestWithContext(dlCtx, http.MethodGet, targetURL, nil)
	if err != nil {
		return 0, err
	}
	applyAzureBlobAuthHeaders(req, bearerToken)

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

	idleBody := newIdleTimeoutReader(resp.Body, idleTimeout, cancel)
	defer idleBody.Stop()

	if _, err := io.Copy(out, idleBody); err != nil {
		if idleBody.timedOut.Load() {
			return 0, fmt.Errorf("blob archive download stalled with no bytes received for %s: %w", idleTimeout, err)
		}
		return 0, err
	}
	return resp.StatusCode, nil
}
