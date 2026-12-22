package launcher

import (
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
)

// lookupWorkloadUserCredential resolves the unprivileged `session` user when
// the launcher is running as root (UID 0) without PAPERCLIP_RUN_WORKLOAD_AS_ROOT=1.
func lookupWorkloadUserCredential() (uid uint32, gid uint32, username string, ok bool) {
	if os.Geteuid() != 0 || strings.TrimSpace(os.Getenv("PAPERCLIP_RUN_WORKLOAD_AS_ROOT")) == "1" {
		return 0, 0, "", false
	}
	u, err := user.Lookup("session")
	if err != nil {
		return 0, 0, "", false
	}
	parsedUID, err1 := strconv.ParseUint(u.Uid, 10, 32)
	parsedGID, err2 := strconv.ParseUint(u.Gid, 10, 32)
	if err1 != nil || err2 != nil {
		return 0, 0, "", false
	}
	return uint32(parsedUID), uint32(parsedGID), u.Username, true
}

func chownTreeForWorkloadUser(rootDir, targetPath string) {
	uid, gid, _, ok := lookupWorkloadUserCredential()
	if !ok {
		return
	}
	cleanRoot := filepath.Clean(rootDir)
	cleanTarget := filepath.Clean(targetPath)
	_ = os.Lchown(cleanRoot, int(uid), int(gid))
	for cur := cleanTarget; strings.HasPrefix(cur, cleanRoot) && cur != cleanRoot; cur = filepath.Dir(cur) {
		_ = os.Lchown(cur, int(uid), int(gid))
	}
	_ = filepath.WalkDir(cleanTarget, func(p string, _ os.DirEntry, walkErr error) error {
		if walkErr == nil {
			_ = os.Lchown(p, int(uid), int(gid))
		}
		return nil
	})
}

// PersistentHomeEnv returns environment variables that redirect user-space
// package managers (npm, uv, pip, cargo, go, mise) into $HOME so every tool
// installed by an agent survives Foundry Hosted Agents' rootfs resets across
// idle scale-to-zero shutdowns.
func PersistentHomeEnv(homeDir string) map[string]string {
	home := strings.TrimSpace(homeDir)
	if home == "" {
		home = "/home/paperclip"
	}
	home = filepath.Clean(home)

	localBin := filepath.Join(home, ".local", "bin")
	npmGlobal := filepath.Join(home, ".npm-global")
	npmGlobalBin := filepath.Join(npmGlobal, "bin")
	cargoHome := filepath.Join(home, ".cargo")
	cargoBin := filepath.Join(cargoHome, "bin")
	goPath := filepath.Join(home, ".go")
	goBin := filepath.Join(goPath, "bin")
	uvTools := filepath.Join(home, ".local", "share", "uv", "tools")
	uvCache := filepath.Join(home, ".cache", "uv")
	miseData := filepath.Join(home, ".local", "share", "mise")
	localRoot := filepath.Join(home, ".local")

	basePath := os.Getenv("PATH")
	if basePath == "" {
		basePath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}

	prefixEntries := []string{localBin, npmGlobalBin, cargoBin, goBin}
	pathParts := make([]string, 0, len(prefixEntries)+8)
	seen := make(map[string]struct{}, 16)
	for _, entry := range prefixEntries {
		if _, ok := seen[entry]; !ok {
			seen[entry] = struct{}{}
			pathParts = append(pathParts, entry)
		}
	}
	for _, entry := range strings.Split(basePath, string(os.PathListSeparator)) {
		if entry == "" {
			continue
		}
		if _, ok := seen[entry]; !ok {
			seen[entry] = struct{}{}
			pathParts = append(pathParts, entry)
		}
	}

	return map[string]string{
		"HOME":              home,
		"PATH":              strings.Join(pathParts, string(os.PathListSeparator)),
		"NPM_CONFIG_PREFIX": npmGlobal,
		"UV_TOOL_DIR":       uvTools,
		"UV_TOOL_BIN_DIR":   localBin,
		"UV_CACHE_DIR":      uvCache,
		"PIP_USER":          "1",
		"PYTHONUSERBASE":    localRoot,
		"CARGO_HOME":        cargoHome,
		"GOPATH":            goPath,
		"MISE_DATA_DIR":     miseData,
		"XDG_CONFIG_HOME":   filepath.Join(home, ".config"),
		"XDG_DATA_HOME":     filepath.Join(home, ".local", "share"),
		"XDG_CACHE_HOME":    filepath.Join(home, ".cache"),
	}
}

