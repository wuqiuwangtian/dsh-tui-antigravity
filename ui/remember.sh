# Called only after a successful patch operation. Keep intent outside node_modules.
remember_patch() {
  marker="$profile/.antigravity-$1"
  if [ "$2" = remove ]; then
    rm -f "$marker"
  else
    touch "$marker"
  fi
}
