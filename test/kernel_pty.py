"""Opt-in WSL regression using an isolated DSH_HOME, installed Codex and a mock agy."""

import json
import os
import tempfile
import time
from pathlib import Path

import pexpect
import pyte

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
    trace = Path(home) / "calls.jsonl"
    prewarm = env.get("DSH_AGY_PREWARM") == "1"
    if prewarm:
        token = Path(home) / ".gemini/antigravity-cli/antigravity-oauth-token"
        token.parent.mkdir(parents=True)
        token.write_text("fixture")
        env.update(AGY_FIXTURE_RPC_LOG=str(trace), AGY_FIXTURE_FRESH_ID="1")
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
        ["--backend", "codex"],
        cwd=home,
        env=env,
        dimensions=(40, 130),
        encoding="utf8",
        codec_errors="replace",
    )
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
        send("/ant")
        wait("Switch to the Antigravity kernel")
        send("\t")
        wait("/antigravity")
        send("\r")
        wait("Kernel · Antigravity")
        print("PASS installed Codex launchpad completion and switch", flush=True)
        send("/codex")
        wait("Switch to the Codex kernel")
        send("\r")
        wait("Kernel · Codex")
        print("PASS reverse switch", flush=True)
        send("/Antigravity")
        send("\r")
        wait("Kernel · Antigravity")
        print("PASS mixed-case forward switch", flush=True)
        send("/resume")
        send("\r")
        wait("fixture")
        send("\x1b[C")
        send("\x1b[B")
        send("\x04")
        wait("/resume, select")
        print("PASS native delete guide", flush=True)
        assert "Delete session" not in "\n".join(screen.display)
        if prewarm:
            send("\r")
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                calls = [json.loads(row) for row in trace.read_text().splitlines(keepends=True) if row.endswith("\n")]
                loads = [c for c in calls if c["method"] == "session/load"]
                if loads:
                    listings = [c for c in calls if c["method"] == "session/list"]
                    assert len(listings) >= 3
                    assert loads[-1]["pid"] == listings[-1]["pid"] == listings[-2]["pid"]
                    print("PASS catalog to resume handoff", flush=True)
                    break
                try:
                    stream.feed(ch.read_nonblocking(65536, timeout=0.15))
                except pexpect.TIMEOUT:
                    pass
            else:
                raise AssertionError("Missing warm session/load")
    finally:
        ch.close(force=True)
