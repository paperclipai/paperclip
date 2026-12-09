//! Which local process sits behind a loopback request: the peer classification the implicit
//! board depends on. A loopback peer is an operator only when its process ancestry is visible
//! and belongs to no agent run; otherwise it fails closed to `agent_run`, and on a platform
//! that cannot inspect processes at all it reports `unsupported` (which grants, as the
//! reference does there).

use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::path::Path;

/// The environment variables a spawned run carries; any ancestor with one set to a value that
/// is not this server's own belongs to an agent run.
const AGENT_RUN_MARKERS: [&str; 4] = [
    "CLIPPY_RUN_ID",
    "CLIPPY_AGENT_ID",
    "CLIPPY_AGENT_KEY_ID",
    "CLIPPY_RUNNER_INSTANCE_ID",
];

const RUNNER_DAEMON_EXECUTABLE: &str = "clippy-runnerd";
const MAX_ANCESTRY_DEPTH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Classification {
    Operator,
    AgentRun,
    Unsupported,
}

/// A loopback peer: the address and port it connected from, and the local endpoint of ours it
/// reached (needed to find the connection in `/proc/net`).
pub struct PeerSocket {
    pub remote_address: String,
    pub remote_port: u16,
    pub local_address: String,
    pub local_port: u16,
}

pub fn normalize_loopback_address(address: &str) -> String {
    let lower = address.to_lowercase();
    if lower.starts_with("::ffff:") && lower.contains('.') {
        return lower["::ffff:".len()..].to_owned();
    }
    if lower == "0:0:0:0:0:0:0:1" {
        return "::1".to_owned();
    }
    lower
}

/// `/proc/net` address text: IPv4 is one little-endian hex word; IPv6 four words with each
/// byte pair swapped, folding to the loopback shorthands the reference normalizes to.
fn decode_proc_net_address(hex: &str) -> Option<String> {
    let byte_at = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    match hex.len() {
        8 => {
            let b: Vec<u8> = (0..4).map(|i| byte_at(i * 2)).collect::<Option<_>>()?;
            Some(format!("{}.{}.{}.{}", b[3], b[2], b[1], b[0]))
        }
        32 => {
            let mut bytes = [0u8; 16];
            for word in 0..4 {
                for slot in 0..4usize {
                    // The hex word stores its four bytes little-endian.
                    bytes[word * 4 + slot] = byte_at(word * 8 + (3 - slot) * 2)?;
                }
            }
            if bytes[0..10].iter().all(|b| *b == 0) && bytes[10] == 0xff && bytes[11] == 0xff {
                return Some(format!(
                    "{}.{}.{}.{}",
                    bytes[12], bytes[13], bytes[14], bytes[15]
                ));
            }
            if bytes[0..15].iter().all(|b| *b == 0) && bytes[15] == 1 {
                return Some("::1".to_owned());
            }
            let groups: Vec<String> = (0..8)
                .map(|i| format!("{:x}", u16::from_be_bytes([bytes[i * 2], bytes[i * 2 + 1]])))
                .collect();
            Some(groups.join(":"))
        }
        _ => None,
    }
}

struct SocketMatch {
    inode: String,
    uid: u32,
}

/// The `/proc/net/<tcp|tcp6>` row whose local endpoint is the peer and whose remote endpoint is
/// our listening socket: the connection as seen from our side of it.
fn find_socket_in_proc_net(
    table: &str,
    peer: (&str, u16),
    server: (&str, u16),
) -> Option<SocketMatch> {
    for line in table.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 10 {
            continue;
        }
        let Some((local_hex, local_port_hex)) = fields[1].split_once(':') else {
            continue;
        };
        let Some((remote_hex, remote_port_hex)) = fields[2].split_once(':') else {
            continue;
        };
        let (Ok(local_port), Ok(remote_port)) = (
            u16::from_str_radix(local_port_hex, 16),
            u16::from_str_radix(remote_port_hex, 16),
        ) else {
            continue;
        };
        if local_port != peer.1 || remote_port != server.1 {
            continue;
        }
        let (Some(local), Some(remote)) = (
            decode_proc_net_address(local_hex),
            decode_proc_net_address(remote_hex),
        ) else {
            continue;
        };
        if local != peer.0 || remote != server.0 {
            continue;
        }
        if fields[9] != "0" {
            return Some(SocketMatch {
                inode: fields[9].to_owned(),
                uid: fields[7].parse().unwrap_or(u32::MAX),
            });
        }
    }
    None
}