// EnsurePersistentHomeDirs creates the standard user-space directories under
// $HOME so package managers and workspaces can write immediately without
// failing on missing parent directories.
func EnsurePersistentHomeDirs(homeDir string) error {
	dirs := []string{
		filepath.Join(homeDir, ".local", "bin"),
		filepath.Join(homeDir, ".local", "share", "uv", "tools"),
		filepath.Join(homeDir, ".local", "share", "mise"),
		filepath.Join(homeDir, ".cache", "uv"),
		filepath.Join(homeDir, ".config"),
		filepath.Join(homeDir, ".npm-global", "bin"),
		filepath.Join(homeDir, ".cargo", "bin"),
		filepath.Join(homeDir, ".go", "bin"),
		filepath.Join(homeDir, "workspaces"),
		filepath.Join(homeDir, ".paperclip"),
	}
	for _, dir := range dirs {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return err
		}
	}
	npmrcPath := filepath.Join(homeDir, ".npmrc")
	if _, err := os.Stat(npmrcPath); os.IsNotExist(err) {
		_ = os.WriteFile(npmrcPath, []byte("prefix="+filepath.Join(homeDir, ".npm-global")+"\n"), 0o644)
	}
	chownTreeForWorkloadUser(homeDir, homeDir)
	return nil
}

// isLauncherControlEnvKey reports whether an environment variable belongs to
// the launcher's own control/auth boundary and must never be inherited by
// untrusted sandbox child processes.
func isLauncherControlEnvKey(key string) bool {
	upper := strings.ToUpper(strings.TrimSpace(key))
	if strings.HasPrefix(upper, "PAPERCLIP_LAUNCHER_") {
		return true
	}
	switch upper {
	case "PAPERCLIP_TRUST_FOUNDRY_HEADERS",
		"PAPERCLIP_ALLOW_UNAUTHENTICATED_LOCAL",
		"PAPERCLIP_RUN_WORKLOAD_AS_ROOT":
		return true
	default:
		return false
	}
}

// MergeChildEnv constructs the complete env slice for child processes, layering
// sanitized process env -> persistent $HOME defaults -> caller overrides while
// keeping PATH anchored with $HOME user-space bins first and stripping launcher
// control secrets.
func MergeChildEnv(homeDir string, overrides map[string]string) []string {
	merged := make(map[string]string, 64)
	for _, pair := range os.Environ() {
		if idx := strings.IndexByte(pair, '='); idx > 0 {
			key := pair[:idx]
			if isLauncherControlEnvKey(key) {
				continue
			}
			merged[key] = pair[idx+1:]
		}
	}
	persistent := PersistentHomeEnv(homeDir)
	for k, v := range persistent {
		merged[k] = v
	}
	if _, _, uname, ok := lookupWorkloadUserCredential(); ok {
		merged["USER"] = uname
		merged["LOGNAME"] = uname
	}
	for k, v := range overrides {
		if k == "" || strings.ContainsRune(k, 0) || strings.ContainsRune(v, 0) {
			continue
		}
		if isLauncherControlEnvKey(k) {
			continue
		}
		if k == "PATH" && v != "" {
			merged[k] = persistent["PATH"] + string(os.PathListSeparator) + v
			continue
		}
		merged[k] = v
	}
	out := make([]string, 0, len(merged))
	for k, v := range merged {
		out = append(out, k+"="+v)
	}
	return out
}
