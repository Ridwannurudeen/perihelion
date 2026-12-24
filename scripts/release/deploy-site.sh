#!/usr/bin/env bash
# Build, check and deploy the Perihelion static site with an instant way back.
#
# Usage:
#   scripts/release/deploy-site.sh [--dry-run] --market <testnet|fresh> <ssh-host> <remote-dir>
#   scripts/release/deploy-site.sh [--dry-run] --rollback <ssh-host> <remote-dir>
#
# Build the release bundle first, from a clean main checkout:
#   rm -rf web/dist
#   cd web && MARKET=fresh RELEASE_BUILD=1 SITE_URL=https://your-public-origin.example npm run build
#
# The script refuses a dirty working tree, a commit that is not on main, a
# marker whose commit, market, pool id or cover id does not match the current
# checkout and the requested market, a bundle with links, unknown files or
# secret patterns, and a bundle that fails check-site.mjs against a local copy.
# It takes a lock folder on the server, requires an existing current symlink,
# uploads a new dated folder, saves the old target in pending, switches current
# in one step, runs check-site.mjs against PUBLIC_URL (byte for byte against
# web/dist), and goes back by itself if that check fails. It only prints
# "Restored" after reading the symlink back and checking the public page.
# --rollback goes to pending first, then to the last release that passed its
# check. It never deletes a release folder.
#
# Environment:
#   PUBLIC_URL   public address to check after switching (default: the origin
#                recorded in web/dist/.release-build.json; rollback falls back
#                to the target release marker when this is unset)
#   DEPLOY_TRANSPORT  ssh (default) or local. The local transport treats
#                <remote-dir> as a local directory.

set -Eeuo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CHECK_SITE="$SCRIPT_DIR/check-site.mjs"
PREVIEW_SERVER="$SCRIPT_DIR/preview-server.mjs"

usage() {
  cat <<'EOF'
Usage: scripts/release/deploy-site.sh [--dry-run] --market <testnet|fresh> <ssh-host> <remote-dir>
       scripts/release/deploy-site.sh [--dry-run] --rollback <ssh-host> <remote-dir>

  --dry-run          print every step without uploading or changing anything
  --rollback         switch current to pending first, then to the last release
                     that passed its check
  --market <name>    expected market of the build marker: testnet or fresh

Environment:
  PUBLIC_URL         public address to check after switching (default: the
                     release build's recorded origin)
  DEPLOY_TRANSPORT   ssh (default) or local

The server directory keeps a lock folder <remote-dir>/.deploy-lock with the
owner and start time. If a run died before removing it and no deploy is
running, clear it with:
  rm -f <remote-dir>/.deploy-lock/owner <remote-dir>/.deploy-lock/time <remote-dir>/.deploy-lock/token && rmdir <remote-dir>/.deploy-lock
EOF
}

DRY_RUN=0
ROLLBACK=0
MARKET_ARG=""
POSITIONAL=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --rollback)
      ROLLBACK=1
      shift
      ;;
    --market)
      [ "$#" -ge 2 ] || {
        echo "deploy-site: --market needs testnet or fresh" >&2
        exit 2
      }
      MARKET_ARG=$2
      shift 2
      ;;
    --market=*)
      MARKET_ARG=${1#--market=}
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      while [ "$#" -gt 0 ]; do
        POSITIONAL+=("$1")
        shift
      done
      ;;
    -*)
      echo "deploy-site: unknown option $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

if [ "${#POSITIONAL[@]}" -ne 2 ]; then
  echo "deploy-site: expected <ssh-host> and <remote-dir>" >&2
  usage >&2
  exit 2
fi

SSH_HOST=${POSITIONAL[0]}
REMOTE_DIR=${POSITIONAL[1]}
while [ "${REMOTE_DIR%/}" != "$REMOTE_DIR" ] && [ "$REMOTE_DIR" != "/" ]; do
  REMOTE_DIR=${REMOTE_DIR%/}
done