/// The real uid of a process, from its status file.
fn uid_of(pid: u32) -> Option<u32> {
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let line = status.lines().find(|l| l.starts_with("Uid:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

pub struct ProcessInfo {
    pub ppid: i64,
    pub executable: Option<String>,
    pub environment: HashMap<String, String>,
}

/// The ppid from `/proc/<pid>/stat`, which places it after the comm in parentheses.
fn parent_pid(stat: &str) -> Option<i64> {
    let after = stat.rsplit_once(')')?.1;
    after.split_whitespace().nth(1)?.parse().ok()
}

fn process_info(pid: u32) -> Option<ProcessInfo> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let ppid = parent_pid(&stat)?;
    let cmdline = std::fs::read_to_string(format!("/proc/{pid}/cmdline")).unwrap_or_default();
    let environ = std::fs::read_to_string(format!("/proc/{pid}/environ")).unwrap_or_default();
    Some(ProcessInfo {
        ppid,
        executable: cmdline
            .split('\0')
            .next()
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
        environment: environ
            .split('\0')
            .filter_map(|entry| entry.split_once('='))
            .filter(|(k, _)| !k.is_empty())
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect(),
    })
}

enum Owner {
    /// No `/proc/net` row: the socket is gone, or the peer is not loopback.
    None,
    Pid(u32),
    /// Same-user processes this server cannot read descriptors of.
    Candidates(Vec<u32>),
}

/// Map the socket to the process holding it, scanning every process's open descriptors;
/// unreadable descriptor directories of same-user processes become candidates.
fn find_peer_pid(socket: &PeerSocket) -> Result<Owner, ()> {
    let peer = normalize_loopback_address(&socket.remote_address);
    let server = normalize_loopback_address(&socket.local_address);
    let find = |tables: &[String]| {
        tables.iter().find_map(|table| {
            find_socket_in_proc_net(
                table,
                (peer.as_str(), socket.remote_port),
                (server.as_str(), socket.local_port),
            )
        })
    };
    let mut tables = Vec::new();
    for name in ["/proc/net/tcp", "/proc/net/tcp6"] {
        if let Ok(table) = std::fs::read_to_string(name) {
            tables.push(table);
        }
    }
    if tables.is_empty() {
        return Err(());
    }
    let Some(entry) = find(&tables) else {
        return Ok(Owner::None);
    };
    let key = format!("socket:[{}]", entry.inode);
    let wanted: HashSet<&str> = HashSet::from([key.as_str()]);
    let my_pid = std::process::id();
    let my_uid = uid_of(my_pid).ok_or(())?;
    let mut owners: HashMap<String, u32> = HashMap::new();
    let mut hidden: Vec<u32> = Vec::new();
    let mut others: Vec<u32> = std::fs::read_dir("/proc")
        .map_err(|_| ())?
        .flatten()
        .filter_map(|entry| entry.file_name().to_str().and_then(|n| n.parse().ok()))
        .filter(|pid| *pid != my_pid)
        .collect();
    others.sort_unstable();
    for pid in std::iter::once(my_pid).chain(others) {
        if !owners.is_empty() {
            break;
        }
        let fds = match std::fs::read_dir(format!("/proc/{pid}/fd")) {
            Ok(entries) => entries.flatten().collect::<Vec<_>>(),
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                if uid_of(pid) == Some(my_uid) {
                    hidden.push(pid);
                }
                Vec::new()
            }
            Err(_) => Vec::new(),
        };
        for fd in fds {
            let Ok(link) = std::fs::read_link(fd.path()) else {
                continue;
            };
            let Some(link) = link.to_str() else { continue };
            if wanted.contains(link) && !owners.contains_key(link) {
                owners.insert(link.to_owned(), pid);
            }
        }
    }
    if let Some(pid) = owners.get(&key) {
        return Ok(Owner::Pid(*pid));
    }
    // The holder's descriptors are hidden from us. The row must still be the same connection,
    // still owned by our user, for the candidates to count.
    let mut fresh = Vec::new();
    for name in ["/proc/net/tcp", "/proc/net/tcp6"] {
        if let Ok(table) = std::fs::read_to_string(name) {
            fresh.push(table);
        }
    }
    if fresh.is_empty() {
        return Err(());
    }
    match find(&fresh) {
        Some(current) if current.inode == entry.inode && entry.uid == my_uid => {
            Ok(Owner::Candidates(hidden))
        }
        _ => Ok(Owner::None),
    }
}

/// The server's own ancestry: classifications never walk past the server's process tree.
pub fn server_ancestry(server_pid: u32) -> HashSet<u32> {
    let mut stop: HashSet<u32> = HashSet::from([server_pid]);
    let mut current = server_pid;
    for _ in 0..MAX_ANCESTRY_DEPTH {
        if current <= 1 {
            break;
        }
        let Some(info) = process_info(current) else {
            break;
        };
        let Ok(parent) = u32::try_from(info.ppid) else {
            break;
        };
        stop.insert(parent);
        current = parent;
    }
    stop
}

fn base_name(executable: &str) -> &str {
    Path::new(executable)
        .file_name()
        .map(|n| n.to_str().unwrap_or(executable))
        .unwrap_or(executable)
}

/// Any ancestor that is the runner daemon (but not the peer itself), or that carries a run
/// marker with a value this server does not carry itself, makes the chain an agent run's.
fn chain_belongs_to_agent_run(chain: &[ProcessInfo], server_env: &HashMap<String, String>) -> bool {
    chain.iter().enumerate().any(|(index, entry)| {
        if entry
            .executable
            .as_ref()
            .is_some_and(|e| base_name(e) == RUNNER_DAEMON_EXECUTABLE)
        {
            return index > 0;
        }
        AGENT_RUN_MARKERS.iter().any(|key| {
            entry.environment.get(*key).is_some_and(|value| {
                !value.is_empty()
                    && server_env.get(*key).map(String::as_str) != Some(value.as_str())
            })
        })
    })
}

/// The same check against this server's own environment.
pub fn chain_belongs_to_agent_run_for_server(chain: &[ProcessInfo]) -> bool {
    let server_env: HashMap<String, String> = AGENT_RUN_MARKERS
        .iter()
        .filter_map(|key| std::env::var(key).ok().map(|v| (key.to_string(), v)))
        .collect();
    chain_belongs_to_agent_run(chain, &server_env)
}

/// The ancestry of a pid up to the closest stop pid (exclusive); `None` when the chain leaves
/// the visible tree before reaching either the server or init.
pub fn ancestry(pid: u32, stop_at: &HashSet<u32>) -> Option<Vec<ProcessInfo>> {
    let mut chain = Vec::new();
    let mut current = pid;
    for _ in 0..MAX_ANCESTRY_DEPTH {
        if current <= 1 || stop_at.contains(&current) {
            break;
        }
        let info = process_info(current)?;
        current = u32::try_from(info.ppid).ok()?;
        chain.push(info);
    }
    if chain.is_empty() && !stop_at.contains(&pid) {
        None
    } else {
        Some(chain)
    }
}

/// Classify the loopback peer behind `socket`. Linux inspects `/proc`; other platforms report
/// `unsupported`. Any inspection failure answers `agent_run` (fail closed).
pub fn classify(socket: &PeerSocket, server_pid: u32) -> Classification {
    if !cfg!(target_os = "linux") {
        return Classification::Unsupported;
    }
    classify_inner(socket, server_pid).unwrap_or(Classification::AgentRun)
}

fn classify_inner(socket: &PeerSocket, server_pid: u32) -> Result<Classification, ()> {
    let owner = find_peer_pid(socket)?;
    let stop_at = server_ancestry(server_pid);
    let operator_pid = |pid: u32, minimum_chain: usize| -> Result<bool, ()> {
        if stop_at.contains(&pid) {
            return Ok(true);
        }
        let Some(chain) = ancestry(pid, &stop_at) else {
            return Ok(false);
        };
        if chain.len() < minimum_chain {
            return Ok(false);
        }
        Ok(!chain_belongs_to_agent_run_for_server(&chain))
    };
    Ok(match owner {
        Owner::None => Classification::AgentRun,
        Owner::Pid(pid) => {
            if operator_pid(pid, 0)? {
                Classification::Operator
            } else {
                Classification::AgentRun
            }
        }
        Owner::Candidates(candidates) => {
            if !candidates.is_empty()
                && candidates
                    .iter()
                    .all(|pid| operator_pid(*pid, 2).unwrap_or(false))
            {
                Classification::Operator
            } else {
                Classification::AgentRun
            }
        }
    })
}

/// Whether the peer may take the implicit local board: operator or unsupported, not agent run.
pub fn grants_implicit_board(socket: &PeerSocket, server_pid: u32) -> bool {
    grants_classification(classify(socket, server_pid))
}

/// Unsupported platforms grant, like the reference does there.
pub fn grants_classification(classification: Classification) -> bool {
    classification != Classification::AgentRun
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_shorthands_normalize() {
        assert_eq!(normalize_loopback_address("::ffff:127.0.0.1"), "127.0.0.1");
        assert_eq!(normalize_loopback_address("0:0:0:0:0:0:0:1"), "::1");
        assert_eq!(normalize_loopback_address("127.0.0.1"), "127.0.0.1");
    }

    #[test]
    fn proc_net_rows_match_both_families() {
        // A real IPv4 row: local 127.0.0.1:5432 remote 127.0.0.1:41152, inode 12345.
        let table = "  sl  local_address remote_address st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:1538 0100007F:A0C0 01 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0\n";
        let found = find_socket_in_proc_net(table, ("127.0.0.1", 5432), ("127.0.0.1", 41152))
            .expect("the row");
        assert_eq!(found.inode, "12345");
        assert_eq!(found.uid, 1000);
        assert!(
            find_socket_in_proc_net(table, ("127.0.0.1", 9999), ("127.0.0.1", 41152)).is_none()
        );
    }

    #[test]
    fn ipv6_loopback_row_decodes() {
        // ::1 as /proc/net stores it: each 32-bit word little-endian.
        let hex = "00000000000000000000000001000000";
        assert_eq!(decode_proc_net_address(hex).as_deref(), Some("::1"));
    }

    #[test]
    fn stat_parent_parses_past_the_parenthesized_comm() {
        assert_eq!(parent_pid("123 (clippy) S 456 0 0 0"), Some(456));
        assert_eq!(parent_pid("1 (systemd) S 0 0 0 0"), Some(0));
    }

    #[test]
    fn run_markers_in_an_ancestor_make_the_chain_an_agent_run() {
        let mut env = HashMap::new();
        env.insert("CLIPPY_RUN_ID".to_owned(), "r-1".to_owned());
        let chain = vec![ProcessInfo {
            ppid: 1,
            executable: Some("/bin/node".into()),
            environment: env,
        }];
        assert!(chain_belongs_to_agent_run(&chain, &HashMap::new()));
    }

    #[test]
    fn a_marker_matching_the_server_s_own_value_does_not_flag_the_chain() {
        let mut server_env = HashMap::new();
        server_env.insert("CLIPPY_RUN_ID".to_owned(), "srv-run".to_owned());
        let entry = |run_id: &str| ProcessInfo {
            ppid: 1,
            executable: Some("/bin/node".into()),
            environment: HashMap::from([("CLIPPY_RUN_ID".to_owned(), run_id.to_owned())]),
        };
        assert!(!chain_belongs_to_agent_run(
            &[entry("srv-run")],
            &server_env
        ));
        assert!(chain_belongs_to_agent_run(
            &[entry("other-run")],
            &server_env
        ));
        // An empty marker value never counts, even when the server carries none.
        assert!(!chain_belongs_to_agent_run(&[entry("")], &HashMap::new()));
    }

    #[test]
    fn unsupported_grants_the_implicit_board() {
        assert!(grants_classification(Classification::Unsupported));
        assert!(grants_classification(Classification::Operator));
        assert!(!grants_classification(Classification::AgentRun));
    }

    #[test]
    fn the_peer_itself_being_the_daemon_does_not_flag_the_chain() {
        let chain = vec![ProcessInfo {
            ppid: 1,
            executable: Some("/usr/local/bin/clippy-runnerd".into()),
            environment: HashMap::new(),
        }];
        assert!(!chain_belongs_to_agent_run(&chain, &HashMap::new()));
        let deeper = vec![
            ProcessInfo {
                ppid: 2,
                executable: Some("/bin/sh".into()),
                environment: HashMap::new(),
            },
            ProcessInfo {
                ppid: 1,
                executable: Some("clippy-runnerd".into()),
                environment: HashMap::new(),
            },
        ];
        assert!(chain_belongs_to_agent_run(&deeper, &HashMap::new()));
    }
}
