"""Process-group teardown helper for pexpect-driven PTY tests."""

import os
import signal
import time


def child_pgid(child):
    """Return the child's process group ID when it is isolated from ours."""
    pid = getattr(child, "pid", None)
    if not isinstance(pid, int) or pid <= 0:
        return None
    try:
        pgid = os.getpgid(pid)
    except ProcessLookupError:
        # pexpect spawns children via setsid(), so pgid == pid even if the
        # leader exited before getpgid() ran while descendants remain alive.
        pgid = pid
    except OSError:
        return None
    if pgid <= 0 or pgid == os.getpgrp():
        return None
    return pgid


def _wait_pgid_exit(pgid, timeout):
    deadline = time.monotonic() + timeout
    while True:
        try:
            os.killpg(pgid, 0)
        except (ProcessLookupError, PermissionError):
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)


def close_pty_tree(child, pgid=None, *, grace=1.5, kill_wait=3.0):
    """Close a pexpect child and wait until its entire process group exits.

    dsh-tui launches a child host process which in turn spawns backend workers
    (codex, mock agy). pexpect's child.close(force=True) only signals and reaps
    the top-level launcher PID, leaving descendants free to write into the
    temporary HOME directory while tempfile.TemporaryDirectory() calls rmtree().
    """
    if pgid is None:
        pgid = child_pgid(child)
    elif pgid <= 0 or pgid == os.getpgrp():
        pgid = None

    if pgid is not None:
        try:
            os.killpg(pgid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass

    try:
        child.close(force=True)
    finally:
        if pgid is not None:
            still_alive = True
            try:
                os.killpg(pgid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                still_alive = False
            if still_alive and not _wait_pgid_exit(pgid, grace):
                try:
                    os.killpg(pgid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
                else:
                    _wait_pgid_exit(pgid, kill_wait)
