#!/usr/bin/env bash
# Build, check and deploy the Perihelion static site with an instant way back.
#
# Usage:
#   scripts/release/deploy-site.sh [--dry-run] [--rollback] <ssh-host> <remote-dir>
#
# Run from the repository root after building the release bundle:
#   cd web && RELEASE_BUILD=1 SITE_URL=https://your-public-origin.example npm run build
#
# The script refuses a dirty working tree, a commit that is not on main, a
# bundle built without RELEASE_BUILD=1, a bundle holding any local file, and a
# bundle that fails check-site.mjs against a local copy. It uploads a new
# dated folder under <remote-dir>/releases, swaps <remote-dir>/current in one
# step, runs check-site.mjs against PUBLIC_URL, and switches back by itself if
# that check fails. --rollback returns to the previous folder. It never
# deletes a release folder on the server.
#
# Environment:
#   PUBLIC_URL   public address to check after switching (default: the origin
#                recorded in web/dist/.release-build.json by the release build)
#   DEPLOY_TRANSPORT  ssh (default) or local. The local transport treats
#                <remote-dir> as a local directory; test-deploy.sh uses it
#                instead of a fake server.

set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CHECK_SITE="$SCRIPT_DIR/check-site.mjs"
PREVIEW_SERVER="$SCRIPT_DIR/preview-server.mjs"

usage() {
  cat <<'EOF'
Usage: scripts/release/deploy-site.sh [--dry-run] [--rollback] <ssh-host> <remote-dir>

  --dry-run   print every step without uploading or changing anything
  --rollback  switch <remote-dir>/current back to the previous release folder

Environment:
  PUBLIC_URL         public address to check after switching (default: the
                     release build's recorded origin)
  DEPLOY_TRANSPORT   ssh (default) or local
EOF
}

DRY_RUN=0
ROLLBACK=0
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
REMOTE_DIR=${REMOTE_DIR%/}
[ -n "$REMOTE_DIR" ] || {
  echo "deploy-site: remote directory must not be empty" >&2
  exit 2
}

TRANSPORT=${DEPLOY_TRANSPORT:-ssh}
case "$TRANSPORT" in
  ssh|local) ;;
  *)
    echo "deploy-site: DEPLOY_TRANSPORT must be ssh or local, got '$TRANSPORT'" >&2
    exit 2
    ;;
esac

step() {
  printf '==> %s\n' "$*"
}

die() {
  printf 'deploy-site: %s\n' "$*" >&2
  exit 1
}

shquote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

remote_run() {
  local command=$1
  if [ "$TRANSPORT" = local ]; then
    bash -c "$command"
  else
    ssh -- "$SSH_HOST" "$command"
  fi
}

remote_readlink() {
  local target=$1
  if [ "$TRANSPORT" = local ]; then
    if [ -L "$target" ]; then
      readlink "$target"
    fi
  else
    local quoted
    quoted=$(shquote "$target")
    ssh -- "$SSH_HOST" "if [ -L $quoted ]; then readlink $quoted; fi"
  fi
}

# Set a symlink to a relative target in one atomic rename.
remote_link() {
  local link=$1
  local target=$2
  local temp="${link}.tmp.$$"
  local command
  command="ln -s $(shquote "$target") $(shquote "$temp") && mv -Tf $(shquote "$temp") $(shquote "$link")"
  if [ "$DRY_RUN" = 1 ]; then
    printf '    would run: %s\n' "$command"
    return 0
  fi
  if [ "$TRANSPORT" = local ]; then
    mkdir -p "$(dirname "$link")"
  fi
  remote_run "mkdir -p $(shquote "$(dirname "$link")") && $command"
}

remote_unlink() {
  local link=$1
  if [ "$DRY_RUN" = 1 ]; then
    printf '    would remove symlink: %s\n' "$link"
    return 0
  fi
  remote_run "rm -f $(shquote "$link")"
}

