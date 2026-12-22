use std::cell::Cell;
use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::os::fd::AsRawFd;

#[cfg(target_os = "macos")]
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt, PermissionsExt};

#[cfg(target_os = "macos")]
use uuid::Uuid;

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::bounded_json::{read_bounded_json_line, BoundedJsonLine};
use crate::local_runner::LocalRunnerError;

const PROCESS_OUTPUT_QUEUE_CAPACITY: usize = 256;
/// How long, after the shutdown grace, teardown keeps sending KILL to the
/// processes a supervised process started before it reports them as alive.
#[cfg(any(target_os = "linux", target_os = "macos"))]
const LINEAGE_KILL_PROOF_WINDOW: Duration = Duration::from_secs(5);
const VERIFIED_RUNTIME_EXECUTABLE_ENV: &str = "PAPERCLIP_VERIFIED_RUNTIME_EXECUTABLE";
const TRUSTED_LAUNCH_ROOT_ENV: &str = "PAPERCLIP_TRUSTED_LAUNCH_ROOT";
const VERIFIED_COMMONJS_ARTIFACT_LOADER: &str = r#"const fs=require("node:fs");const Module=require("node:module");const filename=process.argv[1];const source=fs.readFileSync(filename,"utf8").replace(/^#![^\r\n]*(?:\r?\n|$)/,"");const artifact=new Module(filename);artifact.filename=filename;artifact.paths=[];artifact._compile(source,filename);"#;

pub(crate) fn is_node_interpreter(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| matches!(name, "node" | "nodejs" | "node.exe"))
}

#[derive(Clone, Debug)]
pub struct VerifiedProcessArtifact {
    display_path: PathBuf,
    file: Arc<File>,
    #[cfg(target_os = "macos")]
    executable: Option<Arc<NamedExecutableSnapshot>>,
}

impl VerifiedProcessArtifact {
    pub fn snapshot_verified(
        display_path: PathBuf,
        mut file: File,
        expected_sha256: &str,
    ) -> Result<Self, LocalRunnerError> {
        file.seek(SeekFrom::Start(0)).map_err(|error| {
            LocalRunnerError::invalid(format!(
                "failed to rewind verified process artifact {}: {error}",
                display_path.display()
            ))
        })?;
        #[cfg(target_os = "linux")]
        let file = sealed_snapshot(&display_path, &mut file, expected_sha256)?;
        #[cfg(target_os = "macos")]
        let file = unlinked_snapshot(&display_path, &mut file, expected_sha256)?;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        return Err(LocalRunnerError::invalid(
            "verified process snapshots are supported only on Linux and macOS",
        ));
        Ok(Self {
            display_path,
            file: Arc::new(file),
            #[cfg(target_os = "macos")]
            executable: None,
        })
    }

    /// Executable snapshots need a named image on Darwin. Construct that image
    /// once, beside the source runtime for loader-relative shared libraries.
    pub fn snapshot_verified_executable(
        display_path: PathBuf,
        file: File,
        expected_sha256: &str,
    ) -> Result<Self, LocalRunnerError> {
        #[cfg(target_os = "macos")]
        {
            let mut file = file;
            file.seek(SeekFrom::Start(0))
                .map_err(|error| snapshot_error(&display_path, error))?;
            let executable = Arc::new(NamedExecutableSnapshot::create(
                &display_path,
                &mut file,
                expected_sha256,
            )?);
            Ok(Self {
                display_path,
                file: executable.file.clone(),
                executable: Some(executable),
            })
        }
        #[cfg(not(target_os = "macos"))]
        Self::snapshot_verified(display_path, file, expected_sha256)
    }

    /// Hold a launch artifact open in place instead of snapshotting it.
    ///
    /// Only `qualified_launch` calls this, and only after the trusted launch
    /// root proved that this open descriptor itself lies on an immutable
    /// mount under that root. The process then executes this descriptor
    /// through `/proc/self/fd/N`, so a later path swap cannot change what
    /// runs and nested launches reopen the same file.
    #[cfg(target_os = "linux")]
    pub(crate) fn in_place_on_trusted_root(display_path: PathBuf, file: File) -> Self {
        Self {
            display_path,
            file: Arc::new(file),
        }
    }

    #[cfg(test)]
    pub(crate) fn held_file(&self) -> &File {
        &self.file
    }
}

#[cfg(target_os = "macos")]
#[derive(Debug)]
struct NamedExecutablePath {
    parent: File,
    path: PathBuf,
    basename: std::ffi::OsString,
    device: u64,
    inode: u64,
}

