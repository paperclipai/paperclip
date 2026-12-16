# SSH transfer and run cleanup

Workspace uploads and downloads handle errors on the receiving child process's
input stream. An early remote exit rejects the transfer and ends its local
children. It does not cause an unhandled stream error in the server.

Commands run through the SSH command-managed runner use a Linux child subreaper
when their explicit environment contains `PAPERCLIP_RUN_ID`,
`PAPERCLIP_COMPANY_ID` and `PAPERCLIP_AGENT_ID`. The subreaper retains detached
children, including children that clear their environment. Commands without the
complete identity keep their existing execution path.

Cancellation checks the stored run, task, agent, company, lease and SSH target
before it sends a stop command. It records a termination receipt only after the
remote stop proof matches that identity. A transport error or an incomplete proof
records failed cleanup. It does not prove that the run stopped.

Supervised execution requires Linux and Python 3. Stop verification also requires
Python's `os.pidfd_open` and `signal.pidfd_send_signal`, readable procfs process
identity, and permission to signal the owned processes. The stop helper pins each
process with a pidfd and checks its start time before it sends a signal. It
freezes and scans descendants before termination. It refuses to claim success
when account processes cannot be inspected or procfs hides processes. For an old
run without a subreaper, it requires account quiescence to exclude detached work
that has lost its identity. A remote host that cannot meet these requirements
needs operator recovery; a failed stop must not authorize continuation.