validate_remote_dir() {
  local dir=$1 rest part count=0
  case "$dir" in
    /*) ;;
    *)
      echo "deploy-site: remote directory must be an absolute path with at least two parts, got '$dir'" >&2
      exit 2
      ;;
  esac
  case "$dir" in
    *$'\n'*|*$'\r'*)
      echo "deploy-site: remote directory must not contain a line break" >&2
      exit 2
      ;;
  esac
  if [ "$dir" = "/" ] || [[ "$dir" == *"//"* ]]; then
    echo "deploy-site: remote directory must be an absolute path with at least two parts and no //, got '$dir'" >&2
    exit 2
  fi
  rest=${dir#/}
  local IFS=/
  read -r -a parts <<<"$rest"
  for part in "${parts[@]}"; do
    if [ -z "$part" ] || [ "$part" = "." ] || [ "$part" = ".." ]; then
      echo "deploy-site: remote directory must be an absolute path with at least two parts and no . or .., got '$dir'" >&2
      exit 2
    fi
    count=$((count + 1))
  done
  if [ "$count" -lt 2 ]; then
    echo "deploy-site: remote directory must be an absolute path with at least two parts, got '$dir'" >&2
    exit 2
  fi
}

validate_remote_dir "$REMOTE_DIR"

if [ "$ROLLBACK" = 0 ]; then
  case "$MARKET_ARG" in
    testnet|fresh) ;;
    *)
      echo "deploy-site: --market testnet or --market fresh is required to deploy" >&2
      exit 2
      ;;
  esac
  if [ -z "${SSH_HOST:-}" ]; then
    echo "deploy-site: ssh host must not be empty" >&2
    exit 2
  fi
else
  if [ -n "$MARKET_ARG" ]; then
    case "$MARKET_ARG" in
      testnet|fresh) ;;
      *)
        echo "deploy-site: --market must be testnet or fresh" >&2
        exit 2
        ;;
    esac
  fi
fi

TRANSPORT=${DEPLOY_TRANSPORT:-ssh}
case "$TRANSPORT" in
  ssh|local) ;;
  *)
    echo "deploy-site: DEPLOY_TRANSPORT must be ssh or local, got '$TRANSPORT'" >&2
    exit 2
    ;;
esac
SSH_OPTIONS=(-o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=3)

step() {
  printf '==> %s\n' "$*"
}

die() {
  printf 'deploy-site: %s\n' "$*" >&2
  abort_cleanup
  exit 1
}

shquote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

release_abs() {
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$REMOTE_DIR" "$1" ;;
  esac
}

REMOTE_CURRENT="$REMOTE_DIR/current"
REMOTE_PREVIOUS="$REMOTE_DIR/previous"
REMOTE_PENDING="$REMOTE_DIR/pending"
REMOTE_LOCK_DIR="$REMOTE_DIR/.deploy-lock"
CLEAR_LOCK_COMMAND="rm -f $(shquote "$REMOTE_LOCK_DIR/owner") $(shquote "$REMOTE_LOCK_DIR/time") $(shquote "$REMOTE_LOCK_DIR/token") && rmdir $(shquote "$REMOTE_LOCK_DIR")"

remote_run() {
  local command=$1
  if [ "$TRANSPORT" = local ]; then
    bash -c "$command"
  else
    ssh "${SSH_OPTIONS[@]}" -- "$SSH_HOST" "$command"
  fi
}

remote_readlink() {
  local target=$1 quoted out rc=0
  quoted=$(shquote "$target")
  if [ "$TRANSPORT" = local ]; then
    if [ -L "$target" ]; then
      readlink "$target" || rc=$?
    fi
  else
    out=$(ssh "${SSH_OPTIONS[@]}" -- "$SSH_HOST" "if [ -L $quoted ]; then readlink $quoted; fi") || rc=$?
    if [ "$rc" -eq 0 ]; then
      printf '%s' "$out"
    fi
  fi
  return "$rc"
}

# Print yes or no; return nonzero only on an ssh or command error.
remote_exists_state() {
  local quoted rc=0
  quoted=$(shquote "$1")
  remote_run "test -e $quoted" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) printf 'yes' ;;
    1) printf 'no' ;;
    *) return "$rc" ;;
  esac
}

# Set a symlink to a target in one atomic rename. ln -sfn replaces any stale
# temporary link left by a reused pid.
remote_link() {
  local link=$1 target=$2
  local temp="${link}.tmp.$$" command
  command="ln -sfn $(shquote "$target") $(shquote "$temp") && mv -Tf $(shquote "$temp") $(shquote "$link")"
  if [ "$DRY_RUN" = 1 ]; then
    printf '    would run: %s\n' "$command"
    return 0
  fi
  remote_run "mkdir -p $(shquote "$(dirname "$link")") && $command"
}

# Switch only when current still has the value read earlier.
remote_switch() {
  local link=$1 target=$2 expected=$3
  local temp="${link}.tmp.$$"
  local command
  command="test \"\$(readlink $(shquote "$link"))\" = $(shquote "$expected") || exit 42; ln -sfn $(shquote "$target") $(shquote "$temp") && mv -Tf $(shquote "$temp") $(shquote "$link")"
  if [ "$DRY_RUN" = 1 ]; then
    printf '    would run: %s\n' "$command"
    return 0
  fi
  local rc=0
  remote_run "$command" || rc=$?
  case "$rc" in
    0) return 0 ;;
    42) SWITCHED=0; die "current changed since it was read (expected $expected); refusing to switch" ;;
    *) return "$rc" ;;
  esac
}

# Check a remote test command: return 0 for true, 1 for false, die on ssh error.
remote_require_test() {
  local command=$1 message=$2 rc=0
  remote_run "$command" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 0 ;;
    1) die "$message" ;;
    *) die "ssh failed while checking server state (exit $rc)" ;;
  esac
}

upload_release() {
  local source_dir=$1 target_dir=$2 perms_cmd
  if [ "$DRY_RUN" = 1 ]; then
    printf '    would upload %s to %s:%s\n' "$source_dir" "$SSH_HOST" "$target_dir"
    return 0
  fi
  if [ "$TRANSPORT" = local ]; then
    mkdir -p "$target_dir"
    cp -a "$source_dir/." "$target_dir/"
  else
    remote_run "mkdir -p $(shquote "$target_dir")"
    tar -C "$source_dir" -cf - . | ssh "${SSH_OPTIONS[@]}" -- "$SSH_HOST" "tar --no-same-owner --no-same-permissions -C $(shquote "$target_dir") -xf -"
  fi
  perms_cmd="if [ \"\$(id -u)\" -eq 0 ]; then chown -R --reference=$(shquote "$REMOTE_DIR") $(shquote "$target_dir"); fi; chmod -R u=rwX,go=rX $(shquote "$target_dir"); find $(shquote "$target_dir") -type f -exec chmod u=rw,go=r {} +"
  remote_run "$perms_cmd"
}

public_page_ok() {
  # shellcheck disable=SC2016
  node -e '
const http = require("node:http");
const https = require("node:https");
const raw = process.argv[1];
const url = raw.endsWith("/") ? raw : raw + "/";
const lib = url.startsWith("https:") ? https : http;
const req = lib.get(url, { headers: { "user-agent": "perihelion-release-check/1", accept: "*/*" } }, (res) => {
  const chunks = [];
  res.on("data", (chunk) => chunks.push(chunk));
  res.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const ok = res.statusCode === 200 && /<title/i.test(body);
    if (!ok) console.error(`public page ${url}: status ${res.statusCode}`);
    process.exit(ok ? 0 : 1);
  });
});
req.setTimeout(15000, () => { req.destroy(new Error("timed out")); });
req.on("error", (error) => { console.error(`public page ${url}: ${error.message}`); process.exit(1); });
' "$PUBLIC_URL"
}