#[cfg(target_os = "macos")]
impl NamedExecutablePath {
    fn open_image(&self) -> Result<File, LocalRunnerError> {
        use rustix::fs::{openat, Mode, OFlags};
        let fd = openat(
            &self.parent,
            &self.basename,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(|error| snapshot_error(&self.path, error))?;
        Ok(File::from(fd))
    }

    fn validate(&self) -> Result<File, LocalRunnerError> {
        let parent_path = self.path.parent().expect("named image has a parent");
        let visible_parent =
            fs::symlink_metadata(parent_path).map_err(|error| snapshot_error(&self.path, error))?;
        let held_parent = self
            .parent
            .metadata()
            .map_err(|error| snapshot_error(&self.path, error))?;
        if !visible_parent.is_dir()
            || visible_parent.dev() != held_parent.dev()
            || visible_parent.ino() != held_parent.ino()
            || visible_parent.permissions().mode() & 0o022 != 0
        {
            return Err(snapshot_error(&self.path, "executable parent changed"));
        }
        let image = self.open_image()?;
        let metadata = image
            .metadata()
            .map_err(|error| snapshot_error(&self.path, error))?;
        if !metadata.is_file()
            || metadata.dev() != self.device
            || metadata.ino() != self.inode
            || metadata.permissions().mode() & 0o777 != 0o500
        {
            return Err(snapshot_error(&self.path, "executable image changed"));
        }
        Ok(image)
    }
}

#[cfg(target_os = "macos")]
impl Drop for NamedExecutablePath {
    fn drop(&mut self) {
        // Resolve relative to the retained directory, never through a replaced
        // parent pathname. A substituted image does not belong to this guard.
        if let Ok(file) = self.open_image() {
            if let Ok(metadata) = file.metadata() {
                if metadata.is_file()
                    && metadata.dev() == self.device
                    && metadata.ino() == self.inode
                {
                    let _ = rustix::fs::unlinkat(
                        &self.parent,
                        &self.basename,
                        rustix::fs::AtFlags::empty(),
                    );
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
#[derive(Debug)]
struct NamedExecutableSnapshot {
    image: NamedExecutablePath,
    file: Arc<File>,
    expected_sha256: String,
    expected_len: u64,
}

#[cfg(target_os = "macos")]
impl NamedExecutableSnapshot {
    fn create(
        display_path: &Path,
        source: &mut File,
        expected_sha256: &str,
    ) -> Result<Self, LocalRunnerError> {
        use rustix::fs::{open, openat, Mode, OFlags};
        let parent_path = display_path
            .parent()
            .ok_or_else(|| snapshot_error(display_path, "executable has no parent"))?;
        let parent = File::from(
            open(
                parent_path,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .map_err(|error| snapshot_error(display_path, error))?,
        );
        let parent_metadata = parent
            .metadata()
            .map_err(|error| snapshot_error(display_path, error))?;
        if parent_metadata.permissions().mode() & 0o022 != 0 {
            return Err(snapshot_error(
                display_path,
                "executable parent is group- or world-writable",
            ));
        }
        let basename = std::ffi::OsString::from(format!(
            ".paperclip-verified-executable-{}",
            Uuid::new_v4().simple()
        ));
        let path = parent_path.join(&basename);
        let mut writable = File::from(
            openat(
                &parent,
                &basename,
                OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::RUSR | Mode::WUSR | Mode::XUSR,
            )
            .map_err(|error| snapshot_error(display_path, error))?,
        );
        // If fstat itself fails, ownership cannot be proven. Fail closed and
        // leave the randomized entry rather than unlink a possibly substituted
        // name without its inode identity.
        let metadata = writable
            .metadata()
            .map_err(|error| snapshot_error(display_path, error))?;
        let image = NamedExecutablePath {
            parent,
            path,
            basename,
            device: metadata.dev(),
            inode: metadata.ino(),
        };
        copy_verified(source, &mut writable, display_path, expected_sha256)?;
        writable
            .sync_all()
            .map_err(|error| snapshot_error(display_path, error))?;
        rustix::fs::fchmod(&writable, Mode::RUSR | Mode::XUSR)
            .map_err(|error| snapshot_error(display_path, error))?;
        let file = Arc::new(image.validate()?);
        drop(writable);
        let expected_len = file
            .metadata()
            .map_err(|error| snapshot_error(display_path, error))?
            .len();
        Ok(Self {
            image,
            file,
            expected_sha256: expected_sha256.to_owned(),
            expected_len,
        })
    }

    fn validate_before_spawn(&self) -> Result<(), LocalRunnerError> {
        self.image.validate()?;
        let before = self
            .file
            .metadata()
            .map_err(|error| snapshot_error(&self.image.path, error))?;
        if before.len() != self.expected_len {
            return Err(snapshot_error(
                &self.image.path,
                "executable length changed",
            ));
        }
        let mut digest = Sha256::new();
        let mut buffer = [0_u8; 64 * 1024];
        let mut offset = 0;
        while offset < self.expected_len {
            let remaining = (self.expected_len - offset).min(buffer.len() as u64) as usize;
            let count = self
                .file
                .read_at(&mut buffer[..remaining], offset)
                .map_err(|error| snapshot_error(&self.image.path, error))?;
            if count == 0 {
                break;
            }
            digest.update(&buffer[..count]);
            offset += count as u64;
        }
        let after = self
            .file
            .metadata()
            .map_err(|error| snapshot_error(&self.image.path, error))?;
        if format!("sha256:{:x}", digest.finalize()) != self.expected_sha256
            || before.len() != after.len()
            || offset != after.len()
            || before.mtime() != after.mtime()
            || before.mtime_nsec() != after.mtime_nsec()
            || before.ctime() != after.ctime()
            || before.ctime_nsec() != after.ctime_nsec()
        {
            return Err(snapshot_error(
                &self.image.path,
                "executable digest or metadata changed",
            ));
        }
        self.image.validate()?;
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn sealed_snapshot(
    display_path: &Path,
    source: &mut File,
    expected_sha256: &str,
) -> Result<File, LocalRunnerError> {
    use rustix::fs::{MemfdFlags, Mode, SealFlags};

    let flags = MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING | MemfdFlags::EXEC;
    let fd = match rustix::fs::memfd_create("paperclip-verified-launch", flags) {
        Ok(fd) => fd,
        Err(rustix::io::Errno::INVAL) => rustix::fs::memfd_create(
            "paperclip-verified-launch",
            MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
        )
        .map_err(|error| snapshot_error(display_path, error))?,
        Err(error) => return Err(snapshot_error(display_path, error)),
    };
    let mut snapshot = File::from(fd);
    copy_verified(source, &mut snapshot, display_path, expected_sha256)?;
    snapshot
        .flush()
        .map_err(|error| snapshot_error(display_path, error))?;
    rustix::fs::fchmod(&snapshot, Mode::RUSR | Mode::XUSR)
        .map_err(|error| snapshot_error(display_path, error))?;
    rustix::fs::fcntl_add_seals(
        &snapshot,
        SealFlags::WRITE | SealFlags::GROW | SealFlags::SHRINK | SealFlags::SEAL,
    )
    .map_err(|error| snapshot_error(display_path, error))?;
    snapshot
        .seek(SeekFrom::Start(0))
        .map_err(|error| snapshot_error(display_path, error))?;
    Ok(snapshot)
}

#[cfg(target_os = "macos")]
fn unlinked_snapshot(
    display_path: &Path,
    source: &mut File,
    expected_sha256: &str,
) -> Result<File, LocalRunnerError> {
    let temporary_path = std::env::temp_dir().join(format!(
        ".paperclip-verified-launch-{}",
        Uuid::new_v4().simple()
    ));
    let mut writable = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(&temporary_path)
        .map_err(|error| snapshot_error(display_path, error))?;
    let result = (|| {
        copy_verified(source, &mut writable, display_path, expected_sha256)?;
        writable
            .sync_all()
            .map_err(|error| snapshot_error(display_path, error))?;
        fs::set_permissions(&temporary_path, fs::Permissions::from_mode(0o500))
            .map_err(|error| snapshot_error(display_path, error))?;
        let snapshot =
            File::open(&temporary_path).map_err(|error| snapshot_error(display_path, error))?;
        let written = writable
            .metadata()
            .map_err(|error| snapshot_error(display_path, error))?;
        let opened = snapshot
            .metadata()
            .map_err(|error| snapshot_error(display_path, error))?;
        if written.dev() != opened.dev() || written.ino() != opened.ino() {
            return Err(LocalRunnerError::invalid(format!(
                "verified process snapshot {} changed while it was reopened",
                display_path.display()
            )));
        }
        fs::remove_file(&temporary_path).map_err(|error| snapshot_error(display_path, error))?;
        drop(writable);
        Ok(snapshot)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary_path);
    }
    result
}

fn copy_verified(
    source: &mut File,
    destination: &mut File,
    display_path: &Path,
    expected_sha256: &str,
) -> Result<(), LocalRunnerError> {
    let preallocated = source
        .metadata()
        .ok()
        .map(|metadata| metadata.len())
        .filter(|len| *len > 0);
    if let Some(len) = preallocated {
        let _ = destination.set_len(len);
    }
    let mut digest = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    let mut copied: u64 = 0;
    loop {
        let count = source
            .read(&mut buffer)
            .map_err(|error| snapshot_error(display_path, error))?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
        destination
            .write_all(&buffer[..count])
            .map_err(|error| snapshot_error(display_path, error))?;
        copied = copied.saturating_add(count as u64);
    }
    if preallocated.is_some_and(|len| len != copied) {
        destination
            .set_len(copied)
            .map_err(|error| snapshot_error(display_path, error))?;
    }
    let actual = format!("sha256:{:x}", digest.finalize());
    if actual != expected_sha256 {
        return Err(LocalRunnerError::invalid(format!(
            "verified process artifact digest mismatch for {}",
            display_path.display()
        )));
    }
    Ok(())
}

fn snapshot_error(display_path: &Path, error: impl std::fmt::Display) -> LocalRunnerError {
    LocalRunnerError::invalid(format!(
        "failed to create immutable process snapshot for {}: {error}",
        display_path.display()
    ))
}

#[derive(Clone, Debug)]
pub enum VerifiedProcessArgument {
    Literal(String),
    Artifact(VerifiedProcessArtifact),
    CommonJsArtifact(VerifiedProcessArtifact),
    ExecutableArtifact(VerifiedProcessArtifact),
}

#[derive(Clone, Debug)]
pub struct VerifiedProcessLaunch {
    program: VerifiedProcessArtifact,
    args: Vec<VerifiedProcessArgument>,
    inherit_runtime_executable: bool,
}

impl VerifiedProcessLaunch {
    pub fn new(program: VerifiedProcessArtifact, args: Vec<VerifiedProcessArgument>) -> Self {
        Self {
            program,
            args,
            inherit_runtime_executable: false,
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(crate) fn spawn_stdio(
        &self,
        environment: &std::collections::BTreeMap<String, String>,
    ) -> Result<Child, LocalRunnerError> {
        let inherited = self.inherited_command()?;
        let child = Command::new(&inherited.program)
            .args(&inherited.args)
            .env_clear()
            .envs(environment)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|_| LocalRunnerError::invalid("failed to spawn verified stdio MCP server"))?;
        crate::oom_score::release_supervised_process(child.id());
        Ok(child)
    }

    pub fn with_inherited_runtime_executable(mut self) -> Self {
        self.inherit_runtime_executable = true;
        self
    }

    #[cfg(test)]
    pub(crate) fn arguments(&self) -> &[VerifiedProcessArgument] {
        &self.args
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    fn inherited_command(&self) -> Result<InheritedCommand, LocalRunnerError> {
        let mut inherited = Vec::with_capacity(self.args.len() + 1);
        #[cfg(target_os = "linux")]
        let (program_fd, program) = inherited_artifact(&self.program)?;
        #[cfg(target_os = "linux")]
        inherited.push(program_fd);
        #[cfg(target_os = "macos")]
        let named_executable = self.program.executable.clone();
        #[cfg(target_os = "macos")]
        let mut temporary_executables = Vec::new();
        #[cfg(target_os = "macos")]
        let program = if let Some(executable) = &named_executable {
            executable.image.path.clone()
        } else {
            let snapshot = materialize_executable(&self.program)?;
            let path = snapshot.path.clone();
            temporary_executables.push(snapshot);
            path
        };
        let mut args = Vec::with_capacity(self.args.len());
        for argument in &self.args {
            match argument {
                VerifiedProcessArgument::Literal(value) => args.push(value.clone()),
                VerifiedProcessArgument::Artifact(artifact) => {
                    let (fd, path) = inherited_artifact(artifact)?;
                    inherited.push(fd);
                    args.push(path.to_string_lossy().into_owned());
                }
                VerifiedProcessArgument::CommonJsArtifact(artifact) => {
                    let (fd, path) = inherited_artifact(artifact)?;
                    inherited.push(fd);
                    args.push("--eval".to_owned());
                    args.push(VERIFIED_COMMONJS_ARTIFACT_LOADER.to_owned());
                    args.push(path.to_string_lossy().into_owned());
                }
                VerifiedProcessArgument::ExecutableArtifact(artifact) => {
                    #[cfg(target_os = "linux")]
                    {
                        let (fd, path) = inherited_artifact(artifact)?;
                        inherited.push(fd);
                        args.push(path.to_string_lossy().into_owned());
                    }
                    #[cfg(target_os = "macos")]
                    {
                        let executable = materialize_bound_executable(artifact)?;
                        args.push(executable.path.to_string_lossy().into_owned());
                        temporary_executables.push(executable);
                    }
                }
            }
        }
        #[cfg(target_os = "macos")]
        if let Some(executable) = &named_executable {
            executable.validate_before_spawn()?;
        }
        Ok(InheritedCommand {
            program,
            args,
            _inherited: inherited,
            #[cfg(target_os = "macos")]
            temporary_executables,
            #[cfg(target_os = "macos")]
            named_executable,
        })
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
struct InheritedCommand {
    program: PathBuf,
    args: Vec<String>,
    _inherited: Vec<rustix::fd::OwnedFd>,
    #[cfg(target_os = "macos")]
    temporary_executables: Vec<TemporaryExecutable>,
    #[cfg(target_os = "macos")]
    named_executable: Option<Arc<NamedExecutableSnapshot>>,
}

#[cfg(target_os = "macos")]
struct TemporaryExecutable {
    path: PathBuf,
    cleanup_directory: Option<PathBuf>,
    _file: File,
}

#[cfg(target_os = "macos")]
impl Drop for TemporaryExecutable {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
        if let Some(directory) = &self.cleanup_directory {
            let _ = fs::remove_dir(directory);
        }
    }
}

#[cfg(target_os = "macos")]
fn verified_executable_parent(
    artifact: &VerifiedProcessArtifact,
) -> Result<&Path, LocalRunnerError> {
    let directory = artifact.display_path.parent().ok_or_else(|| {
        LocalRunnerError::invalid(format!(
            "verified process artifact {} has no parent directory",
            artifact.display_path.display()
        ))
    })?;
    let directory_metadata = fs::symlink_metadata(directory)
        .map_err(|error| snapshot_error(&artifact.display_path, error))?;
    if !directory_metadata.is_dir() || directory_metadata.permissions().mode() & 0o022 != 0 {
        return Err(LocalRunnerError::invalid(format!(
            "verified process artifact directory {} must be a directory that is not group- or world-writable",
            directory.display()
        )));
    }
    Ok(directory)
}

#[cfg(target_os = "macos")]
fn materialize_executable_at(
    artifact: &VerifiedProcessArtifact,
    path: PathBuf,
    cleanup_directory: Option<PathBuf>,
) -> Result<TemporaryExecutable, LocalRunnerError> {
    let mut writable = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o700)
        .open(&path)
        .map_err(|error| snapshot_error(&artifact.display_path, error))?;
    let result = (|| {
        let length = artifact
            .file
            .metadata()
            .map_err(|error| snapshot_error(&artifact.display_path, error))?
            .len();
        let mut offset = 0_u64;
        let mut buffer = [0_u8; 64 * 1024];
        while offset < length {
            let count = artifact
                .file
                .read_at(&mut buffer, offset)
                .map_err(|error| snapshot_error(&artifact.display_path, error))?;
            if count == 0 {
                return Err(LocalRunnerError::invalid(format!(
                    "immutable process snapshot for {} ended unexpectedly",
                    artifact.display_path.display()
                )));
            }
            writable
                .write_all(&buffer[..count])
                .map_err(|error| snapshot_error(&artifact.display_path, error))?;
            offset += count as u64;
        }
        writable
            .sync_all()
            .map_err(|error| snapshot_error(&artifact.display_path, error))?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o500))
            .map_err(|error| snapshot_error(&artifact.display_path, error))?;
        let file =
            File::open(&path).map_err(|error| snapshot_error(&artifact.display_path, error))?;
        let written = writable
            .metadata()
            .map_err(|error| snapshot_error(&artifact.display_path, error))?;
        let opened = file
            .metadata()
            .map_err(|error| snapshot_error(&artifact.display_path, error))?;
        if written.dev() != opened.dev() || written.ino() != opened.ino() {
            return Err(LocalRunnerError::invalid(format!(
                "private executable snapshot {} changed while it was reopened",
                artifact.display_path.display()
            )));
        }
        drop(writable);
        Ok(TemporaryExecutable {
            path: path.clone(),
            cleanup_directory,
            _file: file,
        })
    })();
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}

#[cfg(target_os = "macos")]
fn materialize_executable(
    artifact: &VerifiedProcessArtifact,
) -> Result<TemporaryExecutable, LocalRunnerError> {
    let directory = verified_executable_parent(artifact)?;
    let path = directory.join(format!(
        ".paperclip-verified-executable-{}",
        Uuid::new_v4().simple()
    ));
    materialize_executable_at(artifact, path, None)
}

#[cfg(target_os = "macos")]
fn materialize_bound_executable(
    artifact: &VerifiedProcessArtifact,
) -> Result<TemporaryExecutable, LocalRunnerError> {
    let parent = verified_executable_parent(artifact)?;
    let directory = parent.join(format!(
        ".paperclip-verified-executable-{}",
        Uuid::new_v4().simple()
    ));
    fs::create_dir(&directory).map_err(|error| snapshot_error(&artifact.display_path, error))?;
    if let Err(error) = fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)) {
        let _ = fs::remove_dir(&directory);
        return Err(snapshot_error(&artifact.display_path, error));
    }
    let result =
        materialize_executable_at(artifact, directory.join("launch"), Some(directory.clone()));
    if result.is_err() {
        let _ = fs::remove_dir(directory);
    }
    result
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn inherited_artifact(
    artifact: &VerifiedProcessArtifact,
) -> Result<(rustix::fd::OwnedFd, PathBuf), LocalRunnerError> {
    let fd = rustix::io::dup(&*artifact.file).map_err(|error| {
        LocalRunnerError::invalid(format!(
            "failed to inherit verified process artifact {}: {error}",
            artifact.display_path.display()
        ))
    })?;
    let mut flags = rustix::io::fcntl_getfd(&fd).map_err(|error| {
        LocalRunnerError::invalid(format!(
            "failed to inspect inherited process artifact {}: {error}",
            artifact.display_path.display()
        ))
    })?;
    flags.remove(rustix::io::FdFlags::CLOEXEC);
    rustix::io::fcntl_setfd(&fd, flags).map_err(|error| {
        LocalRunnerError::invalid(format!(
            "failed to inherit process artifact {} across exec: {error}",
            artifact.display_path.display()
        ))
    })?;
    #[cfg(target_os = "linux")]
    let path = PathBuf::from(format!("/proc/self/fd/{}", fd.as_raw_fd()));
    #[cfg(target_os = "macos")]
    let path = PathBuf::from(format!("/dev/fd/{}", fd.as_raw_fd()));
    Ok((fd, path))
}

pub(crate) enum ProcessOutput {
    Stdout(String),
    Stderr(String),
    StdoutError(String),
    StdoutClosed,
    StderrClosed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OversizedStdoutPolicy {
    Fail,
    BoundJsonStrings { retained_string_bytes: usize },
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum BoundedLine {
    Line(String),
    TooLong,
    Eof,
}

pub(crate) fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<BoundedLine> {
    let max_bytes = max_bytes.max(1);
    let mut bytes = Vec::with_capacity(max_bytes.min(8 * 1024));
    let mut too_long = false;

    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            if too_long {
                return Ok(BoundedLine::TooLong);
            }
            if bytes.is_empty() {
                return Ok(BoundedLine::Eof);
            }
            return String::from_utf8(bytes)
                .map(BoundedLine::Line)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error));
        }

        let newline = buffer.iter().position(|byte| *byte == b'\n');
        let content_len = newline.unwrap_or(buffer.len());
        if !too_long {
            let remaining = max_bytes.saturating_sub(bytes.len());
            let copy_len = remaining.min(content_len);
            bytes.extend_from_slice(&buffer[..copy_len]);
            if content_len > remaining {
                too_long = true;
                bytes.clear();
            }
        }
        let consumed = newline.map_or(buffer.len(), |index| index + 1);
        reader.consume(consumed);

        if newline.is_some() {
            if too_long {
                return Ok(BoundedLine::TooLong);
            }
            if bytes.last() == Some(&b'\r') {
                bytes.pop();
            }
            return String::from_utf8(bytes)
                .map(BoundedLine::Line)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error));
        }
    }
}

fn forward_bounded_output<R: io::Read + Send + 'static>(
    reader: R,
    sender: SyncSender<ProcessOutput>,
    stdout: bool,
    max_line_bytes: usize,
    oversized_stdout_policy: OversizedStdoutPolicy,
) {
    thread::spawn(move || {
        let mut reader = BufReader::new(reader);
        loop {
            if stdout {
                if let OversizedStdoutPolicy::BoundJsonStrings {
                    retained_string_bytes,
                } = oversized_stdout_policy
                {
                    match read_bounded_json_line(&mut reader, max_line_bytes, retained_string_bytes)
                    {
                        Ok(BoundedJsonLine::Line(line)) => {
                            if sender.send(ProcessOutput::Stdout(line)).is_err() {
                                return;
                            }
                            continue;
                        }
                        Ok(BoundedJsonLine::Rewritten {
                            line,
                            removed_bytes,
                            truncated_strings,
                        }) => {
                            let diagnostic = format!(
                                "[harness stdout frame exceeded {max_line_bytes} bytes; truncated {removed_bytes} bytes across {truncated_strings} JSON string values]"
                            );
                            if sender.send(ProcessOutput::Stderr(diagnostic)).is_err()
                                || sender.send(ProcessOutput::Stdout(line)).is_err()
                            {
                                return;
                            }
                            continue;
                        }
                        Ok(BoundedJsonLine::TooLong) => {
                            let _ = sender.send(ProcessOutput::StdoutError(format!(
                                "harness stdout frame exceeded {max_line_bytes} bytes"
                            )));
                            return;
                        }
                        Ok(BoundedJsonLine::Eof) => break,
                        Err(error) => {
                            let _ = sender.send(ProcessOutput::StdoutError(format!(
                                "failed to read harness stdout: {error}"
                            )));
                            return;
                        }
                    }
                }
            }
            let output = match read_bounded_line(&mut reader, max_line_bytes) {
                Ok(BoundedLine::Line(line)) if stdout => ProcessOutput::Stdout(line),
                Ok(BoundedLine::Line(line)) => ProcessOutput::Stderr(line),
                Ok(BoundedLine::TooLong) if stdout => ProcessOutput::StdoutError(format!(
                    "harness stdout frame exceeded {max_line_bytes} bytes"
                )),
                Ok(BoundedLine::TooLong) => ProcessOutput::Stderr(format!(
                    "[harness stderr frame exceeded {max_line_bytes} bytes]"
                )),
                Ok(BoundedLine::Eof) => break,
                Err(error) if stdout => {
                    ProcessOutput::StdoutError(format!("failed to read harness stdout: {error}"))
                }
                Err(error) => {
                    ProcessOutput::Stderr(format!("[failed to read harness stderr: {error}]"))
                }
            };
            let terminal_output = matches!(&output, ProcessOutput::StdoutError(_));
            if sender.send(output).is_err() || terminal_output {
                return;
            }
        }
        let closed = if stdout {
            ProcessOutput::StdoutClosed
        } else {
            ProcessOutput::StderrClosed
        };
        let _ = sender.send(closed);
    });
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessExitFact {
    pub exit_code: Option<i32>,
    pub success: bool,
    pub signal: Option<i32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundedLogSnapshot {
    pub lines: Vec<String>,
    pub retained_bytes: usize,
    pub dropped_lines: usize,
}

#[derive(Debug)]
pub struct BoundedLogBuffer {
    max_lines: usize,
    max_bytes: usize,
    retained_bytes: usize,
    dropped_lines: usize,
    lines: VecDeque<String>,
}

impl BoundedLogBuffer {
    pub fn new(max_lines: usize, max_bytes: usize) -> Self {
        Self {
            max_lines: max_lines.max(1),
            max_bytes: max_bytes.max(1),
            retained_bytes: 0,
            dropped_lines: 0,
            lines: VecDeque::new(),
        }
    }

    pub fn push(&mut self, line: impl Into<String>) {
        let mut line = line.into();
        if line.len() > self.max_bytes {
            let mut end = self.max_bytes;
            while !line.is_char_boundary(end) {
                end -= 1;
            }
            line.truncate(end);
        }
        self.retained_bytes += line.len();
        self.lines.push_back(line);
        while self.lines.len() > self.max_lines || self.retained_bytes > self.max_bytes {
            if let Some(removed) = self.lines.pop_front() {
                self.retained_bytes = self.retained_bytes.saturating_sub(removed.len());
                self.dropped_lines += 1;
            } else {
                break;
            }
        }
    }

    pub fn snapshot(&self) -> BoundedLogSnapshot {
        BoundedLogSnapshot {
            lines: self.lines.iter().cloned().collect(),
            retained_bytes: self.retained_bytes,
            dropped_lines: self.dropped_lines,
        }
    }
}

pub struct SupervisedProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    output: Receiver<ProcessOutput>,
    stdout_closed: Cell<bool>,
    stdout_failed: Cell<bool>,
    process_group_id: u32,
    shutdown_grace: Duration,
    finished: bool,
    /// Every process this one starts, including tools that leave its group.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    lineage: Option<crate::process_lineage::LineageTracker>,
    #[cfg(target_os = "macos")]
    _temporary_executables: Vec<TemporaryExecutable>,
    #[cfg(target_os = "macos")]
    _named_executable: Option<Arc<NamedExecutableSnapshot>>,
}

impl SupervisedProcess {
    #[cfg(test)]
    pub(crate) fn replace_output_receiver_for_test(
        &mut self,
        output: Receiver<ProcessOutput>,
    ) -> Receiver<ProcessOutput> {
        std::mem::replace(&mut self.output, output)
    }

    pub fn spawn(
        program: &Path,
        args: &[String],
        shutdown_grace: Duration,
        max_line_bytes: usize,
    ) -> Result<Self, LocalRunnerError> {
        Self::spawn_with_environment_keys(program, args, shutdown_grace, max_line_bytes, &[])
    }

    pub fn spawn_with_environment_keys(
        program: &Path,
        args: &[String],
        shutdown_grace: Duration,
        max_line_bytes: usize,
        additional_environment_keys: &[&str],
    ) -> Result<Self, LocalRunnerError> {
        Self::spawn_with_environment_keys_and_stdout_policy(
            program,
            args,
            shutdown_grace,
            max_line_bytes,
            additional_environment_keys,
            OversizedStdoutPolicy::Fail,
        )
    }

    pub(crate) fn spawn_with_environment_keys_and_stdout_policy(
        program: &Path,
        args: &[String],
        shutdown_grace: Duration,
        max_line_bytes: usize,
        additional_environment_keys: &[&str],
        oversized_stdout_policy: OversizedStdoutPolicy,
    ) -> Result<Self, LocalRunnerError> {
        Self::spawn_command(
            program,
            args,
            shutdown_grace,
            max_line_bytes,
            additional_environment_keys,
            None,
            None,
            oversized_stdout_policy,
        )
    }

    pub fn spawn_in_directory_with_environment_keys(
        program: &Path,
        args: &[String],
        shutdown_grace: Duration,
        max_line_bytes: usize,
        additional_environment_keys: &[&str],
        cwd: &Path,
    ) -> Result<Self, LocalRunnerError> {
        Self::spawn_in_directory_with_environment_keys_and_stdout_policy(
            program,
            args,
            shutdown_grace,
            max_line_bytes,
            additional_environment_keys,
            cwd,
            OversizedStdoutPolicy::Fail,
        )
    }

    pub(crate) fn spawn_in_directory_with_environment_keys_and_stdout_policy(
        program: &Path,
        args: &[String],
        shutdown_grace: Duration,
        max_line_bytes: usize,
        additional_environment_keys: &[&str],
        cwd: &Path,
        oversized_stdout_policy: OversizedStdoutPolicy,
    ) -> Result<Self, LocalRunnerError> {
        Self::spawn_command(
            program,
            args,
            shutdown_grace,
            max_line_bytes,
            additional_environment_keys,
            None,
            Some(cwd),
            oversized_stdout_policy,
        )
    }

    pub fn spawn_verified_with_environment_keys(
        launch: &VerifiedProcessLaunch,
        shutdown_grace: Duration,
        max_line_bytes: usize,
        additional_environment_keys: &[&str],
    ) -> Result<Self, LocalRunnerError> {
        Self::spawn_verified_with_environment_keys_and_stdout_policy(
            launch,
            shutdown_grace,
            max_line_bytes,
            additional_environment_keys,
            OversizedStdoutPolicy::Fail,
        )
    }

    pub(crate) fn spawn_verified_with_environment_keys_and_stdout_policy(
        launch: &VerifiedProcessLaunch,
        shutdown_grace: Duration,
        max_line_bytes: usize,
        additional_environment_keys: &[&str],
        oversized_stdout_policy: OversizedStdoutPolicy,
    ) -> Result<Self, LocalRunnerError> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let mut inherited = launch.inherited_command()?;
            let mut result = Self::spawn_command(
                &inherited.program,
                &inherited.args,
                shutdown_grace,
                max_line_bytes,
                additional_environment_keys,
                launch
                    .inherit_runtime_executable
                    .then_some(inherited.program.as_path()),
                None,
                oversized_stdout_policy,
            );
            #[cfg(target_os = "macos")]
            if let Ok(process) = result.as_mut() {
                process._temporary_executables =
                    std::mem::take(&mut inherited.temporary_executables);
                process._named_executable = inherited.named_executable.take();
            }
            drop(inherited);
            result
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let _ = (
                launch,
                shutdown_grace,
                max_line_bytes,
                additional_environment_keys,
                oversized_stdout_policy,
            );
            Err(LocalRunnerError::invalid(
                "verified process launch is supported only on Linux and macOS",
            ))
        }
    }

    fn spawn_command(
        program: &Path,
        args: &[String],
        shutdown_grace: Duration,
        max_line_bytes: usize,
        additional_environment_keys: &[&str],
        verified_runtime_executable: Option<&Path>,
        cwd: Option<&Path>,
        oversized_stdout_policy: OversizedStdoutPolicy,
    ) -> Result<Self, LocalRunnerError> {
        let mut command = Command::new(program);
        if let Some(cwd) = cwd {
            command.current_dir(cwd);
        }
        command
            .args(args)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for key in [
            "PAPERCLIP_RUNTIME_NOTIFICATION_CONTEXT",
            "PAPERCLIP_RUNTIME_NOTIFICATION_HELPER",
            "PATH",
            "PATHEXT",
            "SystemRoot",
            "WINDIR",
            "HOME",
            "USERPROFILE",
            "LANG",
            "LC_ALL",
            "TMPDIR",
            "TEMP",
            "TMP",
            "TZ",
            // Certificate-trust names flow to every supervised process so
            // execution-side injected values survive the cleared environment.
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "GIT_SSL_CAINFO",
            "NODE_EXTRA_CA_CERTS",
            "DENO_CERT",
            "REQUESTS_CA_BUNDLE",
            "CURL_CA_BUNDLE",
        ]
        .into_iter()
        .chain(additional_environment_keys.iter().copied())
        {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        crate::configured_environment::apply_configured_environment(&mut command, |key| {
            std::env::var(key).ok()
        })?;
        command.env_remove(TRUSTED_LAUNCH_ROOT_ENV);
        if let Some(executable) = verified_runtime_executable {
            // Node reports a sealed memfd launch as `/memfd:... (deleted)` via
            // process.execPath. Give descriptor-loaded runtimes the inherited,
            // authenticated executable path so their governed child launches
            // can reopen the same immutable image instead of that dead alias.
            command.env(VERIFIED_RUNTIME_EXECUTABLE_ENV, executable);
            if let Some(trusted_root) = crate::qualified_launch::trusted_launch_root_path() {
                command.env(TRUSTED_LAUNCH_ROOT_ENV, trusted_root);
            }
        }
        #[cfg(unix)]
        command.process_group(0);

        let mut child = command.spawn().map_err(|error| {
            LocalRunnerError::invalid(format!(
                "failed to start supervised process {}: {error}",
                program.display()
            ))
        })?;
        let process_group_id = child.id();
        // Record the lineage from the start. Without it, teardown could not
        // stop tools that leave the group, so a process is never supervised
        // without it: stop the one just started and report the failure.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        let lineage = match crate::process_lineage::LineageTracker::start(process_group_id) {
            Ok(lineage) => lineage,
            Err(reason) => {
                // The host may be out of threads or processes, so signal with
                // a direct system call rather than a `kill` child process. The
                // new process has had no time to start tools of its own.
                let group = i32::try_from(process_group_id)
                    .ok()
                    .and_then(rustix::process::Pid::from_raw);
                let signalled = group.is_some_and(|group| {
                    rustix::process::kill_process_group(group, rustix::process::Signal::KILL)
                        .is_ok()
                });
                if !signalled {
                    let _ = child.kill();
                }
                let _ = child.wait();
                return Err(LocalRunnerError::invalid(format!(
                    "failed to start supervised process {}: {reason}",
                    program.display()
                )));
            }
        };
        crate::oom_score::release_supervised_process(process_group_id);
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| LocalRunnerError::invalid("supervised process stdin was not piped"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| LocalRunnerError::invalid("supervised process stdout was not piped"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| LocalRunnerError::invalid("supervised process stderr was not piped"))?;
        let (sender, output) = mpsc::sync_channel(PROCESS_OUTPUT_QUEUE_CAPACITY);
        forward_bounded_output(
            stdout,
            sender.clone(),
            true,
            max_line_bytes.max(1),
            oversized_stdout_policy,
        );
        forward_bounded_output(
            stderr,
            sender,
            false,
            max_line_bytes.max(1),
            OversizedStdoutPolicy::Fail,
        );

        Ok(Self {
            child,
            stdin: Some(stdin),
            output,
            stdout_closed: Cell::new(false),
            stdout_failed: Cell::new(false),
            process_group_id,
            shutdown_grace,
            finished: false,
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            lineage: Some(lineage),
            #[cfg(target_os = "macos")]
            _temporary_executables: Vec::new(),
            #[cfg(target_os = "macos")]
            _named_executable: None,
        })
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    pub(crate) fn process_group_id(&self) -> u32 {
        self.process_group_id
    }

    pub fn send<T: Serialize>(&mut self, value: &T) -> Result<(), LocalRunnerError> {
        let stdin = self
            .stdin
            .as_mut()
            .ok_or_else(|| LocalRunnerError::invalid("supervised process stdin is closed"))?;
        serde_json::to_writer(&mut *stdin, value).map_err(|error| {
            LocalRunnerError::invalid(format!("command serialization failed: {error}"))
        })?;
        stdin
            .write_all(b"\n")
            .and_then(|_| stdin.flush())
            .map_err(|error| {
                LocalRunnerError::invalid(format!("failed to write process command: {error}"))
            })
    }

    pub(crate) fn recv_timeout(
        &self,
        timeout: Duration,
    ) -> Result<ProcessOutput, RecvTimeoutError> {
        let result = self.output.recv_timeout(timeout);
        match &result {
            Ok(output) => self.observe_output(output),
            Err(RecvTimeoutError::Disconnected) if !self.stdout_closed.get() => {
                self.stdout_failed.set(true);
            }
            _ => {}
        }
        result
    }

    fn observe_output(&self, output: &ProcessOutput) {
        match output {
            ProcessOutput::StdoutClosed => self.stdout_closed.set(true),
            ProcessOutput::StdoutError(_) => self.stdout_failed.set(true),
            _ => {}
        }
    }

    pub(crate) fn stdout_drained(&self) -> bool {
        self.stdout_closed.get() && !self.stdout_failed.get()
    }

    pub(crate) fn stdout_failed(&self) -> bool {
        self.stdout_failed.get()
    }

    pub(crate) fn shutdown_grace(&self) -> Duration {
        self.shutdown_grace
    }

    pub fn receive_stdout_line(
        &self,
        timeout: Duration,
    ) -> Result<Option<String>, LocalRunnerError> {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(None);
            }
            match self.recv_timeout(remaining) {
                Ok(ProcessOutput::Stdout(line)) => return Ok(Some(line)),
                Ok(ProcessOutput::Stderr(_)) | Ok(ProcessOutput::StderrClosed) => {}
                Ok(ProcessOutput::StdoutError(message)) => {
                    return Err(LocalRunnerError::invalid(message));
                }
                Ok(ProcessOutput::StdoutClosed) => return Ok(None),
                Err(RecvTimeoutError::Timeout) => return Ok(None),
                // The reader threads end when the child closes its output.
                // Let the caller reconcile that closure with the authoritative
                // process exit status instead of turning the channel teardown
                // into a transport failure.
                Err(RecvTimeoutError::Disconnected) => return Ok(None),
            }
        }
    }

    pub(crate) fn try_recv(&self) -> Result<ProcessOutput, mpsc::TryRecvError> {
        let result = self.output.try_recv();
        match &result {
            Ok(output) => self.observe_output(output),
            Err(mpsc::TryRecvError::Disconnected) if !self.stdout_closed.get() => {
                self.stdout_failed.set(true);
            }
            _ => {}
        }
        result
    }

    pub fn try_wait(&mut self) -> Result<Option<ProcessExitFact>, LocalRunnerError> {
        self.child
            .try_wait()
            .map(|status| status.map(exit_fact))
            .map_err(|error| {
                LocalRunnerError::invalid(format!("failed to inspect process: {error}"))
            })
    }

    pub fn wait(&mut self) -> Result<ProcessExitFact, LocalRunnerError> {
        if self.finished {
            let fact = self.child.wait().map(exit_fact).map_err(|error| {
                LocalRunnerError::invalid(format!("failed to inspect retired child: {error}"))
            })?;
            self.terminate_lineage(self.shutdown_grace)?;
            return Ok(fact);
        }
        let status = self.child.wait().map_err(|error| {
            LocalRunnerError::invalid(format!("failed to wait for process: {error}"))
        })?;
        // The group leader can exit while descendants remain alive. Reap the
        // leader first, then clear any remaining members of its private group,
        // then every recorded process that left the group.
        #[cfg(unix)]
        signal_process_group(self.process_group_id, "KILL");
        self.finished = true;
        self.terminate_lineage(self.shutdown_grace)?;
        Ok(exit_fact(status))
    }

    /// Stops the processes this one started outside its own group, such as a
    /// tool that a provider ran in a new session and that outlived its
    /// wrapper. Fails while any recorded process is still alive, so a caller
    /// never treats the provider as stopped while its tools still run.
    fn terminate_lineage(&mut self, grace: Duration) -> Result<(), LocalRunnerError> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if let Some(lineage) = self.lineage.as_mut() {
            lineage
                .terminate(grace, grace + LINEAGE_KILL_PROOF_WINDOW)
                .map_err(|reason| {
                    LocalRunnerError::invalid(format!(
                        "processes started by the supervised process were not proven stopped: {reason}"
                    ))
                })?;
            self.lineage = None;
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let _ = grace;
        Ok(())
    }

    fn sample_lineage(&self) {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if let Some(lineage) = self.lineage.as_ref() {
            lineage.sample();
        }
    }

    pub fn terminate_group(&mut self) -> Result<ProcessExitFact, LocalRunnerError> {
        if self.finished {
            return self.wait();
        }
        self.stdin.take();
        // Record the lineage visible now, before signals start re-parenting it.
        self.sample_lineage();
        #[cfg(unix)]
        signal_process_group(self.process_group_id, "TERM");
        #[cfg(not(unix))]
        let _ = self.child.kill();

        let deadline = Instant::now() + self.shutdown_grace;
        loop {
            if let Some(fact) = self.try_wait()? {
                #[cfg(unix)]
                signal_process_group(self.process_group_id, "KILL");
                self.finished = true;
                self.terminate_lineage(self.shutdown_grace)?;
                return Ok(fact);
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }

        #[cfg(unix)]
        signal_process_group(self.process_group_id, "KILL");
        #[cfg(not(unix))]
        let _ = self.child.kill();
        self.wait()
    }

    /// Fence this owned process group when an existing deadline leaves no grace.
    pub fn terminate_group_immediately(&mut self) -> Result<ProcessExitFact, LocalRunnerError> {
        let fact = self.fence_group_immediately()?;
        self.terminate_lineage(Duration::ZERO)?;
        Ok(fact)
    }

    fn fence_group_immediately(&mut self) -> Result<ProcessExitFact, LocalRunnerError> {
        if self.finished {
            return self.wait();
        }
        self.stdin.take();
        self.sample_lineage();
        #[cfg(unix)]
        let signal = {
            use rustix::process::{kill_process_group, Pid, Signal};
            let group = i32::try_from(self.process_group_id)
                .ok()
                .and_then(Pid::from_raw)
                .ok_or_else(|| {
                    LocalRunnerError::invalid("owned process group identity is invalid")
                })?;
            match kill_process_group(group, Signal::KILL) {
                Ok(()) => Ok(()),
                Err(rustix::io::Errno::SRCH) => {
                    if let Some(exit) = self.try_wait()? {
                        self.finished = true;
                        return Ok(exit);
                    }
                    Err(LocalRunnerError::invalid(
                        "owned process group disappeared before leader exit was observed",
                    ))
                }
                // macOS refuses to signal a group whose only member is the
                // exited, unreaped leader. Reaping it settles the group; the
                // lineage pass that follows proves no other member remains.
                Err(rustix::io::Errno::PERM) => {
                    if let Some(exit) = self.try_wait()? {
                        self.finished = true;
                        return Ok(exit);
                    }
                    Err(LocalRunnerError::invalid(format!(
                        "failed to signal owned process group: {}",
                        rustix::io::Errno::PERM
                    )))
                }
                Err(error) => Err(LocalRunnerError::invalid(format!(
                    "failed to signal owned process group: {error}"
                ))),
            }
        };
        #[cfg(not(unix))]
        let signal = {
            if let Some(exit) = self.try_wait()? {
                self.finished = true;
                return Ok(exit);
            }
            let signal = self.child.kill().map_err(|error| {
                LocalRunnerError::invalid(format!("failed to stop owned process: {error}"))
            });
            if signal.is_err() {
                if let Some(exit) = self.try_wait()? {
                    self.finished = true;
                    return Ok(exit);
                }
            }
            signal
        };
        self.reap_after_immediate_signal(signal)
    }

    fn reap_after_immediate_signal(
        &mut self,
        signal: Result<(), LocalRunnerError>,
    ) -> Result<ProcessExitFact, LocalRunnerError> {
        signal?;
        let deadline = Instant::now() + Duration::from_millis(100);
        loop {
            if let Some(exit) = self.try_wait()? {
                self.finished = true;
                return Ok(exit);
            }
            if Instant::now() >= deadline {
                return Err(LocalRunnerError::invalid(
                    "owned process termination remains unconfirmed",
                ));
            }
            thread::sleep(Duration::from_millis(1));
        }
    }
}

impl Drop for SupervisedProcess {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.terminate_group();
        } else {
            let _ = self.terminate_lineage(self.shutdown_grace);
        }
    }
}

#[cfg(unix)]
fn signal_process_group(process_group_id: u32, signal: &str) {
    let _ = Command::new("kill")
        .args([
            format!("-{signal}"),
            "--".to_owned(),
            format!("-{process_group_id}"),
        ])
        .env_clear()
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn exit_fact(status: ExitStatus) -> ProcessExitFact {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        ProcessExitFact {
            exit_code: status.code(),
            success: status.success(),
            signal: status.signal(),
        }
    }
    #[cfg(not(unix))]
    {
        ProcessExitFact {
            exit_code: status.code(),
            success: status.success(),
            signal: None,
        }
    }
}

#[cfg(test)]
mod oversized_output_tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn bounded_json_policy_reports_a_diagnostic_and_forwards_the_next_frame() {
        let first = format!(
            r#"{{"method":"item/completed","params":{{"diff":"{}"}}}}"#,
            "x".repeat(512)
        );
        let second = r#"{"method":"turn/completed","params":{}}"#;
        let (sender, receiver) = mpsc::sync_channel(8);
        forward_bounded_output(
            Cursor::new(format!("{first}\n{second}\n")),
            sender,
            true,
            256,
            OversizedStdoutPolicy::BoundJsonStrings {
                retained_string_bytes: 16,
            },
        );

