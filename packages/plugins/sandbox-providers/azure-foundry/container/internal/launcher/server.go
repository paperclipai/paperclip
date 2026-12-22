package launcher

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"time"
)

const (
	ProtocolVersion    = 1
	maxInvocationBytes = 64 * 1024 * 1024
)

type Config struct {
	HomeDir              string
	LauncherSecret       string
	TrustFoundryPlatform bool
}

type Server struct {
	homeDir     string
	startedAt   time.Time
	auth        *Authenticator
	executor    *Executor
	snapshotter *Snapshotter
	runner      *RunnerSupervisor
}

func NewServer(cfg Config) *Server {
	home := strings.TrimSpace(cfg.HomeDir)
	if home == "" {
		home = os.Getenv("HOME")
	}
	if home == "" {
		home = "/home/paperclip"
	}
	_ = EnsurePersistentHomeDirs(home)

	return &Server{
		homeDir:     home,
		startedAt:   time.Now(),
		auth:        NewAuthenticator(cfg.LauncherSecret, cfg.TrustFoundryPlatform),
		executor:    NewExecutor(home),
		snapshotter: NewSnapshotter(home),
		runner:      NewRunnerSupervisor(home),
	}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/readiness", s.handleReadiness)
	mux.HandleFunc("/liveness", s.handleReadiness)
	mux.HandleFunc("/health", s.handleReadiness)
	mux.HandleFunc("/invocations", s.handleInvocations)
	mux.HandleFunc("/invocations_ws", s.HandleWebSocket)
	// Also accept Foundry's full data-plane URL suffix when routed directly in local tests.
	mux.HandleFunc("/", s.handleFallback)
	return mux
}

func (s *Server) Shutdown(grace time.Duration) {
	s.runner.ShutdownAll()
	s.executor.TerminateAll(grace / 2)
	s.snapshotter.WaitInFlight(grace / 2)
}

func (s *Server) handleFallback(w http.ResponseWriter, r *http.Request) {
	if strings.HasSuffix(r.URL.Path, "/protocols/invocations_ws") {
		s.HandleWebSocket(w, r)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/protocols/invocations") {
		s.handleInvocations(w, r)
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]interface{}{
		"ok":    false,
		"error": "not found",
	})
}

func (s *Server) handleReadiness(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"error": "method not allowed"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{
		"status":          "ready",
		"mode":            "paperclip-foundry-runner",
		"protocolVersion": ProtocolVersion,
		"uptimeMs":        time.Since(s.startedAt).Milliseconds(),
	})
}

// InvocationEnvelope is the universal :8088 /invocations JSON RPC envelope.
type InvocationEnvelope struct {
	Op            string          `json:"op"` // ping, describe, exec, sync_in, sync_out, runner_task, trigger_async_snapshot, snapshot_status, hydrate
	LauncherToken string          `json:"launcherToken,omitempty"`
	Restore       *RestoreRequest `json:"restore,omitempty"`
	Payload       json.RawMessage `json:"payload,omitempty"`
}