cleanup_server() {
  if [ -n "${SERVER_PID:-}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  SERVER_PID=""
  if [ -n "${SERVER_LOG:-}" ]; then rm -f "$SERVER_LOG"; fi
  SERVER_LOG=""
}

LOCK_HELD=0
LOCK_TOKEN=""
SERVER_PID=""
SERVER_LOG=""
SWITCHED=0
SWITCH_ATTEMPTED=0
FINALIZED=0
ABORTING=0
RESTORE_TARGET=""
RELEASE_REL=""
RELEASE_PATH=""
PUBLIC_URL=${PUBLIC_URL:-}
PUBLIC_URL_SET=${PUBLIC_URL:+1}
CURRENT_TARGET=""

acquire_lock() {
  local owner stamp lock_cmd rc=0 out verify_rc=0 remote_token=""
  owner="$(id -un 2>/dev/null || printf '%s' "${USER:-unknown}")@$(hostname 2>/dev/null || printf 'host') pid=$$"
  stamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  LOCK_TOKEN="$$-$(date -u +%s)-${RANDOM:-0}"
  lock_cmd="if [ -e $(shquote "$REMOTE_LOCK_DIR") ]; then exit 3; fi
umask 077
mkdir $(shquote "$REMOTE_LOCK_DIR") || exit 4
printf '%s\n' $(shquote "$owner") > $(shquote "$REMOTE_LOCK_DIR/owner")
printf '%s\n' $(shquote "$stamp") > $(shquote "$REMOTE_LOCK_DIR/time")
printf '%s\n' $(shquote "$LOCK_TOKEN") > $(shquote "$REMOTE_LOCK_DIR/token")"
  out=$(remote_run "$lock_cmd" 2>&1) || rc=$?
  case "$rc" in
    0)
      LOCK_HELD=1
      ;;
    3)
      die "another deploy holds the lock at $REMOTE_LOCK_DIR (owner and time are in that folder). If no deploy is running, clear it with: $CLEAR_LOCK_COMMAND"
      ;;
    *)
      remote_token=$(remote_run "cat $(shquote "$REMOTE_LOCK_DIR/token") 2>/dev/null" 2>/dev/null) || verify_rc=$?
      if [ "$verify_rc" -eq 0 ] && [ "$remote_token" = "$LOCK_TOKEN" ]; then
        LOCK_HELD=1
        return 0
      fi
      die "ssh failed while creating the deploy lock (exit $rc): $out"
      ;;
  esac
}

release_lock_command() {
  local token=$1
  # shellcheck disable=SC2016
  printf 'if [ -f %s ] && [ "$(cat %s)" = %s ]; then rm -f %s %s %s && rmdir %s; elif [ ! -e %s ]; then exit 0; else exit 3; fi' \
    "$(shquote "$REMOTE_LOCK_DIR/token")" "$(shquote "$REMOTE_LOCK_DIR/token")" "$(shquote "$token")" \
    "$(shquote "$REMOTE_LOCK_DIR/token")" "$(shquote "$REMOTE_LOCK_DIR/owner")" "$(shquote "$REMOTE_LOCK_DIR/time")" \
    "$(shquote "$REMOTE_LOCK_DIR")" "$(shquote "$REMOTE_LOCK_DIR")"
}

release_lock() {
  local rc=0 out
  out=$(remote_run "$(release_lock_command "$LOCK_TOKEN")" 2>&1) || rc=$?
  if [ "$rc" -ne 0 ]; then
    die "could not release deploy lock $REMOTE_LOCK_DIR (exit $rc): $out. Clear it with: $CLEAR_LOCK_COMMAND"
  fi
  LOCK_HELD=0
}

release_lock_retry() {
  local tries=0
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    if remote_run "$(release_lock_command "$LOCK_TOKEN")" >/dev/null 2>&1; then
      LOCK_HELD=0
      return 0
    fi
  done
  return 1
}

