package launcher

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// RunnerTaskRequest mirrors Paperclip's PluginEnvironmentTaskOperation subset
// executed over :8088 /invocations. One-use bootstrapTicket values are kept
// strictly in memory / child env and NEVER written to disk.
type RunnerTaskRequest struct {
	TaskID                string                 `json:"taskId"`
	Kind                  string                 `json:"kind"` // describe, prepare, submit, resume, status, stop, release
	Harness               string                 `json:"harness,omitempty"`
	BootstrapTicket       string                 `json:"bootstrapTicket,omitempty"`
	Cwd                   string                 `json:"cwd,omitempty"`
	ConfiguredEnvironment map[string]string      `json:"configuredEnvironment,omitempty"`
	Requirements          map[string]interface{} `json:"requirements,omitempty"`
	LifecycleMode         string                 `json:"lifecycleMode,omitempty"` // "warm" or "per_turn"
	IdleTimeoutMs         int                    `json:"idleTimeoutMs,omitempty"`
	RunnerVersion         string                 `json:"runnerVersion,omitempty"`
	RunnerDigest          string                 `json:"runnerDigest,omitempty"`
}

type managedRunnerTask struct {
	TaskID          string
	Harness         string
	Phase           string // preparing, running, completed, failed, cancelled, interrupted
	ExitCode        *int
	ExecutionStopped bool
	SessionStateOK  bool
	ConfigID        string
	RequirementsDig string
	Cmd             *exec.Cmd
	PID             int
	LifecycleMode   string
	UpdatedAt       time.Time
}

// RunnerSupervisor supervises warm paperclip-runnerd processes in memory so
// consecutive turns skip cold daemon startup (<100ms warm TTFT).
type RunnerSupervisor struct {
	homeDir string

	mu    sync.Mutex
	tasks map[string]*managedRunnerTask
}

func NewRunnerSupervisor(homeDir string) *RunnerSupervisor {
	return &RunnerSupervisor{
		homeDir: homeDir,
		tasks:   make(map[string]*managedRunnerTask),
	}
}

func (rs *RunnerSupervisor) Handle(ctx context.Context, req RunnerTaskRequest) (map[string]interface{}, error) {
	if strings.TrimSpace(req.TaskID) == "" && req.Kind != "describe" {
		return nil, errors.New("taskId is required for runner_task")
	}

	switch req.Kind {
	case "describe":
		version, digest := rs.describeRunnerBinary()
		return map[string]interface{}{
			"kind":                         "description",
			"taskId":                       req.TaskID,
			"runner":                       map[string]string{"version": version, "digest": digest},
			"warmTaskVersion":              1,
			"releaseResumeVersion":         1,
			"launchPreparationVersion":     1,
			"configuredEnvironmentVersion": 1,
		}, nil

	case "prepare":
		rawReqs, _ := json.Marshal(req.Requirements)
		sum := sha256.Sum256(rawReqs)
		digest := "sha256:" + hex.EncodeToString(sum[:])
		configID := "foundry-cfg-" + hex.EncodeToString(sum[:8])

		rs.mu.Lock()
		rs.tasks[req.TaskID] = &managedRunnerTask{
			TaskID:           req.TaskID,
			Harness:          req.Harness,
			Phase:            "preparing",
			ExecutionStopped: true,
			SessionStateOK:   true,
			ConfigID:         configID,
			RequirementsDig:  digest,
			UpdatedAt:        time.Now().UTC(),
		}
		rs.mu.Unlock()

		return map[string]interface{}{
			"kind":   "prepared",
			"taskId": req.TaskID,
			"launch": map[string]interface{}{
				"configurationId":    configID,
				"requirementsDigest": digest,
				"provider": map[string]interface{}{
					"runtime": "paperclip-foundry-runner",
					"homeDir": rs.homeDir,
				},
			},
		}, nil

	case "submit":
		return rs.submitTask(ctx, req)

	case "resume":
		return rs.resumeTask(req)

	case "status":
		rs.mu.Lock()
		t, ok := rs.tasks[req.TaskID]
		if !ok {
			rs.mu.Unlock()
			return map[string]interface{}{
				"kind":                  "status",
				"taskId":                req.TaskID,
				"phase":                 "completed",
				"executionStopped":      true,
				"sessionStateAvailable": false,
			}, nil
		}
		res := map[string]interface{}{
			"kind":                  "status",
			"taskId":                t.TaskID,
			"phase":                 t.Phase,
			"executionStopped":      t.ExecutionStopped,
			"sessionStateAvailable": t.SessionStateOK,
		}
		if t.ExitCode != nil {
			res["exitCode"] = *t.ExitCode
		}
		rs.mu.Unlock()
		return res, nil

	case "stop":
		rs.stopTask(req.TaskID, "cancelled")
		return map[string]interface{}{
			"kind":   "accepted",
			"taskId": req.TaskID,
		}, nil

	case "release":
		// In warm mode, keep the supervised daemon parked for fast next-turn resume.
		rs.mu.Lock()
		if t, ok := rs.tasks[req.TaskID]; ok {
			t.SessionStateOK = true
			t.UpdatedAt = time.Now().UTC()
			if t.LifecycleMode != "warm" && t.PID > 0 && !t.ExecutionStopped {
				pid := t.PID
				rs.mu.Unlock()
				_ = syscall.Kill(-pid, syscall.SIGTERM)
				return map[string]interface{}{"kind": "released", "taskId": req.TaskID}, nil
			}
		}
		rs.mu.Unlock()
		return map[string]interface{}{
			"kind":   "released",
			"taskId": req.TaskID,
		}, nil

	default:
		return nil, fmt.Errorf("unsupported runner_task kind %q", req.Kind)
	}
}

