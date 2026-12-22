package main

import (
	"context"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/paperclipai/paperclip-foundry-runner/internal/launcher"
)

func parseBoolEnv(key string) bool {
	val := strings.TrimSpace(os.Getenv(key))
	return strings.EqualFold(val, "1") || strings.EqualFold(val, "true")
}

func main() {
	bootStart := time.Now()
	addr := strings.TrimSpace(os.Getenv("PAPERCLIP_LAUNCHER_ADDR"))
	if addr == "" {
		addr = "0.0.0.0:8088"
	}

	homeDir := strings.TrimSpace(os.Getenv("HOME"))
	if homeDir == "" {
		homeDir = "/home/paperclip"
	}

	launcherSecret := os.Getenv("PAPERCLIP_LAUNCHER_SECRET")
	// Immediately scrub PAPERCLIP_LAUNCHER_SECRET from PID 1's environment block so
	// /proc/1/environ and os.Environ() never retain the control-plane secret.
	_ = os.Unsetenv("PAPERCLIP_LAUNCHER_SECRET")

	srv := launcher.NewServer(launcher.Config{
		HomeDir:                   homeDir,
		LauncherSecret:            launcherSecret,
		TrustFoundryPlatform:      parseBoolEnv("PAPERCLIP_TRUST_FOUNDRY_HEADERS"),
		AllowUnauthenticatedLocal: parseBoolEnv("PAPERCLIP_ALLOW_UNAUTHENTICATED_LOCAL"),
	})

	httpServer := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}

	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("[paperclip-foundry-runner] failed to listen on %s: %v", addr, err)
	}
	log.Printf("[paperclip-foundry-runner] listening on %s (ready in %dms, HOME=%s)", addr, time.Since(bootStart).Milliseconds(), homeDir)

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)

	shutdownStarted := make(chan struct{})
	shutdownDone := make(chan struct{})

	go func() {
		sig := <-sigCh
		close(shutdownStarted)
		log.Printf("[paperclip-foundry-runner] received %s, draining active work and in-flight snapshots", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(ctx)
		srv.Shutdown(10 * time.Second)
		close(shutdownDone)
	}()

	if err := httpServer.Serve(ln); err != nil && err != http.ErrServerClosed {
		log.Fatalf("[paperclip-foundry-runner] server error: %v", err)
	}

	select {
	case <-shutdownStarted:
		<-shutdownDone
	default:
	}
}