remote_dir_exists() {
  local dir=$1
  if [ "$TRANSPORT" = local ]; then
    [ -e "$dir" ]
  else
    ssh -- "$SSH_HOST" "test -e $(shquote "$dir")"
  fi
}

upload_release() {
  local source_dir=$1
  local target_dir=$2
  if [ "$DRY_RUN" = 1 ]; then
    printf '    would upload %s to %s:%s\n' "$source_dir" "$SSH_HOST" "$target_dir"
    return 0
  fi
  if [ "$TRANSPORT" = local ]; then
    mkdir -p "$target_dir"
    cp -a "$source_dir/." "$target_dir/"
  else
    remote_run "mkdir -p $(shquote "$target_dir")"
    tar -C "$source_dir" -cf - . | ssh -- "$SSH_HOST" "tar -C $(shquote "$target_dir") -xf -"
  fi
}

# Rollback needs no clean tree or fresh build: it only swaps the symlink back.
if [ "$ROLLBACK" = 1 ]; then
  CURRENT_TARGET=$(remote_readlink "$REMOTE_DIR/current" || true)
  PREVIOUS_TARGET=$(remote_readlink "$REMOTE_DIR/previous" || true)
  if [ -z "$PREVIOUS_TARGET" ]; then
    die "no previous release recorded under $REMOTE_DIR; nothing to roll back to"
  fi
  step "rollback: switch current from ${CURRENT_TARGET:-none} to $PREVIOUS_TARGET"
  if [ "$DRY_RUN" = 1 ]; then
    printf '    would link %s/current -> %s\n' "$REMOTE_DIR" "$PREVIOUS_TARGET"
    if [ -n "$CURRENT_TARGET" ]; then
      printf '    would link %s/previous -> %s\n' "$REMOTE_DIR" "$CURRENT_TARGET"
    fi
  else
    remote_link "$REMOTE_DIR/current" "$PREVIOUS_TARGET"
    if [ -n "$CURRENT_TARGET" ]; then
      remote_link "$REMOTE_DIR/previous" "$CURRENT_TARGET"
    fi
  fi
  step "rollback complete; no release folder was deleted"
  exit 0
fi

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
COMMIT=$(git rev-parse --short HEAD)

DIST_DIR="$REPO_ROOT/web/dist"
[ -d "$DIST_DIR" ] || die "web/dist is missing; run the release build first"

MARKER="$DIST_DIR/.release-build.json"
[ -f "$MARKER" ] || die "web/dist has no release build marker; build with RELEASE_BUILD=1"

