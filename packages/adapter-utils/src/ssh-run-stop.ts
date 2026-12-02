/** Linux SSH run containment. No credential or process environment is returned.
 * A subreaper keeps even detached, environment-cleared children attributable to
 * the run until cleanup. Missing Python/pidfd/procfs support fails closed. */
export const SSH_RUN_SUPERVISOR = String.raw`
import ctypes, os, signal, subprocess, sys
try:
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
        raise RuntimeError()
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    child_env = dict(os.environ)
    child_env.pop("PAPERCLIP_SSH_RUN_SUPERVISOR", None)
    child = subprocess.Popen(sys.argv[1:], env=child_env)
    code = None
    while True:
        try:
            pid, status = os.waitpid(-1, 0)
            if pid == child.pid:
                code = os.waitstatus_to_exitcode(status)
        except ChildProcessError:
            break
    sys.exit(code if code is not None and code >= 0 else 1)
except Exception:
    sys.stderr.write("SSH run supervision failed\n")
    sys.exit(1)
`;

export const SSH_RUN_STOP = String.raw`
import json, os, pwd, select, signal, sys, time
handles = {}
identities = {}
phase = 'preflight'
probe = 'preflight'
try:
    target = json.loads(sys.argv[1])
    assert pwd.getpwuid(os.geteuid()).pw_name == target['username']
    assert hasattr(os, 'pidfd_open') and hasattr(signal, 'pidfd_send_signal')
    uid = os.geteuid()
    # Hidden proc entries cannot establish absence of non-dumpable descendants.
    proc_mounts = [line.split() for line in open('/proc/mounts') if line.split()[1] == '/proc']
    assert proc_mounts
    assert not any(opt.startswith('hidepid=') and opt != 'hidepid=0'
                   for mount in proc_mounts for opt in mount[3].split(','))
    own = os.getpid()
    expected = {('PAPERCLIP_' + k).encode(): target[v].encode() for k,v in
                [('RUN_ID','runId'), ('COMPANY_ID','companyId'), ('AGENT_ID','agentId')]}
    assert not all(os.environ.get(k.decode(), '').encode() == v for k,v in expected.items())
    control_ancestors = {own}
    parent = os.getppid()
    while parent > 0 and parent not in control_ancestors:
        control_ancestors.add(parent)
        try:
            parent = int(open('/proc/' + str(parent) + '/stat').read().rsplit(')', 1)[1].split()[1])
        except FileNotFoundError: break
    def scan():
        global probe
        rows = {}
        for name in os.listdir('/proc'):
            if not name.isdigit(): continue
            pid = int(name)
            if pid in control_ancestors: continue
            try:
                p = '/proc/' + name
                # Non-dumpable processes can have root-owned proc directories
                # despite running under this login. Do not mistake them for absence.
                probe = 'process-status'
                status = open(p + '/status').read()
                uids = next(line.split()[1:] for line in status.splitlines() if line.startswith('Uid:'))
                if str(uid) not in uids: continue
                probe = 'effective-uid'
                if int(uids[1]) != uid: raise RuntimeError()
                probe = 'process-stat'
                stat = open(p + '/stat').read().rsplit(')', 1)[1].split()
                if stat[0] in ('Z', 'X'): continue
                probe = 'process-environment'
                env = dict(x.split(b'=', 1) for x in open(p + '/environ', 'rb').read().split(b'\0') if b'=' in x)
                rows[pid] = (int(stat[1]), stat[19], all(env.get(k) == v for k,v in expected.items()),
                             env.get(b'PAPERCLIP_SSH_RUN_SUPERVISOR') == target['runId'].encode())
            except (FileNotFoundError, ProcessLookupError): continue
        return rows
    def freeze(pid, identity):
        if pid in handles: return
        fd = os.pidfd_open(pid)
        try:
            # Revalidate after opening: pidfd then protects the signal from PID reuse.
            stat = open('/proc/' + str(pid) + '/stat').read().rsplit(')', 1)[1].split()
            if stat[19] != identity[1]: raise RuntimeError()
            signal.pidfd_send_signal(fd, signal.SIGSTOP)
            handles[pid] = fd
            identities[pid] = identity[1]
            until = time.monotonic() + 2
            while True:
                try:
                    state = open('/proc/' + str(pid) + '/stat').read().rsplit(')', 1)[1].split()[0]
                    if state in ('T', 't', 'Z', 'X'): break
                except FileNotFoundError: break
                assert time.monotonic() < until
                time.sleep(0.005)
        except (FileNotFoundError, ProcessLookupError):
            if pid not in handles: os.close(fd)
        except Exception:
            if pid not in handles: os.close(fd)
            raise
    phase = 'initial-scan'
    rows = scan()
    # The observer must never be launched inside the run it is terminating.
    assert own not in rows or not rows[own][2]
    supervisors = {p for p,r in rows.items() if r[2] and r[3]}
    owned = {p for p,r in rows.items() if r[2]}
    deadline = time.monotonic() + 8
    # Freeze discovered processes and rescan until no descendant can still fork.
    while True:
        phase = 'freeze'
        for pid in owned:
            if pid in rows: freeze(pid, rows[pid])
        phase = 'descendant-scan'
        rows = scan()
        found = owned | {p for p,r in rows.items() if r[2] or r[0] in owned}
        if found == owned: break
        owned = found
        assert time.monotonic() < deadline
    phase = 'account-quiescence'
    if not supervisors:
        # Historical executions lack a subreaper. Absence of a run marker alone
        # cannot exclude detached children with a cleared environment. Require
        # actual account quiescence, excluding only this SSH control ancestry.
        assert not (set(rows) - owned)
    phase = 'terminate'
    for fd in handles.values():
        try: signal.pidfd_send_signal(fd, signal.SIGKILL)
        except OSError: pass
    for fd in handles.values():
        poll = select.poll(); poll.register(fd, select.POLLIN)
        assert poll.poll(max(1, int((deadline - time.monotonic()) * 1000)))
    phase = 'final-scan'
    remaining = scan()
    assert not any(r[2] or p in owned for p,r in remaining.items())
    print(json.dumps({'schema':'paperclip.ssh-stop.v1', **target, 'state':'stopped', 'uid':uid,
                      'method':'subreaper' if supervisors else 'account-quiescence',
                      'processes':[{'pid':p, 'startTicks':identities[p]} for p in handles]}))
except Exception:
    # Unfreeze anything we did not successfully terminate; never strand work
    # frozen after a refused cleanup. Error details may contain private data.
    for fd in handles.values():
        try: signal.pidfd_send_signal(fd, signal.SIGCONT)
        except OSError: pass
    sys.stderr.write('SSH run stop could not be verified; phase=' + phase + '; probe=' + probe + '\n')
    sys.exit(1)
finally:
    for fd in handles.values(): os.close(fd)
`;