print_recovery() {
  local target=$1 live=""
  local recovery
  recovery="ln -sfn $(shquote "$target") $(shquote "$REMOTE_CURRENT.manual") && mv -Tf $(shquote "$REMOTE_CURRENT.manual") $(shquote "$REMOTE_CURRENT")"
  printf 'deploy-site: ERROR: could not restore current to %s and verify the public page.\n' "$target" >&2
  live=$(remote_readlink "$REMOTE_CURRENT" 2>/dev/null || true)
  if [ -n "$live" ]; then
    printf 'deploy-site: current currently points at %s\n' "$live" >&2
  else
    printf 'deploy-site: current symlink could not be read\n' >&2
  fi
  printf 'deploy-site: check the link with: ssh %s %s\n' "$SSH_HOST" "$(shquote "readlink $(shquote "$REMOTE_CURRENT")")" >&2
  printf 'deploy-site: recovery command: ssh %s %s\n' "$SSH_HOST" "$(shquote "$recovery")" >&2
  printf 'deploy-site: the pending link was kept, so the next run or --rollback finds the old target. New folder %s was not deleted.\n' "$RELEASE_PATH" >&2
}

# Restore current to target, retry on ssh error, and only succeed after reading
# the symlink back and checking the public page.
attempt_restore() {
  local target=$1 tries=0 linkback
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    if remote_link "$REMOTE_CURRENT" "$target" 2>/dev/null; then
      if linkback=$(remote_readlink "$REMOTE_CURRENT" 2>/dev/null) && [ "$linkback" = "$target" ]; then
        if public_page_ok; then
          return 0
        fi
      fi
    fi
    sleep 0.2
  done
  return 1
}

remove_pending_best_effort() {
  local tries=0
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    if remote_run "rm -f $(shquote "$REMOTE_PENDING")" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}

remote_run_retry() {
  local command=$1 tries=0
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    if remote_run "$command"; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}

remote_link_retry() {
  local link=$1 target=$2 tries=0
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    if remote_link "$link" "$target"; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}

