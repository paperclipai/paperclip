//! Launch-only companion to the v1 runtime context. Core authorizes the exact
//! projections. Runner supplies only missing positions, never storage locators.
use flate2::read::GzDecoder;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const MAX_FILES: usize = 10_000;
const MAX_BYTES: u64 = 64 << 20;
const MAX_ARCHIVE: u64 = (100 + 48) << 20;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    schema: String,
    workspace: PathBuf,
    filesystem_root: PathBuf,
    packages: Vec<Package>,
    #[serde(default)]
    uploads: Vec<Upload>,
    #[serde(default)]
    discard: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Package {
    index: usize,
    version_id: String,
    digest: String,
    file_count: usize,
    total_bytes: u64,
    archive_sha256: String,
    archive_bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    id: String,
    archive_sha256: String,
    projections: Vec<Projection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Projection {
    index: usize,
    wrapper: Option<String>,
    policy: Option<String>,
}

fn require(ok: bool) -> io::Result<()> {
    if ok {
        Ok(())
    } else {
        Err(io::ErrorKind::InvalidData.into())
    }
}

fn digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn relative(name: &str) -> io::Result<()> {
    require(
        name.len() <= 4096
            && name.split('/').count() <= 65
            && !name.contains(['\\', '\0'])
            && !name.starts_with('/')
            && name.as_bytes().get(1) != Some(&b':')
            && name.split('/').all(|p| !matches!(p, "" | "." | "..")),
    )
}

// Only the selected workspace anchor may be an OS alias. In particular, never
// create a staging file through a link left by a previous provider session.
fn directory(root: &Path, path: &str) -> io::Result<PathBuf> {
    relative(path)?;
    let mut current = root.to_owned();
    for part in path.split('/') {
        current.push(part);
        match fs::DirBuilder::new().mode(0o700).create(&current) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
            _ => {}
        }
        require(current.symlink_metadata()?.is_dir())?;
    }
    Ok(current)
}