func (s *Server) handleInvocations(w http.ResponseWriter, r *http.Request) {
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		s.HandleWebSocket(w, r)
		return
	}
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]interface{}{"ok": false, "error": "method not allowed"})
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, maxInvocationBytes))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "failed to read request body"})
		return
	}

	var env InvocationEnvelope
	parseErr := json.Unmarshal(body, &env)

	if !s.auth.VerifyHTTP(r, body) && (parseErr != nil || !s.auth.VerifyToken(env.LauncherToken)) {
		writeJSON(w, http.StatusUnauthorized, map[string]interface{}{"ok": false, "error": "unauthorized"})
		return
	}
	if parseErr != nil {
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "error": "invalid JSON envelope: " + parseErr.Error()})
		return
	}

	sessionID := strings.TrimSpace(r.URL.Query().Get("agent_session_id"))
	if sessionID == "" {
		sessionID = strings.TrimSpace(r.Header.Get("x-agent-session-id"))
	}
	if sessionID == "" {
		sessionID = strings.TrimSpace(r.Header.Get("x-ms-agent-session-id"))
	}

	// Ensure cold-boot >30d Blob hydration before stateful workspace operations.
	// On warm turns or <30d volume resumes, EnsureHydrated is a ~0.01ms stat() with ZERO network work.
	var hydration *HydrationResult
	if needsHydration(env.Op) {
		restoreReq := env.Restore
		if restoreReq != nil && strings.TrimSpace(restoreReq.SessionID) == "" && sessionID != "" {
			cp := *restoreReq
			cp.SessionID = sessionID
			restoreReq = &cp
		}
		res, hydErr := s.snapshotter.EnsureHydrated(r.Context(), restoreReq)
		if hydErr != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]interface{}{
				"ok":    false,
				"op":    env.Op,
				"error": "cold-boot hydration failed: " + hydErr.Error(),
			})
			return
		}
		hydration = &res
	}

	switch env.Op {
	case "ping":
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"ok":              true,
			"op":              "ping",
			"status":          "ready",
			"protocolVersion": ProtocolVersion,
			"sessionId":       sessionID,
			"hydrated":        s.snapshotter.IsHydrated(),
		})

	case "describe":
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"ok":     true,
			"op":     "describe",
			"result": s.buildDescribeResult(sessionID),
		})

	case "hydrate":
		var restoreReq RestoreRequest
		if len(env.Payload) > 0 {
			_ = json.Unmarshal(env.Payload, &restoreReq)
		}
		if restoreReq.SessionID == "" {
			restoreReq.SessionID = sessionID
		}
		res, err := s.snapshotter.EnsureHydrated(r.Context(), &restoreReq)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]interface{}{"ok": false, "op": "hydrate", "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{"ok": true, "op": "hydrate", "result": res})

	case "exec":
		var req ExecRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "exec", "error": "invalid exec payload: " + err.Error()})
			return
		}
		res, err := s.executor.Run(r.Context(), req)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]interface{}{"ok": false, "op": "exec", "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"ok":        true,
			"op":        "exec",
			"hydration": hydration,
			"result":    res,
		})

	case "sync_in":
		var req SyncInRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "sync_in", "error": "invalid sync_in payload: " + err.Error()})
			return
		}
		res, err := HandleSyncIn(r.Context(), s.homeDir, s.executor, req)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "sync_in", "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"ok":        true,
			"op":        "sync_in",
			"hydration": hydration,
			"result":    res,
		})

	case "sync_out":
		var req SyncOutRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "sync_out", "error": "invalid sync_out payload: " + err.Error()})
			return
		}
		res, err := HandleSyncOut(s.homeDir, req)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "sync_out", "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"ok":        true,
			"op":        "sync_out",
			"hydration": hydration,
			"result":    res,
		})

	case "runner_task":
		var req RunnerTaskRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "runner_task", "error": "invalid runner_task payload: " + err.Error()})
			return
		}
		res, err := s.runner.Handle(r.Context(), req)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "runner_task", "error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"ok":        true,
			"op":        "runner_task",
			"hydration": hydration,
			"result":    res,
		})

	case "trigger_async_snapshot":
		var req SnapshotRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "trigger_async_snapshot", "error": "invalid snapshot payload: " + err.Error()})
			return
		}
		if strings.TrimSpace(req.SessionID) == "" {
			req.SessionID = sessionID
		}
		status, err := s.snapshotter.TriggerAsync(req)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]interface{}{"ok": false, "op": "trigger_async_snapshot", "error": err.Error()})
			return
		}
		// Return 202 Accepted immediately (<2ms) before tar/zstd starts.
		writeJSON(w, http.StatusAccepted, map[string]interface{}{
			"ok":       true,
			"op":       "trigger_async_snapshot",
			"accepted": true,
			"result":   status,
		})

	case "snapshot_status":
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"ok":     true,
			"op":     "snapshot_status",
			"result": s.snapshotter.Status(),
		})

	default:
		writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"ok":    false,
			"error": "unsupported op: " + env.Op,
		})
	}
}

func needsHydration(op string) bool {
	switch op {
	case "exec", "sync_in", "sync_out", "runner_task":
		return true
	default:
		return false
	}
}

func (s *Server) buildDescribeResult(sessionID string) map[string]interface{} {
	clis := []string{"node", "npm", "pnpm", "git", "gh", "tar", "zstd", "jq", "rg", "python3", "paperclip-runnerd", "codex", "claude", "acpx", "opencode"}
	available := make(map[string]bool, len(clis))
	for _, bin := range clis {
		_, err := exec.LookPath(bin)
		available[bin] = err == nil
	}

	var diskTotal, diskFree uint64
	var stat syscall.Statfs_t
	if err := syscall.Statfs(s.homeDir, &stat); err == nil {
		diskTotal = stat.Blocks * uint64(stat.Bsize)
		diskFree = stat.Bavail * uint64(stat.Bsize)
	}

	isByoAks := strings.TrimSpace(os.Getenv("KUBERNETES_SERVICE_HOST")) != "" ||
		strings.TrimSpace(os.Getenv("AKS_RESOURCE_ID")) != ""
	computeBackend := "foundry_serverless_microvm"
	if isByoAks {
		computeBackend = "byo_aks_kata_vm"
	}

	return map[string]interface{}{
		"mode":            "paperclip-foundry-runner",
		"protocolVersion": ProtocolVersion,
		"sessionId":       sessionID,
		"homeDir":         s.homeDir,
		"hydrated":        s.snapshotter.IsHydrated(),
		"arch":            runtime.GOARCH,
		"os":              runtime.GOOS,
		"uptimeMs":        time.Since(s.startedAt).Milliseconds(),
		"computeBackend":  computeBackend,
		"byoAks": map[string]interface{}{
			"detected":        isByoAks,
			"kubernetesHost":  os.Getenv("KUBERNETES_SERVICE_HOST"),
			"nodeName":        os.Getenv("NODE_NAME"),
			"aksResourceId":   os.Getenv("AKS_RESOURCE_ID"),
			"isolation":       "KataVmIsolation",
		},
		"disk": map[string]uint64{
			"homeTotalBytes": diskTotal,
			"homeFreeBytes":  diskFree,
		},
		"persistentEnv": PersistentHomeEnv(s.homeDir),
		"binaries":      available,
		"snapshot":      s.snapshotter.Status(),
		"wsChannels": map[string]int{
			"control":    ChannelControl,
			"prp_relay":  ChannelPRPRelay,
			"xpra_v11":   ChannelXpraV11,
			"dev_server": ChannelDevServer,
		},
	}
}

func writeJSON(w http.ResponseWriter, status int, payload interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// Keep context import used cleanly across handlers.
var _ = context.Background