        let ProcessOutput::Stderr(diagnostic) =
            receiver.recv_timeout(Duration::from_secs(1)).unwrap()
        else {
            panic!("expected a truncation diagnostic");
        };
        assert!(diagnostic.contains("truncated 496 bytes across 1 JSON string values"));
        let ProcessOutput::Stdout(rewritten) =
            receiver.recv_timeout(Duration::from_secs(1)).unwrap()
        else {
            panic!("expected the rewritten frame");
        };
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&rewritten).unwrap()["method"],
            "item/completed"
        );
        assert!(matches!(
            receiver.recv_timeout(Duration::from_secs(1)).unwrap(),
            ProcessOutput::Stdout(line) if line == second
        ));
        assert!(matches!(
            receiver.recv_timeout(Duration::from_secs(1)).unwrap(),
            ProcessOutput::StdoutClosed
        ));
    }

    #[test]
    fn fail_policy_keeps_oversized_stdout_terminal() {
        let (sender, receiver) = mpsc::sync_channel(8);
        forward_bounded_output(
            Cursor::new(format!("{}\nnext\n", "x".repeat(512))),
            sender,
            true,
            256,
            OversizedStdoutPolicy::Fail,
        );

        assert!(matches!(
            receiver.recv_timeout(Duration::from_secs(1)).unwrap(),
            ProcessOutput::StdoutError(message)
                if message == "harness stdout frame exceeded 256 bytes"
        ));
        assert!(receiver.recv_timeout(Duration::from_millis(50)).is_err());
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// Plays a provider whose tool runs `nohup job &` in a new session, the
    /// way Claude Code runs a Bash tool command. The wrapper reports the job's
    /// PID and exits, so the job is re-parented and outside the owned group.
    /// The orphaned job is held apart from a reap that must verify.
    fn spawn_provider_with_escaped_tool_job(
        name: &str,
    ) -> (
        SupervisedProcess,
        PathBuf,
        paperclip_process_table::ProcessEntry,
        crate::process_lineage::host_orphans::MayOrphan,
    ) {
        let orphans = crate::process_lineage::host_orphans::may_orphan();
        let directory = std::env::temp_dir().join(format!(
            "paperclip-escaped-tool-{name}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&directory).unwrap();
        let pid_file = directory.join("job.pid");
        let tool = r#"sleep 0.3; nohup /bin/sh -c 'while :; do sleep 1; done' >/dev/null 2>&1 & echo $! > "$0.tmp"; mv "$0.tmp" "$0"; exit 0"#;
        let wrapper = format!(
            "use POSIX (); POSIX::setsid() or die; exec '/bin/sh', '-c', q{{{tool}}}, $ARGV[0];"
        );
        let provider = r#"perl -e "$1" "$2" & printf 'ready\n'; while :; do sleep 1; done"#;
        let process = SupervisedProcess::spawn(
            Path::new("/bin/sh"),
            &[
                "-c".to_owned(),
                provider.to_owned(),
                "provider".to_owned(),
                wrapper,
                pid_file.display().to_string(),
            ],
            Duration::from_millis(500),
            1024,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let job = loop {
            if let Some(pid) = fs::read_to_string(&pid_file)
                .ok()
                .and_then(|text| text.trim().parse::<i32>().ok())
            {
                let job = paperclip_process_table::read(pid)
                    .entry()
                    .expect("tool job is running");
                // Wait until the wrapper has exited and the job is orphaned.
                if paperclip_process_table::read(job.ppid)
                    .entry()
                    .is_none_or(|parent| parent.pgid != job.pgid)
                {
                    break job;
                }
            }
            assert!(Instant::now() < deadline, "tool job did not start");
            thread::sleep(Duration::from_millis(20));
        };
        assert_ne!(job.pgid, i32::try_from(process.process_group_id()).unwrap());
        (process, directory, job, orphans)
    }

    fn assert_stopped_and_clean_up(
        job: paperclip_process_table::ProcessEntry,
        directory: &Path,
        orphans: crate::process_lineage::host_orphans::MayOrphan,
    ) {
        let alive = paperclip_process_table::read(job.pid)
            .entry()
            .is_some_and(|current| current.started == job.started && !current.zombie);
        if alive {
            // Never leave the escaped job behind when the assertion fails.
            if let Some(group) = rustix::process::Pid::from_raw(job.pgid) {
                let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
            }
            crate::process_lineage::host_orphans::wait_until_group_gone(job.pgid);
        }
        drop(orphans);
        let _ = fs::remove_dir_all(directory);
        assert!(!alive, "tool job {} outlived its provider", job.pid);
    }

    #[test]
    fn terminating_the_group_stops_a_tool_job_that_left_its_session() {
        let (mut process, directory, job, orphans) =
            spawn_provider_with_escaped_tool_job("terminate");
        process.terminate_group().unwrap();
        assert_stopped_and_clean_up(job, &directory, orphans);
    }

    #[test]
    fn immediate_fence_stops_a_tool_job_that_left_its_session() {
        let (mut process, directory, job, orphans) =
            spawn_provider_with_escaped_tool_job("immediate");
        process.terminate_group_immediately().unwrap();
        assert_stopped_and_clean_up(job, &directory, orphans);
    }

    #[test]
    fn dropping_the_provider_stops_a_tool_job_that_left_its_session() {
        let (process, directory, job, orphans) = spawn_provider_with_escaped_tool_job("drop");
        drop(process);
        assert_stopped_and_clean_up(job, &directory, orphans);
    }

    #[test]
    #[cfg(unix)]
    fn immediate_group_fence_does_not_wait_for_shutdown_grace() {
        let mut process = SupervisedProcess::spawn(
            Path::new("/bin/sh"),
            &[
                "-c".to_owned(),
                "trap '' TERM; printf 'ready\\n'; while :; do read -r line; done".to_owned(),
            ],
            Duration::from_secs(2),
            1024,
        )
        .unwrap();
        assert_eq!(
            process
                .receive_stdout_line(Duration::from_secs(1))
                .unwrap()
                .as_deref(),
            Some("ready")
        );
        let started = Instant::now();
        let exit = process.terminate_group_immediately().unwrap();
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(!exit.success);
        assert_eq!(
            process.terminate_group_immediately().unwrap().exit_code,
            exit.exit_code
        );
    }

    #[test]
    #[cfg(unix)]
    fn immediate_group_fence_accepts_observed_leader_exit_and_missing_group() {
        let mut process = SupervisedProcess::spawn(
            Path::new("/bin/sh"),
            &["-c".to_owned(), "exit 0".to_owned()],
            Duration::from_secs(2),
            1024,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while process.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(1));
        }
        assert!(!process.finished);
        assert!(process.terminate_group_immediately().unwrap().success);
        assert!(process.finished);
    }

    #[test]
    #[cfg(unix)]
    fn failed_immediate_signal_does_not_wait_or_claim_process_exit() {
        let mut process = SupervisedProcess::spawn(
            Path::new("/bin/sh"),
            &[
                "-c".to_owned(),
                "trap '' TERM; printf 'ready\\n'; while :; do read -r line; done".to_owned(),
            ],
            Duration::from_secs(2),
            1024,
        )
        .unwrap();
        assert!(process
            .receive_stdout_line(Duration::from_secs(1))
            .unwrap()
            .is_some());
        let started = Instant::now();
        assert!(process
            .reap_after_immediate_signal(Err(LocalRunnerError::invalid("injected signal failure")))
            .is_err());
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(!process.finished);
        assert!(process.try_wait().unwrap().is_none());
        process.terminate_group_immediately().unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn stdout_eof_is_sticky_across_consumers_while_stderr_remains_open() {
        for use_try_recv in [false, true] {
            let mut process = SupervisedProcess::spawn(
                Path::new("/bin/sh"),
                &[
                    "-c".to_owned(),
                    "printf 'tail\\n'; exec 1>&-; read -r finish; printf 'stderr-tail\\n' >&2"
                        .to_owned(),
                ],
                Duration::from_secs(2),
                1024,
            )
            .unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut saw_tail = false;
            while !process.stdout_drained() {
                assert!(Instant::now() < deadline);
                let output = if use_try_recv {
                    process.try_recv().ok()
                } else {
                    process.recv_timeout(Duration::from_millis(1)).ok()
                };
                if let Some(ProcessOutput::Stdout(line)) = output {
                    assert_eq!(line, "tail");
                    saw_tail = true;
                }
            }
            assert!(saw_tail);
            assert!(
                process.try_wait().unwrap().is_none(),
                "stderr/child are still live after stdout EOF"
            );
            assert_eq!(
                process
                    .receive_stdout_line(Duration::from_millis(1))
                    .unwrap(),
                None
            );
            assert!(process.stdout_drained());
            process.send(&serde_json::json!({"finish": true})).unwrap();
            process.wait().unwrap();
            assert!(process.stdout_drained());
        }
    }

    #[test]
    #[cfg(unix)]
    fn stdout_read_error_never_becomes_successful_drain() {
        let mut process = SupervisedProcess::spawn(
            Path::new("/bin/sh"),
            &["-c".to_owned(), "printf 'oversized-frame\\n'".to_owned()],
            Duration::from_secs(2),
            4,
        )
        .unwrap();
        assert!(process.receive_stdout_line(Duration::from_secs(5)).is_err());
        assert!(process.stdout_failed());
        assert!(!process.stdout_drained());
        process.wait().unwrap();
        while process.try_recv().is_ok() {}
        assert!(process.stdout_failed());
        assert!(!process.stdout_drained());
    }

    // These tests exercise file admission and ownership only. They never launch
    // a native runner, shell, Node executable, provider, or child process.
    #[cfg(target_os = "macos")]
    mod darwin_named_snapshot {
        use super::*;
        use std::os::unix::fs::symlink;

        struct Fixture {
            directory: PathBuf,
        }
        impl Fixture {
            fn new() -> Self {
                let directory = std::env::temp_dir().join(format!(
                    "paperclip-darwin-snapshot-{}",
                    Uuid::new_v4().simple()
                ));
                fs::create_dir(&directory).unwrap();
                fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
                Self {
                    directory: fs::canonicalize(directory).unwrap(),
                }
            }
            fn artifact(&self) -> VerifiedProcessArtifact {
                let path = self.directory.join("node");
                fs::write(&path, b"authenticated executable bytes").unwrap();
                VerifiedProcessArtifact::snapshot_verified_executable(
                    path.clone(),
                    File::open(path).unwrap(),
                    &format!(
                        "sha256:{:x}",
                        Sha256::digest(b"authenticated executable bytes")
                    ),
                )
                .unwrap()
            }
            fn image_count(&self) -> usize {
                fs::read_dir(&self.directory)
                    .unwrap()
                    .filter_map(Result::ok)
                    .filter(|entry| {
                        entry
                            .file_name()
                            .to_string_lossy()
                            .starts_with(".paperclip-verified-executable-")
                    })
                    .count()
            }
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.directory);
            }
        }

        #[test]
        fn source_changes_and_closed_source_do_not_change_single_image() {
            let fixture = Fixture::new();
            let artifact = fixture.artifact();
            let executable = artifact.executable.as_ref().unwrap();
            let source = fixture.directory.join("node");
            fs::write(&source, b"overwrite original inode").unwrap();
            fs::rename(&source, fixture.directory.join("retired-node")).unwrap();
            fs::write(&source, b"replacement source inode").unwrap();
            fs::remove_file(&source).unwrap();
            executable.validate_before_spawn().unwrap();
            assert_eq!(
                executable.image.path.parent(),
                Some(fixture.directory.as_path())
            );
            assert_eq!(fixture.image_count(), 1);
            let launch = VerifiedProcessLaunch::new(artifact, vec![]);
            let inherited = launch.inherited_command().unwrap();
            assert_eq!(
                fixture.image_count(),
                1,
                "admission must not materialize another image"
            );
            assert_eq!(
                fs::read(&inherited.program).unwrap(),
                b"authenticated executable bytes"
            );
        }

        #[test]
        fn same_inode_mutation_is_rejected_even_after_restoring_readonly_mode() {
            let fixture = Fixture::new();
            let artifact = fixture.artifact();
            let executable = artifact.executable.as_ref().unwrap();
            fs::set_permissions(&executable.image.path, fs::Permissions::from_mode(0o700)).unwrap();
            fs::write(
                &executable.image.path,
                vec![b'X'; executable.expected_len as usize],
            )
            .unwrap();
            fs::set_permissions(&executable.image.path, fs::Permissions::from_mode(0o500)).unwrap();
            assert!(executable.validate_before_spawn().is_err());
        }

        #[test]
        fn replacement_image_is_rejected_and_not_removed_by_drop() {
            let fixture = Fixture::new();
            let artifact = fixture.artifact();
            let path = artifact.executable.as_ref().unwrap().image.path.clone();
            fs::rename(&path, fixture.directory.join("retired-image")).unwrap();
            fs::write(&path, b"replacement").unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o500)).unwrap();
            assert!(artifact
                .executable
                .as_ref()
                .unwrap()
                .validate_before_spawn()
                .is_err());
            drop(artifact);
            assert_eq!(fs::read(&path).unwrap(), b"replacement");
        }

        #[test]
        fn symlink_image_is_rejected_and_its_target_and_link_survive_drop() {
            let fixture = Fixture::new();
            let artifact = fixture.artifact();
            let path = artifact.executable.as_ref().unwrap().image.path.clone();
            fs::remove_file(&path).unwrap();
            let target = fixture.directory.join("unrelated");
            fs::write(&target, b"unrelated").unwrap();
            symlink(&target, &path).unwrap();
            assert!(artifact
                .executable
                .as_ref()
                .unwrap()
                .validate_before_spawn()
                .is_err());
            drop(artifact);
            assert!(fs::symlink_metadata(&path)
                .unwrap()
                .file_type()
                .is_symlink());
            assert_eq!(fs::read(&target).unwrap(), b"unrelated");
        }

        #[test]
        fn directory_image_is_rejected_and_survives_drop() {
            let fixture = Fixture::new();
            let artifact = fixture.artifact();
            let executable = artifact.executable.as_ref().unwrap();
            let path = executable.image.path.clone();
            fs::remove_file(&path).unwrap();
            // rustix does not expose safe FIFO creation on Darwin. This tests
            // nonregular-entry rejection; FIFO-specific calibration remains
            // separate. Production opens retain NONBLOCK for FIFO substitution.
            fs::create_dir(&path).unwrap();
            assert!(executable.validate_before_spawn().is_err());
            drop(artifact);
            assert!(fs::symlink_metadata(&path).unwrap().is_dir());
        }

        #[test]
        fn writable_mode_is_rejected_even_with_original_bytes() {
            let fixture = Fixture::new();
            let artifact = fixture.artifact();
            let executable = artifact.executable.as_ref().unwrap();
            fs::set_permissions(&executable.image.path, fs::Permissions::from_mode(0o700)).unwrap();
            assert!(executable.validate_before_spawn().is_err());
            fs::set_permissions(&executable.image.path, fs::Permissions::from_mode(0o500)).unwrap();
            executable.validate_before_spawn().unwrap();
        }

        #[test]
        fn replaced_parent_fails_admission_and_cleanup_uses_held_parent() {
            let fixture = Fixture::new();
            let parent = fixture.directory.join("runtime");
            fs::create_dir(&parent).unwrap();
            let source = parent.join("node");
            fs::write(&source, b"original").unwrap();
            let artifact = VerifiedProcessArtifact::snapshot_verified_executable(
                source.clone(),
                File::open(&source).unwrap(),
                &format!("sha256:{:x}", Sha256::digest(b"original")),
            )
            .unwrap();
            let path = artifact.executable.as_ref().unwrap().image.path.clone();
            let retired = fixture.directory.join("retired-runtime");
            fs::rename(&parent, &retired).unwrap();
            fs::create_dir(&parent).unwrap();
            fs::write(&path, b"replacement parent image").unwrap();
            assert!(artifact
                .executable
                .as_ref()
                .unwrap()
                .validate_before_spawn()
                .is_err());
            drop(artifact);
            assert_eq!(fs::read(&path).unwrap(), b"replacement parent image");
            assert!(!retired.join(path.file_name().unwrap()).exists());
        }

        #[test]
        fn launch_clones_and_inherited_owner_keep_image_until_last_drop() {
            let fixture = Fixture::new();
            let launch = VerifiedProcessLaunch::new(fixture.artifact(), vec![]);
            let clone = launch.clone();
            let mut inherited = launch.inherited_command().unwrap();
            let path = inherited.program.clone();
            // This is the same ownership transfer performed after spawn succeeds.
            let process_owner = inherited.named_executable.take();
            drop(inherited);
            drop(launch);
            assert!(path.exists());
            drop(clone);
            assert!(
                path.exists(),
                "descendant runtime pathname must remain live"
            );
            process_owner
                .as_ref()
                .unwrap()
                .validate_before_spawn()
                .unwrap();
            drop(process_owner);
            assert!(!path.exists());
        }

        #[test]
        fn digest_failure_and_late_abort_remove_owned_image() {
            let fixture = Fixture::new();
            let source = fixture.directory.join("node");
            fs::write(&source, b"original").unwrap();
            assert!(VerifiedProcessArtifact::snapshot_verified_executable(
                source.clone(),
                File::open(source).unwrap(),
                "sha256:wrong"
            )
            .is_err());
            assert_eq!(fixture.image_count(), 0);
            let launch = VerifiedProcessLaunch::new(fixture.artifact(), vec![]);
            let inherited = launch.inherited_command().unwrap();
            let path = inherited.program.clone();
            drop(launch);
            assert!(path.exists());
            drop(inherited); // Includes the spawn-error/late-abort ownership path.
            assert!(!path.exists());
        }

        #[test]
        fn commonjs_snapshots_stay_anonymous() {
            let fixture = Fixture::new();
            let script = verified_artifact(
                &fixture.directory.join("sidecar.cjs"),
                b"module.exports = {};\n",
            );
            assert!(script.executable.is_none());
            assert_eq!(script.file.metadata().unwrap().nlink(), 0);
        }
    }

    fn verified_artifact(path: &Path, bytes: &[u8]) -> VerifiedProcessArtifact {
        fs::write(path, bytes).unwrap();
        let digest = format!("sha256:{:x}", Sha256::digest(bytes));
        VerifiedProcessArtifact::snapshot_verified(
            path.to_owned(),
            File::open(path).unwrap(),
            &digest,
        )
        .unwrap()
    }

    #[test]
    fn commonjs_artifacts_use_the_bounded_descriptor_loader() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "paperclip-commonjs-launch-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).unwrap();
        let program = verified_artifact(&directory.join("node"), b"node");
        let script = verified_artifact(&directory.join("sidecar.cjs"), b"module.exports = {};\n");
        let launch = VerifiedProcessLaunch::new(
            program,
            vec![VerifiedProcessArgument::CommonJsArtifact(script)],
        );

        let inherited = launch.inherited_command().unwrap();

        assert_eq!(inherited.args[0], "--eval");
        assert_eq!(inherited.args[1], VERIFIED_COMMONJS_ARTIFACT_LOADER);
        #[cfg(target_os = "linux")]
        assert!(inherited.args[2].starts_with("/proc/self/fd/"));
        #[cfg(target_os = "macos")]
        assert!(inherited.args[2].starts_with("/dev/fd/"));
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn trusted_root_artifacts_execute_the_held_file_and_reopen_it_for_nested_launches() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "paperclip-trusted-root-launch-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).unwrap();
        let shell = fs::canonicalize(directory.join(".")).unwrap().join("sh");
        // Copy in a child process so this multi-threaded test binary never
        // holds a writable FD that sibling `fork()`s could inherit (`ETXTBSY`).
        let copy_status = Command::new("cp")
            .arg(fs::canonicalize("/bin/sh").unwrap())
            .arg(&shell)
            .status()
            .unwrap();
        assert!(copy_status.success(), "cp failed: {copy_status}");
        let program = VerifiedProcessArtifact::in_place_on_trusted_root(
            shell.clone(),
            File::open(&shell).unwrap(),
        );
        let launch = VerifiedProcessLaunch::new(
            program,
            vec![
                VerifiedProcessArgument::Literal("-c".to_owned()),
                VerifiedProcessArgument::Literal(format!(
                    "readlink /proc/$$/exe; \"${VERIFIED_RUNTIME_EXECUTABLE_ENV}\" -c 'readlink /proc/$$/exe'"
                )),
            ],
        );

        let inherited = launch.inherited_command().unwrap();
        assert!(inherited.program.starts_with("/proc/self/fd/"));
        let output = Command::new(&inherited.program)
            .args(&inherited.args)
            .env(VERIFIED_RUNTIME_EXECUTABLE_ENV, &inherited.program)
            .output()
            .unwrap();
        drop(inherited);

        assert!(output.status.success(), "{output:?}");
        let expected = format!("{}\n", shell.display());
        assert_eq!(
            String::from_utf8(output.stdout).unwrap(),
            expected.repeat(2)
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn executable_arguments_use_the_private_nested_launch_contract() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "paperclip-executable-argument-launch-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).unwrap();
        let program = verified_artifact(&directory.join("node"), b"node");
        let executable = verified_artifact(&directory.join("opencode"), b"opencode");
        let launch = VerifiedProcessLaunch::new(
            program,
            vec![VerifiedProcessArgument::ExecutableArtifact(executable)],
        );

        let inherited = launch.inherited_command().unwrap();
        let command = PathBuf::from(&inherited.args[0]);
        let private_directory = command.parent().unwrap().to_path_buf();
        assert_eq!(command.file_name().unwrap(), "launch");
        assert!(private_directory
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(".paperclip-verified-executable-"));
        assert_eq!(
            fs::symlink_metadata(&private_directory)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            fs::symlink_metadata(&command).unwrap().permissions().mode() & 0o777,
            0o500
        );

        drop(inherited);
        assert!(!private_directory.exists());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn copy_verified_truncates_preallocated_destination_when_copied_bytes_are_shorter() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "paperclip-copy-verified-truncate-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir_all(&directory).unwrap();
        let source_path = directory.join("source.bin");
        let dest_path = directory.join("dest.bin");
        let full = b"prefix-bytes-remaining-payload";
        let prefix_len = b"prefix-bytes-".len();
        let expected_tail = &full[prefix_len..];
        fs::write(&source_path, full).unwrap();

        let mut source = File::open(&source_path).unwrap();
        source.seek(SeekFrom::Start(prefix_len as u64)).unwrap();
        let mut destination = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&dest_path)
            .unwrap();
        let expected_sha = format!("sha256:{:x}", Sha256::digest(expected_tail));

        copy_verified(&mut source, &mut destination, &source_path, &expected_sha).unwrap();

        let written = fs::read(&dest_path).unwrap();
        assert_eq!(written.len(), expected_tail.len());
        assert_eq!(written, expected_tail);
        fs::remove_dir_all(directory).unwrap();
    }
}