remote_readlink_retry() {
  local target=$1 tries=0 out rc=0
  while [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    rc=0
    out=$(remote_readlink "$target" 2>/dev/null) || rc=$?
    if [ "$rc" -eq 0 ]; then
      printf '%s' "$out"
      return 0
    fi
    sleep 0.2
  done
  return 1
}

restore_after_failure() {
  local target=$1 ok=0
  if attempt_restore "$target"; then
    ok=1
  fi
  if [ "$ok" = 1 ]; then
    remove_pending_best_effort || true
    printf 'Restored current -> %s after reading the link back and checking the public page.\n' "$target" >&2
    return 0
  fi
  print_recovery "$target"
  return 1
}

abort_cleanup() {
  if [ "$ABORTING" = 0 ]; then
    ABORTING=1
    trap - ERR
    trap '' INT TERM HUP
    set +e
    cleanup_server
    if [ "$DRY_RUN" = 0 ] && [ "$FINALIZED" = 1 ]; then
      printf 'deploy-site: release %s is live at %s and passed its check.\n' "$RELEASE_ID" "$RELEASE_REL" >&2
    fi
    if [ "$DRY_RUN" = 0 ] && [ "$SWITCHED" = 1 ] && [ "$FINALIZED" = 0 ]; then
      restore_after_failure "$RESTORE_TARGET" 2>&1
    elif [ "$DRY_RUN" = 0 ] && [ "$ROLLBACK" = 0 ] && [ "$FINALIZED" = 0 ] && [ -n "${RESTORE_TARGET:-}" ]; then
      if remove_pending_best_effort; then
        if [ "$SWITCH_ATTEMPTED" = 0 ]; then
          printf 'deploy-site: current is still %s\n' "$RESTORE_TARGET" >&2
        fi
      else
        printf 'deploy-site: pending link %s may remain; current was %s before this run\n' "$REMOTE_PENDING" "$RESTORE_TARGET" >&2
      fi
    fi
    if [ "$LOCK_HELD" = 1 ]; then
      if ! release_lock_retry; then
        printf 'deploy-site: ERROR: could not release lock %s. Clear it with: %s\n' "$REMOTE_LOCK_DIR" "$CLEAR_LOCK_COMMAND" >&2
      fi
    fi
  fi
}

on_error() {
  local rc=$?
  trap - ERR
  trap '' INT TERM HUP
  abort_cleanup
  exit "$rc"
}

on_signal() {
  local code=$1
  trap - ERR
  trap '' INT TERM HUP
  abort_cleanup
  exit "$code"
}

trap on_error ERR
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP

read_state() {
  CURRENT_TARGET=$(remote_readlink "$REMOTE_CURRENT") || die "ssh failed while reading the current symlink"
  PENDING_TARGET=$(remote_readlink "$REMOTE_PENDING") || die "ssh failed while reading the pending symlink"
  PREVIOUS_TARGET=$(remote_readlink "$REMOTE_PREVIOUS") || die "ssh failed while reading the previous symlink"
}

read_current_required() {
  CURRENT_TARGET=$(remote_readlink "$REMOTE_CURRENT") || die "ssh failed while reading the current symlink"
  if [ -z "$CURRENT_TARGET" ]; then
    die "no existing current symlink at $REMOTE_CURRENT; create it and point it at an existing release folder before deploying"
  fi
  local abs
  abs=$(release_abs "$CURRENT_TARGET")
  remote_require_test "test -d $(shquote "$abs")" "current points to a missing release folder: $CURRENT_TARGET"
}

resolve_pending_state() {
  local pending_abs exists_state=0 rm_rc=0
  if [ -z "$PENDING_TARGET" ]; then
    return 0
  fi
  step "found an interrupted deploy: current is $CURRENT_TARGET, pending is $PENDING_TARGET"
  if [ "$CURRENT_TARGET" = "$PENDING_TARGET" ]; then
    step "current already points at the pending release; clearing the stale pending link"
    if [ "$DRY_RUN" = 0 ]; then
      remote_run "rm -f $(shquote "$REMOTE_PENDING")"
    fi
    return 0
  fi
  pending_abs=$(release_abs "$PENDING_TARGET")
  exists_state=$(remote_exists_state "$pending_abs") || die "ssh failed while checking the pending release folder"
  if [ "$exists_state" = "no" ]; then
    local cur_abs
    cur_abs=$(release_abs "$CURRENT_TARGET")
    if [ "$DRY_RUN" = 0 ] || [ -n "$CURRENT_TARGET" ]; then
      local marker_state
      marker_state=$(remote_exists_state "$cur_abs/.deploy-passed.json") || die "ssh failed while checking the current release check marker"
      if [ "$marker_state" = "yes" ]; then
        die "pending points to a missing release folder ($PENDING_TARGET), but current $CURRENT_TARGET passed its check; fix pending, then run --rollback or deploy again"
      fi
    fi
    die "pending points to a missing release folder ($PENDING_TARGET) and current $CURRENT_TARGET has no passed check; restore a release folder by hand before deploying"
  fi
  local cur_abs marker_state
  cur_abs=$(release_abs "$CURRENT_TARGET")
  marker_state=$(remote_exists_state "$cur_abs/.deploy-passed.json") || die "ssh failed while checking the current release check marker"
  if [ "$marker_state" = "yes" ]; then
    step "current $CURRENT_TARGET passed its check before the interruption; going forward: previous -> $PENDING_TARGET and clearing pending"
    if [ "$DRY_RUN" = 0 ]; then
      remote_link "$REMOTE_PREVIOUS" "$PENDING_TARGET"
      remote_run "rm -f $(shquote "$REMOTE_PENDING")"
    fi
  else
    step "current $CURRENT_TARGET has no passed check; going back to $PENDING_TARGET"
    if [ "$DRY_RUN" = 0 ]; then
      if attempt_restore "$PENDING_TARGET"; then
        rm_rc=0
        remote_run "rm -f $(shquote "$REMOTE_PENDING")" || rm_rc=$?
        if [ "$rm_rc" -ne 0 ]; then
          die "ssh failed while clearing pending after going back (exit $rm_rc)"
        fi
        CURRENT_TARGET=$PENDING_TARGET
        printf 'Restored current -> %s after reading the link back and checking the public page.\n' "$PENDING_TARGET" >&2
      else
        print_recovery "$PENDING_TARGET"
        die "could not go back from the interrupted deploy"
      fi
    else
      CURRENT_TARGET=$PENDING_TARGET
    fi
  fi
}

do_rollback() {
  local target="" used_pending=0 old_current marker_state
  if [ "$DRY_RUN" = 0 ]; then
    acquire_lock
  fi
  read_current_required
  read_state
  old_current=$CURRENT_TARGET
  if [ -n "$PENDING_TARGET" ] && [ "$PENDING_TARGET" != "$CURRENT_TARGET" ]; then
    step "found an interrupted deploy: using pending target $PENDING_TARGET before previous"
    target=$PENDING_TARGET
    used_pending=1
  elif [ -n "$PENDING_TARGET" ] && [ "$PENDING_TARGET" = "$CURRENT_TARGET" ]; then
    if [ -n "$PREVIOUS_TARGET" ] && [ "$PREVIOUS_TARGET" != "$CURRENT_TARGET" ]; then
      target=$PREVIOUS_TARGET
    fi
  else
    if [ -n "$PREVIOUS_TARGET" ] && [ "$PREVIOUS_TARGET" != "$CURRENT_TARGET" ]; then
      target=$PREVIOUS_TARGET
    fi
  fi
  if [ -z "$target" ]; then
    die "no release to roll back to under $REMOTE_DIR; nothing changed"
  fi
  local target_abs
  target_abs=$(release_abs "$target")
  remote_require_test "test -d $(shquote "$target_abs")" "rollback target is missing: $target"
  if [ -z "$PUBLIC_URL_SET" ]; then
    local marker_text rc=0
    marker_text=$(remote_run "if [ -f $(shquote "$target_abs/.release-build.json") ]; then cat $(shquote "$target_abs/.release-build.json"); else exit 1; fi") || rc=$?
    if [ "$rc" -eq 0 ]; then
      PUBLIC_URL=$(node -e '
const marker = JSON.parse(process.argv[1]);
if (typeof marker.origin !== "string" || !/^https:\/\/[^/]+/.test(marker.origin)) process.exit(1);
process.stdout.write(marker.origin);
' "$marker_text") || die "rollback target marker has no https origin; set PUBLIC_URL"
    elif [ "$rc" -eq 1 ]; then
      die "PUBLIC_URL is required for rollback because $target has no release build marker"
    else
      die "ssh failed while reading the rollback target marker (exit $rc)"
    fi
  fi

  step "rollback: switch current from $old_current to $target"
  if [ "$DRY_RUN" = 1 ]; then
    printf '    would link %s/current -> %s\n' "$REMOTE_DIR" "$target"
    printf '    would check the public page at %s after reading the link back\n' "$PUBLIC_URL"
    step "dry run complete; nothing changed"
    return 0
  fi
  remote_link "$REMOTE_CURRENT" "$target"
  local linkback
  linkback=$(remote_readlink "$REMOTE_CURRENT") || die "ssh failed while reading current back after rollback"
  if [ "$linkback" != "$target" ]; then
    die "current reads $linkback after rollback, expected $target"
  fi
  if ! public_page_ok; then
    die "rollback switched current to $target and read it back, but the public page check failed at $PUBLIC_URL"
  fi
  marker_state=$(remote_exists_state "$(release_abs "$old_current")/.deploy-passed.json") || die "ssh failed while checking the old release marker"
  if [ "$marker_state" = "yes" ]; then
    remote_link "$REMOTE_PREVIOUS" "$old_current"
  fi
  if [ "$used_pending" = 1 ] || { [ -n "$PENDING_TARGET" ] && [ "$PENDING_TARGET" = "$CURRENT_TARGET" ]; }; then
    remove_pending_best_effort || die "ssh failed while clearing pending after rollback"
  fi
  release_lock
  printf 'Restored current -> %s after reading the link back and checking the public page.\n' "$target"
  step "rollback complete; no release folder was deleted"
}

if [ "$ROLLBACK" = 1 ]; then
  do_rollback
  exit 0
fi

# Deploy path.
REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git repository"
cd "$REPO_ROOT"

if [ -n "$(git status --porcelain)" ]; then
  die "working tree is dirty; commit or remove changes before deploying"
fi

if ! git rev-parse --verify --quiet refs/heads/main >/dev/null; then
  die "local branch main does not exist; cannot confirm the commit is on main"
fi
if ! git merge-base --is-ancestor HEAD refs/heads/main; then
  die "HEAD $(git rev-parse --short HEAD) is not on main; commit it to main first"
fi
COMMIT_FULL=$(git rev-parse HEAD)
COMMIT=$(git rev-parse --short HEAD)

DIST_DIR="$REPO_ROOT/web/dist"
[ -d "$DIST_DIR" ] || die "web/dist is missing; run the release build first (empty dist first)"
MARKER="$DIST_DIR/.release-build.json"
[ -f "$MARKER" ] || die "web/dist has no release build marker; build with RELEASE_BUILD=1"

# shellcheck disable=SC2016
MARKER_INFO=$(node -e '
const fs = require("node:fs");
const path = require("node:path");
const markerFile = process.argv[1];
const dist = process.argv[2];
const head = process.argv[3];
const wantedMarket = process.argv[4];
let marker;
try {
  marker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
} catch (error) {
  console.error("release marker is not valid JSON: " + error.message);
  process.exit(1);
}
if (marker.release !== true) {
  console.error("release marker does not say release=true");
  process.exit(1);
}
if (typeof marker.origin !== "string" || !/^https:\/\/[^/]+/.test(marker.origin)) {
  console.error("release marker has no https origin");
  process.exit(1);
}
if (marker.commit !== head) {
  console.error(`release marker commit ${String(marker.commit)} does not match current HEAD ${head}; build again from this commit`);
  process.exit(1);
}
if (marker.market !== wantedMarket) {
  console.error(`release marker market ${String(marker.market)} does not match requested market ${wantedMarket}`);
  process.exit(1);
}
if (typeof marker.builtAt !== "string" || Number.isNaN(Date.parse(marker.builtAt))) {
  console.error("release marker has no valid builtAt time");
  process.exit(1);
}
const deploymentPath = path.join(dist, "deployments", "testnet.json");
if (!fs.existsSync(deploymentPath)) {
  console.error("web/dist/deployments/testnet.json is missing");
  process.exit(1);
}
let deployment;
try {
  deployment = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
} catch (error) {
  console.error("web/dist/deployments/testnet.json is not valid JSON: " + error.message);
  process.exit(1);
}
const pool = deployment && deployment.contracts && deployment.contracts.pool;
const cover = deployment && deployment.contracts && deployment.contracts.cover;
if (marker.poolId !== pool) {
  console.error(`release marker pool id ${String(marker.poolId)} does not match web/dist/deployments/testnet.json pool ${String(pool)}`);
  process.exit(1);
}
if (marker.coverId !== cover) {
  console.error(`release marker cover id ${String(marker.coverId)} does not match web/dist/deployments/testnet.json cover ${String(cover)}`);
  process.exit(1);
}
process.stdout.write([marker.origin, marker.poolId, marker.coverId].join("\t"));
' "$MARKER" "$DIST_DIR" "$COMMIT_FULL" "$MARKET_ARG") || die "web/dist release marker does not match this checkout and market (build fresh with RELEASE_BUILD=1 and the matching MARKET)"

IFS=$'\t' read -r ORIGIN POOL_ID COVER_ID <<<"$MARKER_INFO"
if [ -z "$PUBLIC_URL_SET" ]; then
  PUBLIC_URL=$ORIGIN
fi
PUBLIC_URL=${PUBLIC_URL%/}

step "repository checks passed: clean tree, commit $COMMIT on main"
step "build marker checks passed: commit $COMMIT, market $MARKET_ARG, pool $POOL_ID, cover $COVER_ID"

# Refuse links, unknown files, dotfiles other than the marker, source maps,
# local records and secret patterns.
# shellcheck disable=SC2016
node -e '
const fs = require("node:fs");
const path = require("node:path");
const dist = process.argv[1];
const failures = [];
const allowedTop = new Set([
  ".release-build.json",
  "_headers",
  "_redirects",
  "404.html",
  "index.html",
  "robots.txt",
  "sitemap.xml",
  "favicon.svg",
  "assets",
  "share",
  "deployments",
  "how-it-works",
  "security",
  "economics",
  "market",
  "docs",
  "status",
  "app",
  "try",
]);
const allowedDeployments = new Set([
  "deployments/testnet.json",
  "deployments/title-history.json",
  "deployments/evidence.json",
  "deployments/loan-evidence.json",
  "deployments/sandbox.json",
]);
const routeDirs = new Set([
  "how-it-works",
  "security",
  "economics",
  "market",
  "docs",
  "status",
  "app",
  "try",
]);
const secretPatterns = [
  ["Stellar secret key", /\bS[A-Z2-7]{55}\b/g],
  ["private key block", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|PRIVATE KEY/g],
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["API secret key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ["JWT token", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  ["home folder path", /(?:\/home\/[A-Za-z0-9._-]+|\/Users\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+|\/root\/)/g],
];
function scanForSecrets(text, relative) {
  for (const [label, pattern] of secretPatterns) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text)) !== null) {
      failures.push(`${label} in bundle: ${relative}`);
      if (failures.length > 40) return;
    }
  }
}
function checkFile(full, relative) {
  const parts = relative.split("/");
  const top = parts[0];
  const lower = relative.toLowerCase();
  const base = parts[parts.length - 1];
  if (!allowedTop.has(top)) {
    failures.push("unknown file or folder in bundle: " + relative);
    return;
  }
  if (parts.length === 1) {
    if (top !== ".release-build.json" && (top.endsWith(".html") || top.endsWith(".svg") || top.endsWith(".txt") || top.endsWith(".xml") || top === "_headers" || top === "_redirects")) {
      // Known top-level files are allowed.
    } else if (!allowedTop.has(top)) {
      failures.push("unknown top-level file in bundle: " + relative);
      return;
    }
  }
  if (top === "deployments") {
    if (!allowedDeployments.has(relative)) {
      failures.push("unexpected deployment file in bundle: " + relative);
      return;
    }
    if (lower.includes("local")) {
      failures.push("local file in bundle: " + relative);
      return;
    }
  }
  if (routeDirs.has(top) && relative !== `${top}/index.html`) {
    failures.push("unexpected file in route folder: " + relative);
    return;
  }
  if (top === "assets") {
    if (base.startsWith(".") || /\.(?:map|env)$/i.test(base) || base === ".env") {
      failures.push("denied file in assets: " + relative);
      return;
    }
  }
  if (top === "share" && !/^share\/[a-z0-9-]+\.(?:png|svg)$/.test(relative)) {
    failures.push("unexpected file in share: " + relative);
    return;
  }
  if (base.startsWith(".") && relative !== ".release-build.json") {
    failures.push("dotfile in bundle: " + relative);
    return;
  }
  if (/\.map$/i.test(base)) {
    failures.push("source map in bundle: " + relative);
    return;
  }
  if (/(?:\.env(?:\.|$)|^\.env)/i.test(base)) {
    failures.push("environment file in bundle: " + relative);
    return;
  }
  if (relative.split("/").some((part) => /local/i.test(part) && part.endsWith(".json"))) {
    failures.push("local file in bundle: " + relative);
    return;
  }
  const text = fs.readFileSync(full, "utf8");
  scanForSecrets(text, relative);
  if (!lower.endsWith(".json")) return;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  if (parsed && typeof parsed === "object" && parsed.network === "local") {
    failures.push("local-network record in bundle: " + relative);
  } else if (text.includes("Standalone Network ; February 2017")) {
    failures.push("local-network passphrase in bundle: " + relative);
  }
}
function walk(dir, prefix) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (error) {
      failures.push("cannot read bundle entry " + relative + ": " + error.message);
      continue;
    }
    if (stat.isSymbolicLink()) {
      failures.push("link in bundle: " + relative);
      continue;
    }
    if (stat.isDirectory()) {
      if (!allowedTop.has(entry.name) && prefix === "") {
        failures.push("unknown file or folder in bundle: " + relative);
        continue;
      }
      walk(full, relative);
    } else if (stat.isFile()) {
      checkFile(full, relative);
    } else {
      failures.push("special file in bundle: " + relative);
    }
    if (failures.length > 80) return;
  }
}
walk(dist, "");
if (failures.length > 0) {
  for (const line of [...new Set(failures)]) console.error(line);
  process.exit(1);
}
' "$DIST_DIR" || die "bundle holds a link, unknown file, local file or secret pattern; refusing to deploy"

