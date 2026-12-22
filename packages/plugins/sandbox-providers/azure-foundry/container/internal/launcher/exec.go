package launcher

import (
	"bytes"
	"context"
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

const (
	defaultExecTimeoutMs = 300_000
	maxExecOutputBytes   = 8 * 1024 * 1024
)

type ExecRequest struct {
	Command   string            `json:"command"`
	Args      []string          `json:"args,omitempty"`
	Script    string            `json:"script,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	Stdin     string            `json:"stdin,omitempty"`
	TimeoutMs int               `json:"timeoutMs,omitempty"`
}

type ExecResult struct {
	ExitCode   *int   `json:"exitCode"`
	Signal     string `json:"signal,omitempty"`
	TimedOut   bool   `json:"timedOut"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	DurationMs int64  `json:"durationMs"`
}

// Executor runs commands in the sandbox with persistent $HOME package-manager
// environment variables and tracks active child process groups for clean SIGTERM.
type Executor struct {
	homeDir string

	mu     sync.Mutex
	active map[int]*exec.Cmd
}

func NewExecutor(homeDir string) *Executor {
	return &Executor{
		homeDir: homeDir,
		active:  make(map[int]*exec.Cmd),
	}
}

func (e *Executor) Run(ctx context.Context, req ExecRequest) (ExecResult, error) {
	started := time.Now()
	timeoutMs := req.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = defaultExecTimeoutMs
	}
	runCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	var cmd *exec.Cmd
	if strings.TrimSpace(req.Script) != "" {
		cmd = exec.CommandContext(runCtx, "/bin/sh", "-c", req.Script)
	} else if strings.TrimSpace(req.Command) != "" {
		cmd = exec.CommandContext(runCtx, req.Command, req.Args...)
	} else {
		return ExecResult{}, errors.New("either script or command is required")
	}

	cwd := strings.TrimSpace(req.Cwd)
	if cwd == "" {
		cwd = filepath.Join(e.homeDir, "workspaces")
	}
	if err := os.MkdirAll(cwd, 0o755); err != nil {
		return ExecResult{}, fmt.Errorf("prepare cwd %q: %w", cwd, err)
	}
	chownTreeForWorkloadUser(e.homeDir, cwd)
	cmd.Dir = cwd
	cmd.Env = MergeChildEnv(e.homeDir, req.Env)
	sysAttr := &syscall.SysProcAttr{Setpgid: true}
	if uid, gid, _, ok := lookupWorkloadUserCredential(); ok {
		sysAttr.Credential = &syscall.Credential{Uid: uid, Gid: gid}
	}
	cmd.SysProcAttr = sysAttr
	// Kill the entire process group immediately when runCtx times out or cancels
	// BEFORE cmd.Wait() blocks on grandchildren holding stdout/stderr pipes open.
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	cmd.WaitDelay = 500 * time.Millisecond

	if req.Stdin != "" {
		cmd.Stdin = strings.NewReader(req.Stdin)
	}

	stdoutBuf := &boundedBuffer{limit: maxExecOutputBytes}
	stderrBuf := &boundedBuffer{limit: maxExecOutputBytes}
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	if err := cmd.Start(); err != nil {
		return ExecResult{}, fmt.Errorf("start command: %w", err)
	}

	pid := cmd.Process.Pid
	e.mu.Lock()
	e.active[pid] = cmd
	e.mu.Unlock()

	waitErr := cmd.Wait()

	e.mu.Lock()
	delete(e.active, pid)
	e.mu.Unlock()

	elapsed := time.Since(started).Milliseconds()
	if errors.Is(runCtx.Err(), context.DeadlineExceeded) && ctx.Err() == nil {
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		return ExecResult{
			ExitCode:   nil,
			Signal:     "SIGKILL",
			TimedOut:   true,
			Stdout:     stdoutBuf.String(),
			Stderr:     stderrBuf.String(),
			DurationMs: elapsed,
		}, nil
	}
	if runCtx.Err() != nil {
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return ExecResult{
				ExitCode:   nil,
				Signal:     "SIGKILL",
				TimedOut:   true,
				Stdout:     stdoutBuf.String(),
				Stderr:     stderrBuf.String(),
				DurationMs: elapsed,
			}, nil
		}
		return ExecResult{}, runCtx.Err()
	}

	if waitErr == nil || (errors.Is(waitErr, exec.ErrWaitDelay) && cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == 0) {
		zero := 0
		return ExecResult{
			ExitCode:   &zero,
			TimedOut:   false,
			Stdout:     stdoutBuf.String(),
			Stderr:     stderrBuf.String(),
			DurationMs: elapsed,
		}, nil
	}

	var exitErr *exec.ExitError
	if errors.As(waitErr, &exitErr) {
		code := exitErr.ExitCode()
		res := ExecResult{
			ExitCode:   &code,
			TimedOut:   false,
			Stdout:     stdoutBuf.String(),
			Stderr:     stderrBuf.String(),
			DurationMs: elapsed,
		}
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			res.Signal = status.Signal().String()
			res.ExitCode = nil
		}
		return res, nil
	}

	return ExecResult{}, waitErr
}

// TerminateAll sends SIGTERM (then SIGKILL after grace) to all active child
// process groups during graceful container shutdown.
func (e *Executor) TerminateAll(grace time.Duration) {
	e.mu.Lock()
	pids := make([]int, 0, len(e.active))
	for pid := range e.active {
		pids = append(pids, pid)
	}
	e.mu.Unlock()

	if len(pids) == 0 {
		return
	}
	for _, pid := range pids {
		_ = syscall.Kill(-pid, syscall.SIGTERM)
	}

	deadline := time.Now().Add(grace)
	for time.Now().Before(deadline) {
		e.mu.Lock()
		remaining := len(e.active)
		e.mu.Unlock()
		if remaining == 0 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	for _, pid := range pids {
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	}
}

type boundedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	origLen := len(p)
	remaining := b.limit - b.buf.Len()
	if remaining <= 0 {
		b.truncated = true
		return origLen, nil
	}
	if len(p) > remaining {
		p = p[:remaining]
		b.truncated = true
	}
	_, err := b.buf.Write(p)
	return origLen, err
}

func (b *boundedBuffer) String() string {
	return b.buf.String()
}
