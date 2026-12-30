"""Opt-in WSL end-to-end latency benchmark. See docs/idle-catalog.md."""
import argparse
import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import pexpect
import pyte
from pty_cleanup import child_pgid, close_pty_tree


def now():
    return time.monotonic_ns() // 1_000_000


def run(root, profile, mode, scenario, full, targets):
    home = root / 'home'
    trace = root / 'trace'
    trace.write_text('')
    if not (root/'ids').is_file() or home.is_symlink():
        raise ValueError('Expected isolated fixtures')
    prefs = home / '.dsh-tui/backends/antigravity/prefs.json'
    prefs.parent.mkdir(exist_ok=True, parents=True)
    prefs.write_text(json.dumps({'mode': 'full-access' if full else 'default'}))
    env = dict(os.environ, HOME=str(home), DSH_HOME=str(profile),
               DSH_AGY_PREWARM=mode, DSH_AGY_LIVE_CATALOG='1',
               ANTIGRAVITY_EXECUTABLE=str(root / 'agy'), AGY_CLI_DISABLE_AUTO_UPDATE='true',
               TERM='xterm-256color', DSH_TUI_LANG='en', DSH_TUI_IMAGE_PROTOCOL='none',
               BENCH_TRACE=str(trace), BENCH_IDS=str(root / 'ids'),
               NODE_OPTIONS='--require=' + json.dumps(str(Path(__file__).resolve().with_name('resume-trace.cjs'))))
    for name in list(env):
        if name.startswith(('CODEX', 'XDG_', 'GEMINI_API_KEY', 'AGENTS_HOME')):
            del env[name]
    app = profile / 'profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/bin/dsh-tui.js'
    start = now()
    c = pexpect.spawn(str(app), ['--backend', 'antigravity'], cwd=str(root / 'work/alpha'),
                      env=env, dimensions=(40, 130), encoding='utf8', codec_errors='replace')
    pgid = child_pgid(c)
    c.delaybeforesend = 0
    screen = pyte.Screen(130, 40)
    stream = pyte.Stream(screen)

    def view():
        return '\n'.join(line.rstrip() for line in screen.display if line.strip())

    def events():
        return [json.loads(line) for line in trace.read_text().splitlines(True) if line.endswith('\n')]

    def wait(test=None, seconds=25):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            try:
                stream.feed(c.read_nonblocking(65536, timeout=.015))
            except pexpect.TIMEOUT:
                pass
            if test and test():
                return now()
        if test:
            raise TimeoutError('Timeout waiting for ' + test.__code__.co_name + ' at line ' + str(test.__code__.co_firstlineno))

    def key(seq):
        c.send(seq)
        wait(seconds=.12)

    def move(test):
        for direction in ('A', 'B'):
            for _ in range(4):
                if test():
                    return
                key('\033[' + direction)
        if not test():
            raise RuntimeError('Could not locate target fixture in the list')

    try:
        results = []
        previous = 'alpha'
        wait(lambda: 'Say something' in view() and 'session/new=' in trace.read_text())
        if scenario == 'expired':
            wait(seconds=18)
        elif scenario == 'ready':
            wait(lambda: trace.read_text().count('session/list=') >= 2)
            wait(seconds=.6)
        for index, target in enumerate(targets):
            folder = 'beta' if target == 'OLIVE' else 'alpha'
            key('/resume')
            submit = now()
            c.send('\r')
            first = wait(lambda: 'Sessions in ' in view() and 'History only' in view())
            wait(lambda: folder in view())
            if 'Sessions in ' + folder + ' ' not in view():
                key('\033[D')
                move(lambda: 'Sessions in ' + folder + ' ' in view())
                key('\033[C')
            visible = wait(lambda: target in view())
            move(lambda: any('❯' in row and target in row for row in screen.display))
            enter = now()
            c.send('\r')
            history = wait(lambda: 'Sessions in ' not in view() and 'FRUIT' + target in view())
            c.send('checkinput')
            echo = wait(lambda: 'checkinput' in view(), 5)
            log = events()
            loads = [p for t,p,m,v in log if t >= enter and m == 'session/load' and v == target]
            if len(loads) != 1 or any(m == 'session/prompt' for _,_,m,_ in log):
                raise RuntimeError('Unexpected target, untracked load or submitted prompt')
            pid = loads[0]
            launched, permission = next((t,v) for t,p,m,v in log if p == pid and m == 'start')
            if permission != ('full' if full else 'ordinary'):
                raise RuntimeError('Permission mismatch')
            # A retained worker can replay the same session repeatedly.
            load = next(t for t,p,m,v in log if t >= enter and p == pid and m == 'session/load' and v == target)
            loaded = next(t for t,p,m,_ in log if t >= load and p == pid and m == 'session/load=')
            if loaded > echo:
                raise RuntimeError('History shown before the load completed; measure readiness separately')
            row = dict(mode=mode, scenario=scenario, full=full, n=index, target=target,
                       cross=folder != previous, navigation=enter-visible,
                       since_start=enter-start, first=first-submit, visible=visible-submit,
                       enter_history=history-enter, enter_echo=echo-enter, total=echo-submit,
                       before_load=load-enter, load=loaded-load, after_load=echo-loaded,
                       existing=launched < enter, workers=sum(m=='start' and t>=enter for t,p,m,v in log))
            previous = folder
            results.append(row)
            print(json.dumps(row), flush=True)
            key('\x15')
            wait(seconds=.35)
        return results
    finally:
        close_pty_tree(c, pgid)