fn regular(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags((rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32)
        .open(path)?;
    let info = file.metadata()?;
    require(info.is_file() && info.nlink() == 1)?;
    Ok(file)
}

fn remove(path: &Path) -> io::Result<()> {
    let info = match path.symlink_metadata() {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        result => result?,
    };
    if !info.is_dir() {
        return fs::remove_file(path);
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    for item in fs::read_dir(path)? {
        remove(&item?.path())?;
    }
    fs::remove_dir(path)
}

struct Slot {
    root: PathBuf,
    receipt: PathBuf,
}

impl Slot {
    fn new(root: &Path, package: &Package) -> Self {
        let name = format!("{}-{}", package.index, &package.digest[..12]);
        Self {
            root: root.join(&name),
            receipt: root.join(format!(".{name}.receipt")),
        }
    }

    fn signature(root: &Path, package: &Package) -> io::Result<String> {
        let info = root.symlink_metadata()?;
        require(info.is_dir() && info.mode() & 0o222 == 0)?;
        let entry = root.join("SKILL.md").symlink_metadata()?;
        require(entry.is_file() && entry.nlink() == 1 && entry.mode() & 0o222 == 0)?;
        Ok(format!(
            "{}:{}:{}:{}:{}",
            package.digest,
            package.archive_sha256,
            info.dev(),
            info.ino(),
            entry.ino()
        ))
    }

    fn ready(&self, package: &Package) -> bool {
        let check = || -> io::Result<bool> {
            let expected = Self::signature(&self.root, package)?;
            let receipt = regular(&self.receipt)?;
            require(receipt.metadata()?.mode() & 0o222 == 0)?;
            let mut bytes = String::new();
            receipt.take(512).read_to_string(&mut bytes)?;
            Ok(bytes == expected)
        };
        check().unwrap_or(false)
    }

    fn publish(
        &self,
        package: &Package,
        archive: &[u8],
        projection: &Projection,
    ) -> io::Result<()> {
        if self.ready(package) {
            return Ok(());
        }
        let staging = self.root.with_extension("installing");
        remove(&staging)?;
        fs::DirBuilder::new().mode(0o700).create(&staging)?;
        let result = (|| {
            extract(package, archive, projection, &staging)?;
            let signature = Self::signature(&staging, package)?;
            // Readers observe a receipt only after the complete directory is in place.
            remove(&self.receipt)?;
            remove(&self.root)?;
            fs::rename(&staging, &self.root)?;
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o400)
                .open(&self.receipt)?;
            file.write_all(signature.as_bytes())
        })();
        if result.is_err() {
            let _ = remove(&staging);
        }
        result
    }
}

fn extract(
    package: &Package,
    bytes: &[u8],
    projection: &Projection,
    root: &Path,
) -> io::Result<()> {
    let mut count = 0;
    let mut remaining = package.total_bytes;
    let mut dirs = HashSet::from([root.to_owned()]);
    let mut write = |name: &str, mode: u32, size: u64, reader: &mut dyn Read| -> io::Result<()> {
        count += 1;
        require(count <= package.file_count && size <= remaining)?;
        remaining -= size;
        relative(name)?;
        let path = root.join(name);
        let mut current = root.to_owned();
        for part in name.split('/').take(name.split('/').count() - 1) {
            current.push(part);
            if dirs.insert(current.clone()) {
                fs::DirBuilder::new().mode(0o700).create(&current)?;
            }
        }
        let mut target = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)?;
        require(io::copy(&mut reader.take(size + 1), &mut target)? == size)?;
        target.set_permissions(fs::Permissions::from_mode(mode))
    };
    // Never ask tar to unpack paths, links or file metadata. Interpret only
    // publisher-produced regular files and enforce the v1 runtime limits.
    let input = GzDecoder::new(bytes).take(MAX_BYTES + MAX_FILES as u64 * 8192);
    let mut archive = tar::Archive::new(input);
    for entry in archive.entries()? {
        let mut entry = entry?;
        require(entry.header().entry_type().is_file())?;
        let full = entry.path_bytes();
        let name = std::str::from_utf8(&full)
            .ok()
            .and_then(|s| s.strip_prefix("files/"))
            .ok_or(io::ErrorKind::InvalidData)?;
        relative(name)?;
        let dest = if projection.wrapper.is_some() {
            format!(".paperclip-repository/{name}")
        } else {
            name.to_owned()
        };
        let mode = entry.header().mode()?;
        require(matches!(mode, 0o444 | 0o555))?;
        write(&dest, mode, entry.size(), &mut entry)?;
    }
    if let Some(wrapper) = &projection.wrapper {
        write(
            "SKILL.md",
            0o444,
            wrapper.len() as u64,
            &mut wrapper.as_bytes(),
        )?;
        if let Some(policy) = &projection.policy {
            relative(policy)?;
            let mut source = regular(&root.join(".paperclip-repository").join(policy))?;
            let info = source.metadata()?;
            write(
                "agents/openai.yaml",
                info.mode() & 0o555,
                info.len(),
                &mut source,
            )?;
        }
    } else {
        require(projection.policy.is_none())?;
    }
    require(count == package.file_count && remaining == 0)?;
    for dir in dirs {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o555))?;
    }
    Ok(())
}

fn upload_path(directory: &Path, id: &str) -> io::Result<PathBuf> {
    require(Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id))?;
    Ok(directory.join(id))
}