step "bundle checks passed: release marker, files, links and secret patterns"

# Check the bundle against a local copy before uploading anything.
step "checking web/dist with check-site.mjs through a local copy"
SERVER_LOG=$(mktemp)
node "$PREVIEW_SERVER" "$DIST_DIR" >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
LOCAL_URL=""
for _ in $(seq 1 100); do
  if grep -q '^http://127\.0\.0\.1:[0-9]\+$' "$SERVER_LOG" 2>/dev/null; then
    LOCAL_URL=$(head -n 1 "$SERVER_LOG")
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    break
  fi
  sleep 0.1
done
if [ -z "$LOCAL_URL" ]; then
  cat "$SERVER_LOG" >&2
  cleanup_server
  die "local preview server did not start"
fi
if ! node "$CHECK_SITE" "$LOCAL_URL" --dist "$DIST_DIR"; then
  cleanup_server
  die "check-site.mjs failed against the local copy of web/dist"
fi
cleanup_server
step "local check-site passed"

if [ "$DRY_RUN" = 1 ]; then
  read_current_required
  read_state
  step "dry run: no file will be uploaded, no lock will be taken and no symlink will change"
  resolve_pending_state
  TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
  BASE_ID="${TIMESTAMP}-${COMMIT}-$$"
  step "would create the lock folder $REMOTE_LOCK_DIR"
  step "would upload $DIST_DIR to $SSH_HOST:$REMOTE_DIR/releases/$BASE_ID"
  step "would create the new release folder $REMOTE_DIR/releases/$BASE_ID"
  step "switch: would link $REMOTE_DIR/current -> releases/$BASE_ID (was $CURRENT_TARGET)"
  step "public check: would run node scripts/release/check-site.mjs $PUBLIC_URL --dist web/dist"
  step "on failure: would restore current to $CURRENT_TARGET"
  step "dry run complete; nothing changed"
  exit 0