ORIGIN=$(node -e '
const fs = require("node:fs");
const file = process.argv[1];
let marker;
try {
  marker = JSON.parse(fs.readFileSync(file, "utf8"));
} catch (error) {
  console.error("release marker is not valid JSON: " + error.message);
  process.exit(1);
}
if (marker.release !== true) {
  console.error("release marker does not say release=true");
  process.exit(1);
}
if (typeof marker.origin !== "string" || !/^https:\/\/[^\/]+/.test(marker.origin)) {
  console.error("release marker has no https origin");
  process.exit(1);
}
process.stdout.write(marker.origin);
' "$MARKER") || die "web/dist was not built with RELEASE_BUILD=1"

PUBLIC_URL=${PUBLIC_URL:-$ORIGIN}
PUBLIC_URL=${PUBLIC_URL%/}

step "repository checks passed: clean tree, commit $COMMIT on main"

# Refuse a bundle that carries a local deployment, local evidence, or other
# unexpected deployment record.
node -e '
const fs = require("node:fs");
const path = require("node:path");
const dist = process.argv[1];
const failures = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile()) check(full, path.relative(dist, full).split(path.sep).join("/"));
  }
}
const allowedDeployments = new Set([
  "deployments/testnet.json",
  "deployments/title-history.json",
  "deployments/evidence.json",
]);
function check(full, relative) {
  const lower = relative.toLowerCase();
  if (lower.startsWith("deployments/")) {
    if (!allowedDeployments.has(relative)) {
      failures.push("unexpected deployment file in bundle: " + relative);
      return;
    }
    if (lower.includes("local")) {
      failures.push("local file in bundle: " + relative);
      return;
    }
  }
  if (relative.split("/").some((part) => /local/i.test(part) && part.endsWith(".json"))) {
    failures.push("local file in bundle: " + relative);
    return;
  }
  if (!lower.endsWith(".json")) return;
  let parsed;
  const text = fs.readFileSync(full, "utf8");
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
walk(dist);
if (failures.length > 0) {
  for (const line of failures) console.error(line);
  process.exit(1);
}
' "$DIST_DIR" || die "bundle holds a local file; refusing to deploy"

step "bundle checks passed: release marker and no local files"

# Check the bundle against a local copy before uploading anything.
step "checking web/dist with check-site.mjs through a local copy"
SERVER_LOG=$(mktemp)
node "$PREVIEW_SERVER" "$DIST_DIR" >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!
cleanup_server() {
  if [ -n "${SERVER_PID:-}" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$SERVER_LOG"
}
trap cleanup_server EXIT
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
  die "local preview server did not start"
fi
if ! node "$CHECK_SITE" "$LOCAL_URL"; then
  die "check-site.mjs failed against the local copy of web/dist"
fi
cleanup_server
SERVER_PID=""
trap - EXIT
step "local check-site passed"

TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
BASE_ID="${TIMESTAMP}-${COMMIT}-$$"
RELEASE_ID=$BASE_ID
counter=2
while remote_dir_exists "$REMOTE_DIR/releases/$RELEASE_ID"; do
  RELEASE_ID="${BASE_ID}-${counter}"
  counter=$((counter + 1))
done
RELEASE_PATH="$REMOTE_DIR/releases/$RELEASE_ID"
CURRENT_TARGET=$(remote_readlink "$REMOTE_DIR/current" || true)

if [ "$DRY_RUN" = 1 ]; then
  step "dry run: no file will be uploaded and no symlink will change"
  upload_release "$DIST_DIR" "$RELEASE_PATH"
  step "would create the new release folder $RELEASE_PATH"
  step "switch: would link $REMOTE_DIR/current -> releases/$RELEASE_ID (was ${CURRENT_TARGET:-none})"
  if [ "$TRANSPORT" = local ]; then
    printf '    would link %s/current -> releases/%s\n' "$REMOTE_DIR" "$RELEASE_ID"
  else
    printf '    would link %s:%s/current -> releases/%s\n' "$SSH_HOST" "$REMOTE_DIR" "$RELEASE_ID"
  fi
  step "public check: would run node scripts/release/check-site.mjs $PUBLIC_URL"
  step "on failure: would restore current to ${CURRENT_TARGET:-no current symlink}"
  step "dry run complete; nothing changed"
  exit 0
fi

step "uploading a new release folder $RELEASE_PATH"
upload_release "$DIST_DIR" "$RELEASE_PATH"

step "switching current symlink to releases/$RELEASE_ID (previous: ${CURRENT_TARGET:-none})"
remote_link "$REMOTE_DIR/current" "releases/$RELEASE_ID"

step "checking public address $PUBLIC_URL"
if node "$CHECK_SITE" "$PUBLIC_URL"; then
  if [ -n "$CURRENT_TARGET" ]; then
    remote_link "$REMOTE_DIR/previous" "$CURRENT_TARGET"
  fi
  step "deployed release $RELEASE_ID; current -> releases/$RELEASE_ID"
  exit 0
fi

step "public check failed; switching current back to ${CURRENT_TARGET:-no current symlink}"
if [ -n "$CURRENT_TARGET" ]; then
  remote_link "$REMOTE_DIR/current" "$CURRENT_TARGET"
else
  remote_unlink "$REMOTE_DIR/current"
fi
printf 'deploy-site: public check failed; restored previous release; new folder %s was not deleted\n' "$RELEASE_PATH" >&2
exit 1
