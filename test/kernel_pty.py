"""Opt-in WSL regression using an isolated DSH_HOME, installed Codex and a mock agy."""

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
    trace = Path(home) / "calls.jsonl"
    active = env.get("DSH_AGY_PREWARM") == "active"
    prewarm = active or env.get("DSH_AGY_PREWARM") == "1"
    live = not prewarm and env.get("DSH_AGY_LIVE_CATALOG") == "1"
    elevated = live and env.get("AGY_FIXTURE_FULL") == "1"
    if active or elevated:
        prefs = Path(home) / ".dsh-tui/backends/antigravity/prefs.json"
        prefs.parent.mkdir(parents=True)
        prefs.write_text('{"mode":"full-access"}')
        env["AGY_FIXTURE_CONFIG"] = json.dumps([
            {"id": "mode", "currentValue": "default", "options": [{"value": "default", "name": "Default"}]}
        ])
    if prewarm or live:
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
        ["--backend", "antigravity" if live else "codex"],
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

    def read_calls():
        if not trace.exists():
            return []
        return [json.loads(row) for row in trace.read_text().splitlines(keepends=True) if row.endswith("\n")]

    def wait_call(method, start, full=False, exclude_pid=None):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            for call in read_calls()[start:]:
                if call["pid"] != exclude_pid and call["method"] == method and (not full or call["skipPermissions"]):
                    return call
            try:
                stream.feed(ch.read_nonblocking(65536, timeout=0.15))
            except pexpect.TIMEOUT:
                pass
        raise AssertionError(f"Missing {method}: {read_calls()}")

    try:
        wait("Say something")
        if live:
            start = len(read_calls())
            send("hello")
            send("\r")
            prompt = wait_call("session/prompt", start)
            wait("OK")
            start = len(read_calls())
        else:
            send("/ant")
            wait("Switch to the Antigravity")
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
            start = len(read_calls())
            send("/Antigravity")
            send("\r")
            wait("Kernel · Antigravity")
            print("PASS mixed-case forward switch", flush=True)
        if active:
            # The foreground session can also serve list calls before the prewarm timer fires.
            chat = wait_call("session/new", start, full=True)
            probe = wait_call("session/list", start, full=True, exclude_pid=chat["pid"])
            start = len(read_calls())
            send("/new")
            send("\r")
            creation = wait_call("session/new", start)
            assert creation["skipPermissions"] and probe["pid"] == creation["pid"], read_calls()
            print("PASS active full-access /new handoff", flush=True)
        send("/resume")
        send("\r")
        wait("fixture")
        send("\x1b[C")
        send("\x1b[B")
        send("\x04")
        wait("/resume, select")
        print("PASS native delete guide", flush=True)
        assert "Delete session" not in "\n".join(screen.display)
        if live:
            assert prompt["skipPermissions"] == elevated, read_calls()
            listings = [c for c in read_calls()[start:] if c["method"] == "session/list"]
            assert listings and all(c["pid"] == prompt["pid"] for c in listings), read_calls()
            print("PASS idle chat serves /resume", flush=True)
        if prewarm or live:
            send("\r")
            load = wait_call("session/load", 0)
            listings = [c for c in read_calls() if c["method"] == "session/list" and c["pid"] == load["pid"]]
            if env.get("DSH_AGY_LIVE_CATALOG") == "1":
                prior = [c for c in read_calls() if c["method"] == "session/new"][-1]
                assert load["pid"] != prior["pid"] and listings, read_calls()
                print("PASS separate resume with catalog validation", flush=True)
            else:
                assert len(listings) >= 3, read_calls()
                print("PASS catalog to resume handoff", flush=True)
            assert load["skipPermissions"] == (active or elevated), read_calls()
    finally:
        close_pty_tree(ch, pgid)