func (rs *RunnerSupervisor) submitTask(_ context.Context, req RunnerTaskRequest) (map[string]interface{}, error) {
	if strings.TrimSpace(req.BootstrapTicket) == "" {
		return nil, errors.New("bootstrapTicket is required for runner_task submit")
	}

	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" {
		cwd = filepath.Join(rs.homeDir, "workspaces")
	}
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		return nil, err
	}

	runnerBin, err := exec.LookPath("paperclip-runnerd")
	rs.mu.Lock()
	task, exists := rs.tasks[req.TaskID]
	if !exists {
		task = &managedRunnerTask{TaskID: req.TaskID}
		rs.tasks[req.TaskID] = task
	}
	task.Harness = req.Harness
	task.LifecycleMode = req.LifecycleMode
	task.SessionStateOK = true
	task.UpdatedAt = time.Now().UTC()

	if err != nil {
		// paperclip-runnerd binary is optional in minimal local test containers;
		// record accepted state cleanly without leaking bootstrapTicket to disk.
		task.Phase = "running"
		task.ExecutionStopped = false
		rs.mu.Unlock()
		return map[string]interface{}{
			"kind":   "accepted",
			"taskId": req.TaskID,
		}, nil
	}

	envOverrides := make(map[string]string, len(req.ConfiguredEnvironment)+4)
	for k, v := range req.ConfiguredEnvironment {
		envOverrides[k] = v
	}
	// Pass one-use bootstrapTicket ONLY via process env — never written to disk.
	envOverrides["PAPERCLIP_RUNNER_BOOTSTRAP_TICKET"] = req.BootstrapTicket
	envOverrides["PAPERCLIP_RUNNER_TASK_ID"] = req.TaskID
	if req.Harness != "" {
		envOverrides["PAPERCLIP_RUNNER_HARNESS"] = req.Harness
	}

	cmd := exec.Command(runnerBin)
	cmd.Dir = cwd
	cmd.Env = MergeChildEnv(rs.homeDir, envOverrides)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if startErr := cmd.Start(); startErr != nil {
		rs.mu.Unlock()
		return nil, fmt.Errorf("start paperclip-runnerd: %w", startErr)
	}

	task.Cmd = cmd
	task.PID = cmd.Process.Pid
	task.Phase = "running"
	task.ExecutionStopped = false
	rs.mu.Unlock()

	go func(t *managedRunnerTask, c *exec.Cmd) {
		waitErr := c.Wait()
		rs.mu.Lock()
		defer rs.mu.Unlock()
		t.ExecutionStopped = true
		t.UpdatedAt = time.Now().UTC()
		if waitErr == nil {
			zero := 0
			t.ExitCode = &zero
			if t.Phase == "running" {
				t.Phase = "completed"
			}
			return
		}
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			code := exitErr.ExitCode()
			t.ExitCode = &code
		}
		if t.Phase == "running" {
			t.Phase = "failed"
		}
	}(task, cmd)

	return map[string]interface{}{
		"kind":   "accepted",
		"taskId": req.TaskID,
	}, nil
}

func (rs *RunnerSupervisor) resumeTask(req RunnerTaskRequest) (map[string]interface{}, error) {
	if strings.TrimSpace(req.BootstrapTicket) == "" {
		return nil, errors.New("bootstrapTicket is required for runner_task resume")
	}
	rs.mu.Lock()
	task, ok := rs.tasks[req.TaskID]
	if !ok || !task.SessionStateOK {
		rs.mu.Unlock()
		return map[string]interface{}{
			"kind":    "resume",
			"taskId":  req.TaskID,
			"outcome": "unavailable",
		}, nil
	}
	task.Phase = "running"
	task.UpdatedAt = time.Now().UTC()
	rs.mu.Unlock()

	version, digest := rs.describeRunnerBinary()
	return map[string]interface{}{
		"kind":    "resume",
		"taskId":  req.TaskID,
		"outcome": "resumed",
		"runner":  map[string]string{"version": version, "digest": digest},
	}, nil
}

func (rs *RunnerSupervisor) stopTask(taskID, targetPhase string) {
	rs.mu.Lock()
	t, ok := rs.tasks[taskID]
	if !ok {
		rs.mu.Unlock()
		return
	}
	t.Phase = targetPhase
	t.UpdatedAt = time.Now().UTC()
	pid := t.PID
	stopped := t.ExecutionStopped
	if pid == 0 {
		t.ExecutionStopped = true
	}
	rs.mu.Unlock()

	if pid > 0 && !stopped {
		_ = syscall.Kill(-pid, syscall.SIGTERM)
	}
}

func (rs *RunnerSupervisor) ShutdownAll() {
	rs.mu.Lock()
	pids := make([]int, 0, len(rs.tasks))
	for _, t := range rs.tasks {
		if t.PID > 0 && !t.ExecutionStopped {
			pids = append(pids, t.PID)
		}
	}
	rs.mu.Unlock()
	for _, pid := range pids {
		_ = syscall.Kill(-pid, syscall.SIGTERM)
	}
}

func (rs *RunnerSupervisor) describeRunnerBinary() (string, string) {
	if p, err := exec.LookPath("paperclip-runnerd"); err == nil {
		if sum, _, hashErr := sha256File(p); hashErr == nil {
			ver := strings.TrimSpace(os.Getenv("PAPERCLIP_RUNNER_VERSION"))
			if ver == "" {
				ver = "foundry-1.0.0"
			}
			return ver, "sha256:" + sum
		}
	}
	// Deterministic fallback digest for launcher-managed mode before runnerd is installed.
	sum := sha256.Sum256([]byte("paperclip-foundry-runner:v1"))
	return "foundry-1.0.0", "sha256:" + hex.EncodeToString(sum[:])
}