fi

acquire_lock
read_current_required
read_state
resolve_pending_state
read_current_required
RESTORE_TARGET=$CURRENT_TARGET

TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
BASE_ID="${TIMESTAMP}-${COMMIT}-$$"
RELEASE_ID=$BASE_ID
counter=2
while :; do
  exists=$(remote_exists_state "$REMOTE_DIR/releases/$RELEASE_ID") || die "ssh failed while checking whether release $RELEASE_ID exists"
  if [ "$exists" = "no" ]; then break; fi
  RELEASE_ID="${BASE_ID}-${counter}"
  counter=$((counter + 1))
done
RELEASE_REL="releases/$RELEASE_ID"
RELEASE_PATH="$REMOTE_DIR/$RELEASE_REL"

step "uploading a new release folder $RELEASE_PATH"
upload_release "$DIST_DIR" "$RELEASE_PATH"
step "saved previous target $CURRENT_TARGET in $REMOTE_PENDING"
remote_link "$REMOTE_PENDING" "$CURRENT_TARGET"
read_pending=$(remote_readlink "$REMOTE_PENDING") || die "ssh failed while checking the pending link"
if [ "$read_pending" != "$CURRENT_TARGET" ]; then
  die "pending link reads $read_pending, expected $CURRENT_TARGET"
