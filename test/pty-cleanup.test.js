import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

const runExec = promisify(execFile)
const testDir = dirname(fileURLToPath(import.meta.url))

const PYTHON_REGRESSION = String.raw`
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, sys.argv[1])
from pty_cleanup import child_pgid, close_pty_tree


class FakePexpectChild:
    """Mimics pexpect.close(force=True): kills and reaps only the leader PID."""

    def __init__(self, proc, raise_on_close=False):
        self._proc = proc
        self.pid = proc.pid
        self._raise_on_close = raise_on_close

    def close(self, force=True):
        if self._proc.poll() is None:
            self._proc.kill()
        self._proc.wait(timeout=5)
        if self._raise_on_close:
            raise RuntimeError("boom on close")


def spawn_tree(home, descendant_code):
    ready = Path(home) / ".ready"
    launcher_code = (
        "import subprocess, sys, time; "
        f"subprocess.Popen([sys.executable, '-c', {descendant_code!r}]); "
        "time.sleep(30)"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", launcher_code],
        cwd=home,
        start_new_session=True,
    )
    deadline = time.monotonic() + 5
    while not ready.exists():
        if time.monotonic() >= deadline:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait(timeout=5)
            raise AssertionError("descendant did not start")
        time.sleep(0.01)
    return proc


# 1. Descendant flushing files on SIGTERM finishes before TemporaryDirectory exits.
with tempfile.TemporaryDirectory() as home:
    descendant = "\n".join([
        "import os, signal, time",
        "from pathlib import Path",
        f"home = Path({home!r})",
        "stopping = False",
        "def on_term(s, f):",
        "    global stopping",
        "    stopping = True",
        "signal.signal(signal.SIGTERM, on_term)",
        "(home / '.ready').write_text(str(os.getpid()))",
        "end = time.monotonic() + 10",
        "while not stopping and time.monotonic() < end:",
        "    time.sleep(0.01)",
        "time.sleep(0.12)",
        "d = home / '.dsh-tui'",
        "d.mkdir(exist_ok=True)",
        "(d / 'last-run.json').write_text('ok')",
        "(home / 'calls.jsonl').write_text('{}\\n')",
    ])
    proc = spawn_tree(home, descendant)
    child = FakePexpectChild(proc)
    pgid = child_pgid(child)
    assert pgid == proc.pid
    close_pty_tree(child, pgid, grace=1.5, kill_wait=2.0)
    try:
        os.killpg(pgid, 0)
        raise AssertionError("process group still alive after graceful close_pty_tree")
    except ProcessLookupError:
        pass
assert not Path(home).exists()

# 2. Stubborn descendant ignoring SIGTERM and writing continuously is SIGKILLed before rmtree.
with tempfile.TemporaryDirectory() as home:
    descendant = "\n".join([
        "import os, signal, time",
        "from pathlib import Path",
        f"home = Path({home!r})",
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
        "(home / '.ready').write_text(str(os.getpid()))",
        "i = 0",
        "while True:",
        "    try:",
        "        (home / f'late-{i % 5}.tmp').write_text('x')",
        "    except OSError:",
        "        pass",
        "    i += 1",
        "    time.sleep(0.01)",
    ])
    proc = spawn_tree(home, descendant)
    child = FakePexpectChild(proc)
    pgid = child_pgid(child)
    assert pgid == proc.pid
    close_pty_tree(child, pgid, grace=0.15, kill_wait=2.0)
    try:
        os.killpg(pgid, 0)
        raise AssertionError("stubborn process group still alive after SIGKILL escalation")
    except ProcessLookupError:
        pass
assert not Path(home).exists()

# 3. Safety guard refuses caller's own process group, and close() errors are never swallowed.
class SelfPgrpChild:
    pid = os.getpid()

assert child_pgid(SelfPgrpChild()) is None

with tempfile.TemporaryDirectory() as home:
    descendant = "\n".join([
        "import os, signal, time",
        "from pathlib import Path",
        f"home = Path({home!r})",
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
        "(home / '.ready').write_text(str(os.getpid()))",
        "time.sleep(30)",
    ])
    proc = spawn_tree(home, descendant)
    child = FakePexpectChild(proc, raise_on_close=True)
    pgid = child_pgid(child)
    raised = False
    try:
        close_pty_tree(child, pgid, grace=0.1, kill_wait=2.0)
    except RuntimeError as exc:
        raised = str(exc) == "boom on close"
    assert raised, "close() exception must propagate"
    try:
        os.killpg(pgid, 0)
        raise AssertionError("process group not cleaned after close() exception")
    except ProcessLookupError:
        pass
assert not Path(home).exists()

print("PTY_CLEANUP_OK")
`

test('close_pty_tree reaps descendant writers before TemporaryDirectory cleanup and preserves close errors', async () => {
  const { stdout } = await runExec('python3', ['-B', '-c', PYTHON_REGRESSION, testDir], { timeout: 20_000 })
  assert.equal(stdout.trim(), 'PTY_CLEANUP_OK')
})
