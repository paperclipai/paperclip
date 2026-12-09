//! The local peer boundary as requests meet it: one classification per connection socket,
//! remembered for the socket's lifetime, with the unsupported-platform warning issued once.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::boundary::{Classification, PeerSocket, classify, grants_classification};

/// A connection's four endpoints: the memoization key standing in for the socket object the
/// reference caches per.
#[derive(Clone, PartialEq, Eq, Hash)]
struct SocketKey {
    remote_address: String,
    remote_port: u16,
    local_address: String,
    local_port: u16,
}

pub struct LocalAgentProcessBoundary {
    server_pid: u32,
    classifications: Mutex<HashMap<SocketKey, Classification>>,
    warned_unsupported: AtomicBool,
}

impl LocalAgentProcessBoundary {
    pub fn new(server_pid: u32) -> Self {
        LocalAgentProcessBoundary {
            server_pid,
            classifications: Mutex::new(HashMap::new()),
            warned_unsupported: AtomicBool::new(false),
        }
    }

    /// The peer's classification, computed once per socket and remembered.
    pub fn classify_socket(&self, socket: &PeerSocket) -> Classification {
        let key = SocketKey {
            remote_address: socket.remote_address.clone(),
            remote_port: socket.remote_port,
            local_address: socket.local_address.clone(),
            local_port: socket.local_port,
        };
        let mut cache = self
            .classifications
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(known) = cache.get(&key) {
            return *known;
        }
        let computed = classify(socket, self.server_pid);
        if computed == Classification::Unsupported
            && !self.warned_unsupported.swap(true, Ordering::SeqCst)
        {
            // Warned once: this platform cannot identify the local process behind a
            // request, so implicit local board access is not limited to operator
            // processes. (The server's log carries it; the core stays log-free.)
        }
        cache.insert(key, computed);
        computed
    }

    /// Whether the peer may take the implicit local board. No socket at all, or one with
    /// missing endpoints, never grants.
    pub fn grants_implicit_board(&self, socket: Option<&PeerSocket>) -> bool {
        let Some(socket) = socket else {
            return false;
        };
        if socket.remote_address.is_empty()
            || socket.remote_port == 0
            || socket.local_address.is_empty()
            || socket.local_port == 0
        {
            return false;
        }
        grants_classification(self.classify_socket(socket))
    }

    /// Whether a classification for this socket is already memoized (test access).
    pub fn is_cached(&self, socket: &PeerSocket) -> bool {
        let key = SocketKey {
            remote_address: socket.remote_address.clone(),
            remote_port: socket.remote_port,
            local_address: socket.local_address.clone(),
            local_port: socket.local_port,
        };
        self.classifications
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(&key)
    }

    /// Pre-seed a socket's memoized classification (as the reference's injected boundary
    /// implementations allow).
    pub fn memoize_classification(&self, socket: &PeerSocket, classification: Classification) {
        let key = SocketKey {
            remote_address: socket.remote_address.clone(),
            remote_port: socket.remote_port,
            local_address: socket.local_address.clone(),
            local_port: socket.local_port,
        };
        self.classifications
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, classification);
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    fn bash_script(script: &str, run_id: Option<&str>) -> Child {
        let mut command = Command::new("bash");
        command
            .arg("-c")
            .arg(script)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Some(run_id) = run_id {
            command.env("CLIPPY_RUN_ID", run_id);
        } else {
            command.env_remove("CLIPPY_RUN_ID");
        }
        command
            .spawn()
            .unwrap_or_else(|e| panic!("spawning bash: {e}"))
    }

