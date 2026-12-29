//! Reads the host process table: PID, parent, process group and start time.
//!
//! `paperclip-runner-core` forbids unsafe code. macOS exposes this table only
//! through libproc, so the two libproc calls live here, each checked against
//! the size the kernel reports. Linux reads `/proc` without unsafe code.

#![deny(unsafe_op_in_unsafe_fn)]

use std::collections::HashMap;

/// One process as the kernel reported it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ProcessEntry {
    pub pid: i32,
    pub ppid: i32,
    pub pgid: i32,
    /// Start time in a platform unit (macOS: microseconds since the epoch;
    /// Linux: clock ticks since boot). Compare only with the same host.
    pub started: u64,
    pub zombie: bool,
}

/// One read of the whole table.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub entries: Vec<ProcessEntry>,
    /// Listed processes that still exist but whose details could not be
    /// read. A caller must not treat them as exited.
    pub unreadable: Vec<i32>,
}

/// The result of reading one process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Read {
    Present(ProcessEntry),
    /// The process does not exist.
    Gone,
    /// The process may exist, but its details could not be read.
    Unreadable,
}

impl Read {
    pub fn entry(self) -> Option<ProcessEntry> {
        match self {
            Self::Present(entry) => Some(entry),
            Self::Gone | Self::Unreadable => None,
        }
    }
}

/// Lists every process. `None` when the table cannot be read at all, or on
/// an unsupported platform.
pub fn list() -> Option<Snapshot> {
    let mut snapshot = Snapshot::default();
    for pid in platform::pids()? {
        match read(pid) {
            Read::Present(entry) => snapshot.entries.push(entry),
            Read::Gone => {}
            Read::Unreadable => snapshot.unreadable.push(pid),
        }
    }
    Some(snapshot)
}

