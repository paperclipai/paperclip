package launcher

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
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
// created/extracted entry strictly confined within homeDir via os.Lchown (which
// never follows leaf symlinks). It never walks subdirectories or paths outside homeDir.
func chownConfinedEntryForWorkloadUser(homeDir, targetPath string) {
	uid, gid, _, ok := lookupWorkloadUserCredential()
	if !ok {
		return
	}
	cleanHome := filepath.Clean(homeDir)
	cleanTarget := filepath.Clean(targetPath)
	if cleanTarget == cleanHome {
		if confined, err := ConfinePath(cleanHome, cleanHome); err == nil {
			_ = os.Lchown(confined, int(uid), int(gid))
		}
		return
	}
	if confined, err := confineLeafEntryInRoot(cleanHome, cleanTarget); err == nil {
		_ = os.Lchown(confined, int(uid), int(gid))
	}
}

// mkdirAllOwnedInHome safely creates missing directories strictly inside homeDir
// component-by-component using os.Lstat + single-level os.Mkdir (never os.MkdirAll).
// Any symlink or non-directory ancestor inside homeDir is rejected fail-closed,
// and paths outside homeDir are rejected with a confinement error.
func mkdirAllOwnedInHome(homeDir, dirPath string, perm os.FileMode) error {
	cleanHome := filepath.Clean(homeDir)
	if !filepath.IsAbs(cleanHome) {
		return fmt.Errorf("homeDir must be absolute: %s", homeDir)
	}

	homeSt, err := os.Lstat(cleanHome)
	if os.IsNotExist(err) {
		if parent := filepath.Dir(cleanHome); parent != cleanHome {
			_ = os.MkdirAll(parent, 0o755)
		}
		if mkErr := os.Mkdir(cleanHome, perm); mkErr != nil && !os.IsExist(mkErr) {
			return mkErr
		}
		homeSt, err = os.Lstat(cleanHome)
	}
	if err != nil {
		return err
	}
	if homeSt.Mode()&os.ModeSymlink != 0 || !homeSt.IsDir() {
		return fmt.Errorf("refusing symlink or non-directory home root %q", cleanHome)
	}

	cleanTarget, err := ConfinePath(cleanHome, dirPath)
	if err != nil {
		return err
	}
	rel, relErr := filepath.Rel(cleanHome, cleanTarget)
	if relErr != nil || rel == "." || rel == "" {
		return nil
	}

	cur := cleanHome
	for _, seg := range strings.Split(rel, string(os.PathSeparator)) {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		st, statErr := os.Lstat(cur)
		if statErr == nil {
			if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
				return fmt.Errorf("refusing to traverse symlink or non-directory in home path %q", cur)
			}
			continue
		}
		if !os.IsNotExist(statErr) {
			return statErr
		}
		if mkErr := os.Mkdir(cur, perm); mkErr != nil {
			if os.IsExist(mkErr) {
				st2, err2 := os.Lstat(cur)
				if err2 != nil {
					return err2
				}
				if st2.Mode()&os.ModeSymlink != 0 || !st2.IsDir() {
					return fmt.Errorf("refusing to traverse symlink or non-directory in home path %q", cur)
				}
				continue
			}
			return mkErr
		}
		chownConfinedEntryForWorkloadUser(cleanHome, cur)
	}
	return nil
}

// writeManagedHomeFileNoFollow atomically writes a regular file strictly inside
// homeDir without ever following a symlinked ancestor or symlinked leaf target.
func writeManagedHomeFileNoFollow(homeDir, filePath string, data []byte, perm os.FileMode) error {
	cleanHome := filepath.Clean(homeDir)
	cleanFile, err := ConfinePath(cleanHome, filePath)
	if err != nil {
		return err
	}
	if cleanFile == cleanHome {
		return fmt.Errorf("refusing to overwrite home directory %q with file", cleanHome)
	}
	parentDir := filepath.Dir(cleanFile)
	if err := mkdirAllOwnedInHome(cleanHome, parentDir, 0o755); err != nil {
		return err
	}

	if st, statErr := os.Lstat(cleanFile); statErr == nil {
		if st.Mode()&os.ModeSymlink != 0 || st.IsDir() {
			return fmt.Errorf("refusing to overwrite symlink or directory at %q", cleanFile)
		}
	} else if !os.IsNotExist(statErr) {
		return statErr
	}

	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return err
	}
	tmpPath := filepath.Join(parentDir, ".paperclip-tmp-"+hex.EncodeToString(rnd[:]))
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
	chownConfinedEntryForWorkloadUser(cleanHome, tmpPath)

	if st, statErr := os.Lstat(cleanFile); statErr == nil {
		if st.Mode()&os.ModeSymlink != 0 || st.IsDir() {
			return fmt.Errorf("refusing to overwrite symlink or directory at %q", cleanFile)
		}
	} else if !os.IsNotExist(statErr) {
		return statErr
	}

	if err := os.Rename(tmpPath, cleanFile); err != nil {
		return err
	}
	cleanup = false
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

// EnsurePersistentHomeDirs creates the standard user-space directories and
// package-manager config files under $HOME using strict Lstat / O_NOFOLLOW
// checks so pre-planted symlinks inside a persistent volume are never followed.
func EnsurePersistentHomeDirs(homeDir string) error {
	cleanHome := filepath.Clean(homeDir)
	if err := mkdirAllOwnedInHome(cleanHome, cleanHome, 0o755); err != nil {
		return err
	}
	chownConfinedEntryForWorkloadUser(cleanHome, cleanHome)

	var errs []error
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
			errs = append(errs, err)
		}
	}

	managedConfigs := []struct {
		path    string
		content string
	}{
		{
			path:    filepath.Join(cleanHome, ".npmrc"),
			content: "prefix=" + filepath.Join(cleanHome, ".npm-global") + "\n",
		},
		{
			path:    filepath.Join(cleanHome, ".config", "pip", "pip.conf"),
			content: "[global]\nuser = true\n",
		},
	}
	for _, cfg := range managedConfigs {
		st, statErr := os.Lstat(cfg.path)
		if statErr == nil {
			if st.Mode()&os.ModeSymlink != 0 || st.IsDir() {
				errs = append(errs, fmt.Errorf("refusing symlink or directory at managed config %q", cfg.path))
			}
			continue
		}
		if !os.IsNotExist(statErr) {
			errs = append(errs, statErr)
			continue
		}
		if err := writeManagedHomeFileNoFollow(cleanHome, cfg.path, []byte(cfg.content), 0o644); err != nil {
			errs = append(errs, err)
		}
	}

	return errors.Join(errs...)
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