fi

step "switching current symlink to $RELEASE_REL (previous: $CURRENT_TARGET)"
SWITCHED=1
SWITCH_ATTEMPTED=1
remote_switch "$REMOTE_CURRENT" "$RELEASE_REL" "$CURRENT_TARGET"

step "checking public address $PUBLIC_URL against web/dist"
if ! node "$CHECK_SITE" "$PUBLIC_URL" --dist "$DIST_DIR"; then
  trap '' INT TERM HUP
  step "public check failed; switching current back to $CURRENT_TARGET"
  trap - ERR
  ABORTING=1
  set +e
  cleanup_server
  ok=0
  if attempt_restore "$CURRENT_TARGET"; then
    ok=1
  fi
  if [ "$ok" = 1 ]; then
    remove_pending_best_effort || true
    printf 'Restored current -> %s after reading the link back and checking the public page.\n' "$CURRENT_TARGET" >&2
  else
    print_recovery "$CURRENT_TARGET"
  fi
  if ! release_lock_retry; then
    printf 'deploy-site: ERROR: could not release lock %s. Clear it with: %s\n' "$REMOTE_LOCK_DIR" "$CLEAR_LOCK_COMMAND" >&2
  fi
  printf 'deploy-site: public check failed; new folder %s was not deleted\n' "$RELEASE_PATH" >&2
  exit 1
fi

# Mark the release as checked, record the previous target, and read the link
# back before clearing pending.
PASSED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
passed_cmd="printf '%s\n' $(shquote "{\"release\":\"$RELEASE_ID\",\"commit\":\"$COMMIT_FULL\",\"market\":\"$MARKET_ARG\",\"checkedAt\":\"$PASSED_AT\"}") > $(shquote "$RELEASE_PATH/.deploy-passed.json") && chmod 644 $(shquote "$RELEASE_PATH/.deploy-passed.json")"
remote_run_retry "$passed_cmd" || die "ssh failed while writing the passed-check marker for $RELEASE_ID"
remote_link_retry "$REMOTE_PREVIOUS" "$CURRENT_TARGET" || die "ssh failed while recording previous release $CURRENT_TARGET"
linkback=$(remote_readlink_retry "$REMOTE_CURRENT") || die "ssh failed while reading current back"
if [ "$linkback" != "$RELEASE_REL" ]; then
  die "current reads $linkback after switching, expected $RELEASE_REL"
fi
FINALIZED=1
SWITCHED=0
if ! remove_pending_best_effort; then
  die "pending link $REMOTE_PENDING could not be cleared; release $RELEASE_ID is live at $RELEASE_REL and passed its check"
fi
if ! release_lock_retry; then
  die "could not release deploy lock $REMOTE_LOCK_DIR. Clear it with: $CLEAR_LOCK_COMMAND"
fi
step "deployed release $RELEASE_ID; current -> $RELEASE_REL"
