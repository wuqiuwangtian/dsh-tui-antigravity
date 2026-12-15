#!/bin/sh
# Optional host integration.
set -eu
ui=$(realpath "$(dirname "$0")")
patch="$ui/kernel-shortcuts-0.20.2.patch"
. "$ui/remember.sh"
profile=$(realpath "${DSH_HOME:-$HOME/.dsh}/profiles/dsh-tui")
cd "$profile/node_modules/@deepseek-harness-tui/dsh-tui"
if [ "$(node -p "require('./package.json').version")" != 0.20.2 ]; then
  node "$ui/bundle.mjs" kernel-shortcuts "${1:-install}"
  remember_patch shortcuts "${1:-install}"
  exit 0
fi
node -e "const p=require('./package.json'); if(p.name !== '@deepseek-harness-tui/dsh-tui' || p.version !== '0.20.2') throw Error('Requires dsh-tui 0.20.2')"
case "${1:-install}" in
  install)
    if git apply --reverse --check "$patch" 2>/dev/null; then
      echo 'Kernel shortcuts already installed.'
    else
      git apply --whitespace=nowarn "$patch"
    fi ;;
  remove)
    if git apply --check "$patch" 2>/dev/null; then
      echo 'Kernel shortcuts already removed.'
    else
      git apply --reverse --whitespace=nowarn "$patch"
    fi ;;
  *) echo 'Usage: kernel-shortcuts.sh [install|remove]' >&2; exit 2 ;;
esac
remember_patch shortcuts "${1:-install}"
