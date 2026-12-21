#!/usr/bin/env bash
# Shared by the demo and redemption commands before reading active run state.
lock_demo_network() {
  local runs_dir=$1 network=$2 lock_path
  command -v flock >/dev/null || { echo "demo requires flock (util-linux)" >&2; return 1; }
  mkdir -p "$runs_dir" || return 1
  lock_path="$runs_dir/active-${network}.lock"
  # demo-local execs demo.sh while retaining the lock it took before reset.
  if [[ ${DEMO_LOCK_FD:-} =~ ^[0-9]+$ ]] &&
    [ "$lock_path" -ef "/proc/$$/fd/$DEMO_LOCK_FD" ] &&
    flock -n -x "$DEMO_LOCK_FD"; then
    return 0
  fi
  exec {DEMO_LOCK_FD}>>"$lock_path" || return 1
  flock -x "$DEMO_LOCK_FD" || return 1
  export DEMO_LOCK_FD
}