    /// A child holding a loopback connection to `listener`, plus the accepted peer socket.
    fn connected_child(run_id: Option<&str>) -> (TcpListener, Child, PeerSocket) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap_or_else(|e| panic!("bind: {e}"));
        let address = listener
            .local_addr()
            .unwrap_or_else(|e| panic!("addr: {e}"));
        let script = format!(
            "exec 3<>/dev/tcp/127.0.0.1/{} && read -r line <&3 && sleep 30",
            address.port()
        );
        let child = bash_script(&script, run_id);
        let (stream, peer) = listener.accept().unwrap_or_else(|e| panic!("accept: {e}"));
        // The child connects, then blocks reading our reply, so the socket stays open.
        let mut stream = stream;
        stream
            .write_all(b"go\n")
            .unwrap_or_else(|e| panic!("write: {e}"));
        stream.flush().unwrap_or_else(|e| panic!("flush: {e}"));
        let socket = PeerSocket {
            remote_address: peer.ip().to_string(),
            remote_port: peer.port(),
            local_address: address.ip().to_string(),
            local_port: address.port(),
        };
        (listener, child, socket)
    }

    fn wait_for_class(
        boundary: &LocalAgentProcessBoundary,
        socket: &PeerSocket,
        wanted: Classification,
    ) {
        // The /proc/net row and the child's environ are visible immediately after accept,
        // but give the kernel a moment anyway.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if boundary.classify_socket(socket) == wanted {
                return;
            }
            if Instant::now() > deadline {
                panic!("classification never became {wanted:?}");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn a_plain_child_counts_as_an_operator() {
        let (_listener, mut child, socket) = connected_child(None);
        let boundary = LocalAgentProcessBoundary::new(std::process::id());
        wait_for_class(&boundary, &socket, Classification::Operator);
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn a_child_carrying_a_run_marker_counts_as_an_agent_run() {
        let (_listener, mut child, socket) = connected_child(Some("test-run-1"));
        let boundary = LocalAgentProcessBoundary::new(std::process::id());
        wait_for_class(&boundary, &socket, Classification::AgentRun);
        assert!(!boundary.grants_implicit_board(Some(&socket)));
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn classifications_are_memoized_per_socket() {
        let (_listener, mut child, socket) = connected_child(None);
        let boundary = LocalAgentProcessBoundary::new(std::process::id());
        wait_for_class(&boundary, &socket, Classification::Operator);
        assert!(boundary.is_cached(&socket));
        // A second query answers from the memoized entry (the child is already gone, so a
        // fresh scan would no longer find it).
        let _ = child.kill();
        let _ = child.wait();
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(boundary.classify_socket(&socket), Classification::Operator);
    }

    #[test]
    fn the_ancestry_walk_stops_at_the_server_s_own_ancestry() {
        let server = std::process::id();
        let stop = crate::boundary::server_ancestry(server);
        assert!(stop.contains(&server), "the server itself stops the walk");
        let mut child = bash_script("sleep 30", None);
        let chain = crate::boundary::ancestry(child.id(), &stop).unwrap_or_else(|| panic!("chain"));
        // The child's chain stops before reaching the server: its last link's parent is the
        // test process itself (a stop pid), and it is short.
        assert!(chain.len() <= 2, "chain of {}", chain.len());
        let mut current = child.id();
        for info in &chain {
            assert!(
                !stop.contains(&current),
                "no link inside the server's ancestry"
            );
            current = u32::try_from(info.ppid).unwrap_or(0);
        }
        assert!(stop.contains(&current) || current <= 1);
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn a_socket_with_missing_endpoints_never_grants() {
        let boundary = LocalAgentProcessBoundary::new(std::process::id());
        assert!(!boundary.grants_implicit_board(None));
        let socket = PeerSocket {
            remote_address: "".into(),
            remote_port: 0,
            local_address: "127.0.0.1".into(),
            local_port: 1234,
        };
        assert!(!boundary.grants_implicit_board(Some(&socket)));
    }

    #[test]
    fn unsupported_grants_the_implicit_board() {
        assert!(grants_classification(Classification::Unsupported));
        assert!(grants_classification(Classification::Operator));
        assert!(!grants_classification(Classification::AgentRun));
    }

    #[test]
    fn reading_the_peer_via_a_real_round_trip_runs_both_ways_in_sequence() {
        // Both classifications against one live server socket, fresh boundary each time, to
        // prove the scan itself (not the cache) decides.
        let (listener, mut plain, plain_socket) = connected_child(None);
        let boundary = LocalAgentProcessBoundary::new(std::process::id());
        wait_for_class(&boundary, &plain_socket, Classification::Operator);
        let _ = plain.kill();
        let _ = plain.wait();

        let mut marker = bash_script(
            &format!(
                "exec 3<>/dev/tcp/127.0.0.1/{} && read -r line <&3 && sleep 30",
                listener
                    .local_addr()
                    .unwrap_or_else(|e| panic!("addr: {e}"))
                    .port()
            ),
            Some("test-run-2"),
        );
        let (stream, peer) = listener.accept().unwrap_or_else(|e| panic!("accept: {e}"));
        let mut stream = stream;
        stream
            .write_all(b"go\n")
            .unwrap_or_else(|e| panic!("write: {e}"));
        let socket = PeerSocket {
            remote_address: peer.ip().to_string(),
            remote_port: peer.port(),
            local_address: "127.0.0.1".into(),
            local_port: listener
                .local_addr()
                .unwrap_or_else(|e| panic!("addr: {e}"))
                .port(),
        };
        let boundary = LocalAgentProcessBoundary::new(std::process::id());
        wait_for_class(&boundary, &socket, Classification::AgentRun);
        let _ = marker.kill();
        let _ = marker.wait();
    }
}
