#!/usr/bin/env bash
# Requires an isolated DSH_HOME and a clean working directory for each run.
set -euo pipefail
: "${DSH_HOME:?set an isolated test profile}"
: "${HOST_VERSION:?set the candidate dsh-tui version}"
repo=$(cd "$(dirname "$0")/.." && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
cd "$sandbox"
dsh plugin --profile dsh-tui add "@deepseek-harness-tui/dsh-tui@$HOST_VERSION"
# The default checks the actual published plugin, including registry installation.
dsh plugin --profile dsh-tui add "${PLUGIN_SPEC:-dsh-tui-antigravity}"
modules="$DSH_HOME/profiles/dsh-tui/node_modules"
plugin="$modules/dsh-tui-antigravity"
host="$modules/@deepseek-harness-tui/dsh-tui"
mkdir -p "$sandbox/bin"
ln -s "$host/bin/dsh-tui.js" "$sandbox/bin/dsh-tui"
export PATH="$sandbox/bin:$PATH"
# The launcher can flush child caches after pexpect closes each temporary HOME.
export NODE_COMPILE_CACHE="$sandbox/compile-cache"
case "$1" in
  backend)
    checks="${COMPAT_TEST_ROOT:-$repo}/test"
    python "$checks/tui_smoke.py" --accounts
    mkdir test
    cp "$checks/"{session.test.js,agent.mjs} test/
    ln -s "$plugin/backend.js" backend.js
    echo '{"type":"module"}' >package.json
    node --test test/session.test.js
    ;;
  ui)
    cd "$host"
    snapshot() {
      find lib assets -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
    }
    snapshot >"$sandbox/before"
    brand() { sh "$plugin/ui/brand.sh" "$@"; }
    shortcuts() { sh "$plugin/ui/kernel-shortcuts.sh" "$@"; }
    brand
    brand
    if [[ -f "$plugin/ui/kernel-shortcuts.sh" ]]; then
      shortcuts
      shortcuts
      if [[ -f "$plugin/prewarm.js" ]]; then
        DSH_AGY_PREWARM=1 python "$repo/test/kernel_pty.py"
        if grep -q 'function prepareNext' "$plugin/prewarm.js"; then
          DSH_AGY_PREWARM=active python "$repo/test/kernel_pty.py"
        fi
      else
        python "$repo/test/kernel_pty.py"
      fi
      if [[ -d lib/types/backends/acp ]]; then python "$repo/test/acp_shortcut_pty.py"; fi
      brand remove
      shortcuts remove
      snapshot >"$sandbox/after"
      cmp "$sandbox/before" "$sandbox/after"
      shortcuts
      brand
      shortcuts remove
    fi
    python "$repo/test/brand_pty.py" "$repo/test/agent.mjs"
    brand remove
    brand remove
    snapshot >"$sandbox/after"
    cmp "$sandbox/before" "$sandbox/after"
    ;;
  *) exit 2 ;;
esac