pub fn deliver(input: impl Read) -> io::Result<Value> {
    let request: Request = serde_json::from_reader(input.take(MAX_ARCHIVE))?;
    require(
        request.schema == "paperclip.runtime-skill-packages.v1" && request.workspace.is_absolute(),
    )?;
    let relative = request
        .filesystem_root
        .strip_prefix(&request.workspace)
        .ok()
        .and_then(Path::to_str)
        .ok_or(io::ErrorKind::InvalidInput)?;
    let root = directory(&request.workspace.canonicalize()?, relative)?;
    let skills = directory(&root, "context/skills")?;
    let uploads = directory(&root, "context/skill-uploads")?;
    let mut packages = HashMap::new();
    for package in &request.packages {
        require(
            digest(&package.digest)
                && digest(&package.archive_sha256)
                && !package.version_id.is_empty()
                && (1..=MAX_FILES).contains(&package.file_count)
                && package.total_bytes <= MAX_BYTES
                && (1..=MAX_ARCHIVE).contains(&package.archive_bytes)
                && packages.insert(package.index, package).is_none(),
        )?;
    }
    for id in request.discard {
        remove(&upload_path(&uploads, &id)?)?;
    }
    // Kernel leases disappear on process death. A failed transfer never
    // exposes a partial tree or leaves a lock that needs owner recovery.
    let lock = File::open(&skills)?;
    lock.lock()?;
    for upload in request.uploads {
        let path = upload_path(&uploads, &upload.id)?;
        let mut bytes = Vec::new();
        let file = regular(&path)?;
        fs::remove_file(path)?;
        let size = file.metadata()?.len();
        require(size <= MAX_ARCHIVE && digest(&upload.archive_sha256))?;
        file.take(size + 1).read_to_end(&mut bytes)?;
        require(
            bytes.len() as u64 == size
                && format!("{:x}", Sha256::digest(&bytes)) == upload.archive_sha256,
        )?;
        for projection in upload.projections {
            let package = packages
                .get(&projection.index)
                .ok_or(io::ErrorKind::InvalidData)?;
            require(
                package.archive_bytes == size && package.archive_sha256 == upload.archive_sha256,
            )?;
            Slot::new(&skills, package).publish(package, &bytes, &projection)?;
        }
    }
    let missing: Vec<_> = request
        .packages
        .iter()
        .filter(|p| !Slot::new(&skills, p).ready(p))
        .map(|p| p.index)
        .collect();
    Ok(json!({"missing":missing}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use std::os::unix::fs::symlink;

    struct Host(PathBuf);
    impl Host {
        fn new() -> Self {
            let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
            fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn request(&self, digest: &str, archive: &[u8]) -> Value {
            let hash = format!("{:x}", Sha256::digest(archive));
            json!({
                "schema":"paperclip.runtime-skill-packages.v1", "workspace":self.0,
                "filesystemRoot":self.0.join("filesystem"),
                "packages":[{"index":0,"versionId":digest,"digest":digest,
                    "archiveSha256":hash,"archiveBytes":archive.len(),"fileCount":1,"totalBytes":4}]
            })
        }

        fn stage(&self, request: &Value, archive: &[u8]) -> Value {
            let id = Uuid::new_v4().to_string();
            fs::write(
                self.0.join("filesystem/context/skill-uploads").join(&id),
                archive,
            )
            .unwrap();
            let mut install = request.clone();
            install["uploads"] = json!([{"id":id,"archiveSha256":request["packages"][0]["archiveSha256"],
                "projections":[{"index":0}]}]);
            install
        }
    }
    impl Drop for Host {
        fn drop(&mut self) {
            remove(&self.0).unwrap();
        }
    }

    fn run(request: &Value) -> io::Result<Value> {
        deliver(serde_json::to_vec(request)?.as_slice())
    }

    fn archive(file: &str, kind: tar::EntryType, content: &[u8]) -> Vec<u8> {
        let mut tar = tar::Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(kind);
        header.set_mode(0o444);
        header.set_size(content.len() as u64);
        header.as_mut_bytes()[..file.len()].copy_from_slice(file.as_bytes());
        header.set_cksum();
        tar.append(&header, content).unwrap();
        tar.into_inner().unwrap().finish().unwrap()
    }

    #[test]
    fn rejects_links_escape_size_mismatch_and_interrupted_bytes_before_publication() {
        let host = Host::new();
        let digest = "a".repeat(64);
        for bytes in [
            archive("files/../SKILL.md", tar::EntryType::Regular, b"body"),
            archive("files/SKILL.md", tar::EntryType::Symlink, b"body"),
            archive("files/SKILL.md", tar::EntryType::Link, b"body"),
            archive("files/SKILL.md", tar::EntryType::Regular, b"larger"),
        ] {
            let request = host.request(&digest, &bytes);
            assert_eq!(run(&request).unwrap(), json!({"missing":[0]}));
            assert!(run(&host.stage(&request, &bytes)).is_err());
            assert_eq!(run(&request).unwrap(), json!({"missing":[0]}));
        }
        let bytes = archive("files/SKILL.md", tar::EntryType::Regular, b"body");
        let request = host.request(&digest, &bytes);
        assert!(run(&host.stage(&request, &bytes[..8])).is_err());
        let mut corrupted = bytes.clone();
        corrupted[4] ^= 1;
        assert!(run(&host.stage(&request, &corrupted)).is_err());
        assert_eq!(
            run(&host.stage(&request, &bytes)).unwrap(),
            json!({"missing":[]})
        );
        let other = Host::new();
        let escaped = Host::new();
        symlink(&escaped.0, other.0.join("filesystem")).unwrap();
        assert!(run(&other.request(&digest, &bytes)).is_err());
        assert_eq!(fs::read_dir(&escaped.0).unwrap().count(), 0);
    }

    #[test]
    fn concurrent_installs_leave_both_versions_and_recover_an_interrupted_directory() {
        let host = Host::new();
        let v1 = archive("files/SKILL.md", tar::EntryType::Regular, b"old!");
        let v2 = archive("files/SKILL.md", tar::EntryType::Regular, b"new!");
        let before = host.request(&"a".repeat(64), &v1);
        let after = host.request(&"b".repeat(64), &v2);
        assert_eq!(run(&before).unwrap(), json!({"missing":[0]}));
        let slots = host.0.join("filesystem/context/skills");
        fs::create_dir(slots.join("0-aaaaaaaaaaaa.installing")).unwrap();
        std::thread::scope(|threads| {
            for request in [
                host.stage(&before, &v1),
                host.stage(&after, &v2),
                host.stage(&before, &v1),
            ] {
                threads.spawn(move || assert_eq!(run(&request).unwrap(), json!({"missing":[]})));
            }
        });
        assert_eq!(
            fs::read(slots.join("0-aaaaaaaaaaaa/SKILL.md")).unwrap(),
            b"old!"
        );
        assert_eq!(
            fs::read(slots.join("0-bbbbbbbbbbbb/SKILL.md")).unwrap(),
            b"new!"
        );
        assert_eq!(run(&before).unwrap(), json!({"missing":[]}));
        assert_eq!(run(&after).unwrap(), json!({"missing":[]}));
    }

    #[test]
    fn projects_the_pinned_repository_wrapper_beside_unchanged_repository_bytes() {
        let host = Host::new();
        let archive = archive(
            "files/docs/agents/openai.yaml",
            tar::EntryType::Regular,
            b"data",
        );
        let mut request = host.request(&"a".repeat(64), &archive);
        request["packages"][0]["fileCount"] = json!(3);
        request["packages"][0]["totalBytes"] = json!(15);
        run(&request).unwrap();
        let mut install = host.stage(&request, &archive);
        install["uploads"][0]["projections"][0] =
            json!({"index":0,"wrapper":"wrapper","policy":"docs/agents/openai.yaml"});
        assert_eq!(run(&install).unwrap(), json!({"missing":[]}));
        let slot = host.0.join("filesystem/context/skills/0-aaaaaaaaaaaa");
        assert_eq!(fs::read(slot.join("SKILL.md")).unwrap(), b"wrapper");
        assert_eq!(fs::read(slot.join("agents/openai.yaml")).unwrap(), b"data");
        assert_eq!(
            fs::read(slot.join(".paperclip-repository/docs/agents/openai.yaml")).unwrap(),
            b"data"
        );
    }
}
