package launcher

import (
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
)

const trustedSystemPathEnv = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

var trustedSystemBinDirs = []string{
	"/usr/bin",
	"/usr/local/bin",
	"/bin",
	"/opt/homebrew/bin",
}

// resolveTrustedSystemBinary locates a system executable strictly inside fixed
// root-owned system directories without ever consulting PATH or $HOME.
func resolveTrustedSystemBinary(name string) (string, bool) {
	if name == "" || strings.ContainsRune(name, '/') || strings.ContainsRune(name, 0) {
		return "", false
	}
	for _, dir := range trustedSystemBinDirs {
		candidate := filepath.Join(dir, name)
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate, true
		}
	}
	return "", false
}

func resolveTrustedZstdBinary() (string, bool) {
	return resolveTrustedSystemBinary("zstd")
}

func resolveTrustedTarBinary() (string, bool) {
	return resolveTrustedSystemBinary("tar")
}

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

// chownConfinedEntryForWorkloadUser transfers ownership of a single newly
// created/extracted entry strictly confined within homeDir. It never walks
// subdirectories and never touches paths outside homeDir.
func chownConfinedEntryForWorkloadUser(homeDir, targetPath string) {
	uid, gid, _, ok := lookupWorkloadUserCredential()
	if !ok {
		return
	}
	confined, err := ConfinePath(homeDir, targetPath)
	if err != nil {
		return
	}
	_ = os.Lchown(confined, int(uid), int(gid))
}

// mkdirAllOwnedInHome creates missing directories along dirPath. For segments
// confined inside homeDir, only newly created directories are Lchown'd to the
// workload user; existing directories and paths outside homeDir (such as /tmp)
// are never recursively scanned or re-owned.
func mkdirAllOwnedInHome(homeDir, dirPath string, perm os.FileMode) error {
	confined, err := ConfinePath(homeDir, dirPath)
	if err != nil {
		return os.MkdirAll(dirPath, perm)
	}
	cleanHome := filepath.Clean(homeDir)
	if err := os.MkdirAll(cleanHome, perm); err != nil {
		return err
	}
	rel, relErr := filepath.Rel(cleanHome, confined)
	if relErr != nil || rel == "." || rel == "" {
		return nil
	}
	cur := cleanHome
	for _, seg := range strings.Split(rel, string(os.PathSeparator)) {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		if _, statErr := os.Lstat(cur); os.IsNotExist(statErr) {
			if mkErr := os.Mkdir(cur, perm); mkErr != nil && !os.IsExist(mkErr) {
				return mkErr
			}
			chownConfinedEntryForWorkloadUser(cleanHome, cur)
		}
	}
	return nil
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
	cleanHome := filepath.Clean(homeDir)
	if err := os.MkdirAll(cleanHome, 0o755); err != nil {
		return err
	}
	chownConfinedEntryForWorkloadUser(cleanHome, cleanHome)

	dirs := []string{
		filepath.Join(cleanHome, ".local", "bin"),
		filepath.Join(cleanHome, ".local", "share", "uv", "tools"),
		filepath.Join(cleanHome, ".local", "share", "mise"),
		filepath.Join(cleanHome, ".cache", "uv"),
		filepath.Join(cleanHome, ".config", "pip"),
		filepath.Join(cleanHome, ".npm-global", "bin"),
		filepath.Join(cleanHome, ".cargo", "bin"),
		filepath.Join(cleanHome, ".go", "bin"),
		filepath.Join(cleanHome, "workspaces"),
		filepath.Join(cleanHome, ".paperclip"),
	}
	for _, dir := range dirs {
		if err := mkdirAllOwnedInHome(cleanHome, dir, 0o755); err != nil {
			return err
		}
		chownConfinedEntryForWorkloadUser(cleanHome, dir)
	}
	// Ensure top-level persistent directories also belong to the workload user on fresh root volumes.
	for _, topDir := range []string{
		".local",
		filepath.Join(".local", "share"),
		".cache",
		".config",
		".npm-global",
		".cargo",
		".go",
		"workspaces",
		".paperclip",
	} {
		chownConfinedEntryForWorkloadUser(cleanHome, filepath.Join(cleanHome, topDir))
	}
	npmrcPath := filepath.Join(cleanHome, ".npmrc")
	if _, err := os.Stat(npmrcPath); os.IsNotExist(err) {
		if writeErr := os.WriteFile(npmrcPath, []byte("prefix="+filepath.Join(cleanHome, ".npm-global")+"\n"), 0o644); writeErr == nil {
			chownConfinedEntryForWorkloadUser(cleanHome, npmrcPath)
		}
	}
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