/// Reads one process.
pub fn read(pid: i32) -> Read {
    if pid <= 0 {
        return Read::Gone;
    }
    platform::read(pid).0
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scan {
    pub snapshot: Snapshot,
    sessions: HashMap<i32, i32>,
}

impl From<Snapshot> for Scan {
    fn from(snapshot: Snapshot) -> Self {
        Self {
            snapshot,
            sessions: HashMap::new(),
        }
    }
}

impl Scan {
    pub fn session(&self, pid: i32) -> Option<i32> {
        match self.sessions.get(&pid) {
            Some(sid) => Some(*sid).filter(|sid| *sid > 0),
            None => session(pid),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Known {
    ino: u64,
    entry: ProcessEntry,
    session: Option<i32>,
}

#[derive(Debug, Default)]
pub struct Scanner {
    known: HashMap<i32, Known>,
}

impl Scanner {
    pub fn scan(&mut self, full: bool, fresh: impl Fn(i32) -> bool) -> Option<Scan> {
        let listed = platform::listing()?;
        Some(self.scan_listed(listed, full, fresh, platform::read))
    }

    fn scan_listed(
        &mut self,
        listed: Vec<(i32, Option<u64>)>,
        full: bool,
        fresh: impl Fn(i32) -> bool,
        mut read: impl FnMut(i32) -> (Read, Option<i32>),
    ) -> Scan {
        let mut scan = Scan::default();
        let mut known = HashMap::with_capacity(listed.len());
        for (pid, ino) in listed.into_iter().filter(|(pid, _)| *pid > 0) {
            let kept = match ino {
                Some(ino) if !full && !fresh(pid) => self
                    .known
                    .get(&pid)
                    .filter(|known| known.ino == ino)
                    .copied(),
                _ => None,
            };
            let (entry, session) = match kept {
                Some(kept) => (kept.entry, kept.session),
                None => match read(pid) {
                    (Read::Present(entry), session) => (entry, session),
                    (Read::Gone, _) => continue,
                    (Read::Unreadable, _) => {
                        scan.snapshot.unreadable.push(pid);
                        continue;
                    }
                },
            };
            scan.snapshot.entries.push(entry);
            if let Some(session) = session {
                scan.sessions.insert(pid, session);
            }
            if let Some(ino) = ino {
                known.insert(
                    pid,
                    Known {
                        ino,
                        entry,
                        session,
                    },
                );
            }
        }
        self.known = known;
        scan
    }
}

/// The session a process belongs to. `None` when the process cannot be read,
/// or when its session is not visible here: a kernel thread, or a process
/// whose session leader is outside this PID namespace, reports session 0.
pub fn session(pid: i32) -> Option<i32> {
    if pid <= 0 {
        return None;
    }
    platform::session(pid).filter(|sid| *sid > 0)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{ProcessEntry, Read};
    use std::mem::{size_of, MaybeUninit};

    /// `SZOMB` from <sys/proc.h>.
    const SZOMB: u32 = 5;
    /// Room for processes started between counting and listing.
    const LIST_HEADROOM: usize = 256;

    pub(super) fn pids() -> Option<Vec<i32>> {
        // SAFETY: a null buffer of size zero asks only for the PID count.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        let capacity = usize::try_from(count).ok()?.checked_add(LIST_HEADROOM)?;
        let mut pids: Vec<libc::pid_t> = vec![0; capacity];
        let bytes = i32::try_from(capacity.checked_mul(size_of::<libc::pid_t>())?).ok()?;
        // SAFETY: `pids` owns `bytes` writable bytes for the call's duration.
        let listed = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        let listed = usize::try_from(listed).ok()?;
        if listed == 0 {
            return None;
        }
        pids.truncate(listed.min(capacity));
        Some(pids.into_iter().filter(|pid| *pid > 0).collect())
    }

    pub(super) fn listing() -> Option<Vec<(i32, Option<u64>)>> {
        Some(pids()?.into_iter().map(|pid| (pid, None)).collect())
    }

    pub(super) fn read(pid: i32) -> (Read, Option<i32>) {
        (read_info(pid), None)
    }

    fn read_info(pid: i32) -> Read {
        let mut info = MaybeUninit::<libc::proc_bsdinfo>::zeroed();
        let Ok(size) = i32::try_from(size_of::<libc::proc_bsdinfo>()) else {
            return Read::Unreadable;
        };
        // SAFETY: `info` is a zeroed `proc_bsdinfo` of exactly `size` bytes.
        let read = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                size,
            )
        };
        if read != size {
            // A short read with ESRCH means the process is gone. Anything
            // else leaves it unresolved.
            let error = std::io::Error::last_os_error();
            return if read <= 0 && error.raw_os_error() == Some(libc::ESRCH) {
                Read::Gone
            } else {
                Read::Unreadable
            };
        }
        // SAFETY: the kernel filled all `size` bytes, and every field is a
        // plain integer or byte array for which any bit pattern is valid.
        let info = unsafe { info.assume_init() };
        let (Ok(ppid), Ok(pgid)) = (i32::try_from(info.pbi_ppid), i32::try_from(info.pbi_pgid))
        else {
            return Read::Unreadable;
        };
        Read::Present(ProcessEntry {
            pid,
            ppid,
            pgid,
            started: info
                .pbi_start_tvsec
                .saturating_mul(1_000_000)
                .saturating_add(info.pbi_start_tvusec),
            zombie: info.pbi_status == SZOMB,
        })
    }

    pub(super) fn session(pid: i32) -> Option<i32> {
        // SAFETY: getsid reads no caller memory; it returns -1 on error.
        let sid = unsafe { libc::getsid(pid) };
        (sid > 0).then_some(sid)
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{ProcessEntry, Read};
    use std::os::unix::fs::DirEntryExt;

    pub(super) fn pids() -> Option<Vec<i32>> {
        Some(listing()?.into_iter().map(|(pid, _)| pid).collect())
    }

    pub(super) fn listing() -> Option<Vec<(i32, Option<u64>)>> {
        let entries = std::fs::read_dir("/proc").ok()?;
        Some(
            entries
                .filter_map(Result::ok)
                .filter_map(|entry| {
                    let pid = entry.file_name().to_str()?.parse::<i32>().ok()?;
                    Some((pid, Some(entry.ino())))
                })
                .collect(),
        )
    }

    pub(super) fn read(pid: i32) -> (Read, Option<i32>) {
        match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            Ok(stat) => (
                parse_stat(pid, &stat).map_or(Read::Unreadable, Read::Present),
                parse_session(&stat),
            ),
            // The process exited between listing and reading.
            Err(error)
                if error.kind() == std::io::ErrorKind::NotFound
                    || error.raw_os_error() == Some(3) =>
            {
                (Read::Gone, None)
            }
            Err(_) => (Read::Unreadable, None),
        }
    }

    /// `/proc/<pid>/stat` fields after the parenthesized command name, which
    /// may itself contain spaces and parentheses.
    pub(super) fn parse_stat(pid: i32, stat: &str) -> Option<ProcessEntry> {
        let rest = &stat[stat.rfind(')')? + 1..];
        let fields: Vec<&str> = rest.split_whitespace().collect();
        let state = *fields.first()?;
        Some(ProcessEntry {
            pid,
            ppid: fields.get(1)?.parse().ok()?,
            pgid: fields.get(2)?.parse().ok()?,
            started: fields.get(19)?.parse().ok()?,
            zombie: state == "Z" || state == "X",
        })
    }

    pub(super) fn session(pid: i32) -> Option<i32> {
        parse_session(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)
    }

    /// The session field of `/proc/<pid>/stat`. The kernel writes 0 when the
    /// session is not visible in the reader's PID namespace.
    pub(super) fn parse_session(stat: &str) -> Option<i32> {
        let rest = &stat[stat.rfind(')')? + 1..];
        rest.split_whitespace().nth(3)?.parse().ok()
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod platform {
    use super::Read;

    pub(super) fn pids() -> Option<Vec<i32>> {
        None
    }

    pub(super) fn listing() -> Option<Vec<(i32, Option<u64>)>> {
        None
    }

    pub(super) fn read(_pid: i32) -> (Read, Option<i32>) {
        (Read::Unreadable, None)
    }

    pub(super) fn session(_pid: i32) -> Option<i32> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn lists_this_process_with_its_parent_and_group() {
        let me = i32::try_from(std::process::id()).unwrap();
        let listed = list().expect("process table");
        let entry = listed
            .entries
            .iter()
            .find(|entry| entry.pid == me)
            .expect("self");
        assert_eq!(Read::Present(*entry), read(me));
        assert!(entry.ppid > 0);
        assert!(entry.pgid > 0);
        assert!(entry.started > 0);
        assert!(!entry.zombie);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn reports_an_exited_process_as_gone() {
        let mut child = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg("exit 0")
            .spawn()
            .unwrap();
        let pid = i32::try_from(child.id()).unwrap();
        child.wait().unwrap();
        assert_eq!(read(pid), Read::Gone);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn parses_linux_stat_with_spaces_and_parentheses_in_the_name() {
        let stat = "4242 (a (b) c) S 1 4200 4200 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0";
        let parsed = platform::parse_stat(4242, stat).unwrap();
        assert_eq!(
            (parsed.ppid, parsed.pgid, parsed.started, parsed.zombie),
            (1, 4200, 987654, false)
        );
        assert_eq!(platform::parse_session(stat), Some(4200));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reports_no_session_for_a_kernel_thread() {
        // A kernel thread, or a process whose session leader is outside this
        // PID namespace, reports session 0. rustix's getsid asserts a nonzero
        // session in debug builds, which panicked runnerd's lineage sampler.
        let stat = "2 (kthreadd) S 0 0 0 0 -1 2129984 0 0 0 0 0 0 0 0 20 0 1 0 9 0 0";
        assert_eq!(platform::parse_session(stat), Some(0));
        let kthreadd = std::fs::read_to_string("/proc/2/stat")
            .ok()
            .filter(|stat| stat.contains("(kthreadd)"));
        if kthreadd.is_some() {
            assert_eq!(session(2), None);
        }
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn reads_this_process_session() {
        let me = i32::try_from(std::process::id()).unwrap();
        assert!(session(me).is_some_and(|sid| sid > 0));
        assert_eq!(session(0), None);
        assert_eq!(session(-1), None);
    }

    fn fake(pid: i32, pgid: i32, started: u64) -> ProcessEntry {
        ProcessEntry {
            pid,
            ppid: 1,
            pgid,
            started,
            zombie: false,
        }
    }

    fn scan_counting(
        scanner: &mut Scanner,
        listed: &[(i32, Option<u64>)],
        table: &[(ProcessEntry, i32)],
        full: bool,
        fresh: &[i32],
    ) -> (Scan, Vec<i32>) {
        let mut reads = Vec::new();
        let scan = scanner.scan_listed(
            listed.to_vec(),
            full,
            |pid| fresh.contains(&pid),
            |pid| {
                reads.push(pid);
                table
                    .iter()
                    .find(|(entry, _)| entry.pid == pid)
                    .map_or((Read::Gone, None), |(entry, sid)| {
                        (Read::Present(*entry), Some(*sid))
                    })
            },
        );
        (scan, reads)
    }

    #[test]
    fn a_scanner_reads_only_new_changed_or_requested_processes() {
        let mut scanner = Scanner::default();
        let first = [(fake(10, 10, 1), 10), (fake(20, 20, 2), 20)];
        let listed = [(10, Some(100)), (20, Some(200))];
        let (scan, reads) = scan_counting(&mut scanner, &listed, &first, false, &[]);
        assert_eq!(reads, vec![10, 20]);
        assert_eq!(scan.snapshot.entries, vec![first[0].0, first[1].0]);
        assert_eq!(scan.session(20), Some(20));

        let second = [
            (fake(10, 10, 1), 10),
            (fake(20, 99, 2), 20),
            (fake(30, 30, 3), 30),
        ];
        let listed = [(10, Some(100)), (20, Some(200)), (30, Some(300))];
        let (scan, reads) = scan_counting(&mut scanner, &listed, &second, false, &[]);
        assert_eq!(reads, vec![30]);
        assert_eq!(scan.snapshot.entries[1].pgid, 20);

        let (scan, reads) = scan_counting(&mut scanner, &listed, &second, false, &[20]);
        assert_eq!(reads, vec![20]);
        assert_eq!(scan.snapshot.entries[1].pgid, 99);

        let (_, reads) = scan_counting(&mut scanner, &listed, &second, true, &[]);
        assert_eq!(reads, vec![10, 20, 30]);
    }

    #[test]
    fn a_scanner_reads_a_reused_pid_and_forgets_exited_processes() {
        let mut scanner = Scanner::default();
        let before = [(fake(10, 10, 1), 10), (fake(20, 20, 2), 20)];
        scan_counting(
            &mut scanner,
            &[(10, Some(100)), (20, Some(200))],
            &before,
            false,
            &[],
        );
        let after = [(fake(10, 10, 50), 10)];
        let (scan, reads) = scan_counting(&mut scanner, &[(10, Some(101))], &after, false, &[]);
        assert_eq!(reads, vec![10]);
        assert_eq!(scan.snapshot.entries, vec![after[0].0]);
        assert!(!scanner.known.contains_key(&20));
        let (_, reads) = scan_counting(
            &mut scanner,
            &[(10, Some(101)), (20, Some(200))],
            &[(fake(10, 10, 50), 10), (fake(20, 20, 60), 20)],
            false,
            &[],
        );
        assert_eq!(reads, vec![20]);
    }

    #[test]
    fn a_scanner_keeps_nothing_it_could_not_read_or_identify() {
        let mut scanner = Scanner::default();
        let mut reads = Vec::new();
        for _ in 0..2 {
            let scan = scanner.scan_listed(
                vec![(10, None), (20, Some(200))],
                false,
                |_| false,
                |pid| {
                    reads.push(pid);
                    if pid == 10 {
                        (Read::Present(fake(10, 10, 1)), None)
                    } else {
                        (Read::Unreadable, None)
                    }
                },
            );
            assert_eq!(scan.snapshot.entries, vec![fake(10, 10, 1)]);
            assert_eq!(scan.snapshot.unreadable, vec![20]);
        }
        assert_eq!(reads, vec![10, 20, 10, 20]);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_scanner_sees_this_process_as_list_and_session_do() {
        let me = i32::try_from(std::process::id()).unwrap();
        let mut scanner = Scanner::default();
        for full in [true, false] {
            let scan = scanner.scan(full, |_| false).expect("process table");
            let entry = scan
                .snapshot
                .entries
                .iter()
                .find(|entry| entry.pid == me)
                .expect("self");
            assert_eq!(Read::Present(*entry), read(me));
            assert_eq!(scan.session(me), session(me));
        }
    }
}