def summarize(rows):
    print('Existing worker hits', sum(r['existing'] for r in rows), '/', len(rows), file=sys.stderr)
    for key, group in {
        'all': rows,
        'first': [r for r in rows if not r['n']],
        'later': [r for r in rows if r['n']],
        'later-local': [r for r in rows if r['n'] and not r['cross']],
        'cross': [r for r in rows if r['cross']],
        'hit': [r for r in rows if r['existing']],
        'miss': [r for r in rows if not r['existing']],
    }.items():
        if group:
            metrics = {k: statistics.median(r[k] for r in group)
                       for k in ['visible', 'enter_echo', 'total', 'before_load', 'load', 'after_load']}
            print(key, len(group), 'median ms', metrics, file=sys.stderr)


def benchmark(root, mode, full):
    rows = []
    for scenario, targets in [
        ('ready', ['PEACH', 'APPLE', 'OLIVE', 'PEACH', 'APPLE', 'OLIVE']),
        ('expired', ['APPLE', 'PEACH', 'OLIVE', 'APPLE']),
        ('immediate', ['PEACH', 'APPLE', 'OLIVE', 'PEACH']),
        ('ready', ['APPLE', 'PEACH', 'OLIVE', 'APPLE']),
    ]:
        rows.extend(run(root, root / 'profile', mode, scenario, full, targets))
    summarize(rows)


def main():
    parser = argparse.ArgumentParser(description='Three live seed prompts, then 18 read-only session switches.')
    parser.add_argument('--live', required=True, action='store_true')
    parser.add_argument('--full', action='store_true', help='Use full access only for replay of generated fixtures')
    parser.add_argument('--profile', type=Path, default=Path.home()/'.local/share/dst-agx/profile')
    parser.add_argument('--mode', choices=['0', 'passive'], default='passive')
    args = parser.parse_args()
    agy = shutil.which('agy')
    if not agy:
        parser.error('agy is required')
    with tempfile.TemporaryDirectory(prefix='agx-resume-') as tmp:
        root = Path(tmp)
        shutil.copytree(args.profile, root/'profile', symlinks=True)
        (root/'agy').symlink_to(agy)
        for directory in ['alpha', 'beta']:
            (root/'work'/directory).mkdir(parents=True)
        token = Path('.gemini/antigravity-cli/antigravity-oauth-token')
        (root/'home'/token).parent.mkdir(parents=True)
        shutil.copyfile(Path.home()/token, root/'home'/token)
        env = dict(os.environ, HOME=str(root/'home'), DSH_HOME=str(root/'profile'),
                   ANTIGRAVITY_EXECUTABLE=agy, DSH_AGY_LIVE_CATALOG='0', DSH_AGY_PREWARM='0',
                   AGY_CLI_DISABLE_AUTO_UPDATE='true')
        for key in list(env):
            if key.startswith(('CODEX', 'XDG_', 'GEMINI_API_KEY', 'AGENTS_HOME')):
                del env[key]
        env.pop('NODE_OPTIONS', None)
        subprocess.run(['node', Path(__file__).resolve().with_name('resume-seed.mjs')],
                       check=True, cwd=root, env=env)
        benchmark(root, args.mode, args.full)


if __name__ == '__main__':
    main()
