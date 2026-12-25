"""An exact kernel shortcut must win over agy 1.6.4 /antigravity-guide."""

import json
import os
import tempfile
import time
from pathlib import Path

import pexpect
import pyte

from pty_cleanup import child_pgid, close_pty_tree

profile = Path(os.environ["DSH_HOME"]).resolve()
fixture = Path(__file__).with_name("agent.mjs").resolve()
with tempfile.TemporaryDirectory() as home:
    env = dict(
        os.environ,
        HOME=home,
        DSH_HOME=str(profile),
        TERM="xterm-256color",
        DSH_TUI_LANG="en",
        ANTIGRAVITY_EXECUTABLE=str(fixture),
        DSH_TUI_IMAGE_PROTOCOL="none",
    )
    (Path(home) / 'agy').symlink_to(fixture)
    env['PATH'] = home + os.pathsep + env['PATH']
    env['AGY_FIXTURE_GUIDE'] = '1'
    trace = Path(home) / "calls.jsonl"
    env["AGY_FIXTURE_RPC_LOG"] = str(trace)
    for key in [
        "CODEX_HOME",
        "AGENTS_HOME",
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
    ]:
        env.pop(key, None)
    ch = pexpect.spawn(
        "dsh-tui",
        ["--backend", "acp-agy"],
        cwd=home,
        env=env,
        dimensions=(40, 130),
        encoding="utf8",
        codec_errors="replace",
    )
    pgid = child_pgid(ch)
    screen = pyte.Screen(130, 40)
    stream = pyte.Stream(screen)

    def wait(label, timeout=25):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            try:
                stream.feed(ch.read_nonblocking(65536, timeout=0.15))
            except pexpect.TIMEOUT:
                pass
            if label in "\n".join(screen.display):
                return
        raise RuntimeError(label + "\n" + "\n".join(screen.display))

    def send(s):
        ch.send(s)
        time.sleep(0.3)

    try:
        wait("Say something")
        send("test")
        send("\r")
        wait("OK", 12)
        send("/antigravity")
        wait("Fixture guide", 8)
        send("\r")
        wait("Antigravity+", 10)
        assert sum(json.loads(line)["method"] == "session/prompt" for line in trace.read_text().splitlines()) == 1
        print("PASS native ACP shortcut with competing guide")
    finally:
        close_pty_tree(ch,pgid)
