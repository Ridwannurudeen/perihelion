#!/usr/bin/env bash
# Clean-clone verification for Perihelion.
#
# Usage: scripts/clean-clone-check.sh [ref]   (or `make clean-clone [REF=<ref>]`)
#
# Clones the local repository into a fresh temporary directory, checks out the
# given ref (default: the current branch), uses a fresh CARGO_TARGET_DIR inside
# that temporary directory, runs the Rust and JavaScript checks, verifies the
# commands named in README's "How to run" section, prints a pass/fail table and
# deletes everything afterwards.
set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
REF=${1:-}

# WSL tool locations are useful when this is run from a non-login shell.
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"
[ -d "$HOME/.local/bin" ] && PATH="$HOME/.local/bin:$PATH"
export PATH

convert_path() {
  local p=$1
  if [[ "$p" =~ ^([A-Za-z]):[/\\](.*)$ ]]; then
    local drive=${BASH_REMATCH[1],,}
    local rest=${BASH_REMATCH[2]//\\//}
    printf '/mnt/%s/%s\n' "$drive" "$rest"
  else
    printf '%s\n' "$p"
  fi
}

# Resolve the clone source and the default ref. A Windows-created worktree has
# a `.git` file containing a C:/... path, which WSL git cannot follow directly;
# in that case clone from the main repository that owns the shared .git dir.
SOURCE=$ROOT
if ! git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
  if [ -f "$ROOT/.git" ]; then
    gitdir_line=$(head -n 1 "$ROOT/.git" | tr -d '\r')
    gd=${gitdir_line#gitdir: }
    gd=$(convert_path "$gd")
    if [ ! -d "$gd" ]; then
      echo "could not resolve git dir '$gd' for $ROOT" >&2
      exit 1
    fi
    if [ -z "$REF" ]; then
      head_txt=$(tr -d '\r\n' <"$gd/HEAD")
      case "$head_txt" in
        "ref: refs/heads/"*) REF=${head_txt#ref: refs/heads/} ;;
        *) REF=$head_txt ;;
      esac
    fi
    common=$(tr -d '\r\n' <"$gd/commondir" 2>/dev/null || echo ../..)
    if [[ "$common" = /* ]]; then
      common=$(convert_path "$common")
    else
      common=$(cd "$gd/$common" && pwd)
    fi
    if git --git-dir="$common" rev-parse --is-bare-repository 2>/dev/null | grep -qx true; then
      SOURCE=$common
    else
      SOURCE=$(dirname "$common")
    fi
  else
    echo "$ROOT is not a git repository" >&2
    exit 1
  fi
else
  if [ -z "$REF" ]; then
    REF=$(git -C "$ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || true)
    if [ -z "$REF" ] || [ "$REF" = "HEAD" ]; then
      REF=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)
    fi
  fi
fi

if [ -z "$REF" ]; then
  echo "could not determine a ref to clone" >&2
  exit 1
fi

TMP=$(mktemp -d "${TMPDIR:-/tmp}/perihelion-clean-clone.XXXXXX")
cleanup() {
  if [ -n "${TMP:-}" ] && [ -d "$TMP" ]; then
    rm -rf "$TMP"
  fi
}
trap cleanup EXIT

mkdir -p "$TMP/logs"
CLONE=$TMP/repo

NAMES=()
RESULTS=()
DETAILS=()
FAIL_NAMES=()
FAIL_FILES=()

record() {
  NAMES+=("$1")
  RESULTS+=("$2")
  DETAILS+=("$3")
}

record_fail() {
  local name=$1 detail=$2 log=$3
  record "$name" "FAIL" "$detail"
  if [ -n "$log" ] && [ -f "$log" ]; then
    FAIL_NAMES+=("$name")
    FAIL_FILES+=("$log")
  fi
}

print_table() {
  printf '\n%-34s %-6s %s\n' "CHECK" "RESULT" "DETAILS"
  printf '%-34s %-6s %s\n' "----------------------------------" "------" "-------"
  local i
  for i in "${!NAMES[@]}"; do
    printf '%-34s %-6s %s\n' "${NAMES[$i]}" "${RESULTS[$i]}" "${DETAILS[$i]}"
  done
}

printf 'Clean-clone check: ref=%s, source=%s\n' "$REF" "$SOURCE"

# ---------------------------------------------------------------------------
# 1. Clone the local repository at REF into a fresh temporary directory.
# ---------------------------------------------------------------------------
clone_log=$TMP/logs/clone.log
if git clone -q --no-checkout "$SOURCE" "$CLONE" >"$clone_log" 2>&1 && \
   { git -C "$CLONE" checkout -q "$REF" >>"$clone_log" 2>&1 ||
     { git -C "$CLONE" fetch -q origin "$REF" >>"$clone_log" 2>&1 &&
       git -C "$CLONE" checkout -q FETCH_HEAD >>"$clone_log" 2>&1; }; }; then
  HEAD_SHA=$(git -C "$CLONE" rev-parse --short HEAD 2>/dev/null || echo '?')
  record "clone" "PASS" "$REF at $HEAD_SHA"
else
  record_fail "clone" "git clone/checkout failed" "$clone_log"
  print_table
  if [ -f "$clone_log" ]; then
    printf '\n--- clone log (last 40 lines) ---\n'
    tail -n 40 "$clone_log"
  fi
  cleanup
  TMP=""
  exit 1
fi

# ---------------------------------------------------------------------------
# 1b. Fresh-clone prerequisites pinned in the repository.
# ---------------------------------------------------------------------------
preflight_detail=""
preflight_fail=0
if [ -f "$CLONE/rust-toolchain.toml" ] && grep -q 'channel = "1.99.1"' "$CLONE/rust-toolchain.toml" &&
  grep -q 'wasm32v1-none' "$CLONE/rust-toolchain.toml"; then
  preflight_detail="rust-toolchain.toml pins 1.99.1 + wasm32v1-none"
else
  preflight_detail="rust-toolchain.toml missing or not pinned to 1.99.1 + wasm32v1-none"
  preflight_fail=1
fi
if [ -f "$CLONE/scripts/requirements.txt" ] && grep -q 'cryptography' "$CLONE/scripts/requirements.txt"; then
  preflight_detail="$preflight_detail; scripts/requirements.txt lists cryptography"
else
  preflight_detail="$preflight_detail; scripts/requirements.txt missing cryptography"
  preflight_fail=1
fi
if [ -f "$CLONE/deployments/release.json" ]; then
  preflight_detail="$preflight_detail; deployments/release.json present"
else
  preflight_detail="$preflight_detail; deployments/release.json missing"
  preflight_fail=1
fi
if python3 -c 'import cryptography' >/dev/null 2>&1; then
  preflight_detail="$preflight_detail; host python cryptography available"
else
  preflight_detail="$preflight_detail; host python cryptography missing (pip install -r scripts/requirements.txt)"
  preflight_fail=1
fi
if command -v stellar >/dev/null 2>&1 || [ -x "$HOME/.local/bin/stellar" ]; then
  preflight_detail="$preflight_detail; stellar CLI found"
else
  preflight_detail="$preflight_detail; stellar CLI not found"
  preflight_fail=1
fi
if [ "$preflight_fail" -eq 0 ]; then
  record "fresh-clone prerequisites" "PASS" "$preflight_detail"
else
  record_fail "fresh-clone prerequisites" "$preflight_detail" ""
fi

# ---------------------------------------------------------------------------
# 2. make verify test build with a fresh CARGO_TARGET_DIR inside TMP.
# ---------------------------------------------------------------------------
if [ -f "$CLONE/Makefile" ]; then
  make_log=$TMP/logs/make.log
  (cd "$CLONE" && CARGO_TARGET_DIR="$TMP/target" make verify test build) >"$make_log" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ]; then
    record "make verify test build" "PASS" "CARGO_TARGET_DIR=$TMP/target"
  else
    record_fail "make verify test build" "exit $rc" "$make_log"
  fi
else
  record "make verify test build" "FAIL" "no Makefile at $REF"
fi

# ---------------------------------------------------------------------------
# 3. Web app, if present.
# ---------------------------------------------------------------------------
if [ -d "$CLONE/web" ]; then
  web_log=$TMP/logs/web.log
  (cd "$CLONE/web" && npm ci && npm run build && npm test) >"$web_log" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ]; then
    record "web/ (npm ci, build, test)" "PASS" "all three commands passed"
  else
    record_fail "web/ (npm ci, build, test)" "exit $rc" "$web_log"
  fi
else
  record "web/ (npm ci, build, test)" "SKIP" "no web/ at $REF"
fi

# ---------------------------------------------------------------------------
# 4. Keeper, if present.
# ---------------------------------------------------------------------------
if [ -d "$CLONE/keeper" ]; then
  keeper_log=$TMP/logs/keeper.log
  (cd "$CLONE/keeper" && npm ci && npm run build && npm test) >"$keeper_log" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ]; then
    record "keeper/ (npm ci, build, test)" "PASS" "all three commands passed"
  else
    record_fail "keeper/ (npm ci, build, test)" "exit $rc" "$keeper_log"
  fi
else
  record "keeper/ (npm ci, build, test)" "SKIP" "no keeper/ at $REF"
fi

# ---------------------------------------------------------------------------
# 5. README "How to run" commands: Makefile targets and scripts named.
# ---------------------------------------------------------------------------
readme_check=$(python3 - "$CLONE" <<'PY'
import os
import re
import shlex
import sys

root = sys.argv[1]
readme = os.path.join(root, "README.md")
if not os.path.isfile(readme):
    print("SKIP\tno README.md at this ref")
    raise SystemExit

text = open(readme, encoding="utf-8").read()
lines = text.splitlines()

start = None
heading_level = 0
for i, line in enumerate(lines):
    m = re.match(r"^(#{1,6})\s+(.*)$", line)
    if m and re.search(r"\bhow\s+to\s+run\b", m.group(2), re.I):
        start = i
        heading_level = len(m.group(1))
        break

if start is None:
    print("SKIP\tREADME has no 'How to run' section")
    raise SystemExit

end = len(lines)
for j in range(start + 1, len(lines)):
    m = re.match(r"^(#{1,6})\s+", lines[j])
    if m and len(m.group(1)) <= heading_level:
        end = j
        break
section = lines[start:end]

candidates = []
in_fence = False
fence_char = ""
for line in section:
    stripped = line.strip()
    if re.match(r"^(```|~~~)", stripped):
        in_fence = not in_fence
        fence_char = stripped[:3]
        continue
    if in_fence:
        candidates.append(line)
    else:
        for span in re.findall(r"`([^`]+)`", line):
            candidates.append(span)

make_targets = set()
scripts = set()

def extract_make_targets(command):
    command = re.sub(r"(^|\s)#.*$", "", command).strip()
    if not command:
        return
    try:
        tokens = shlex.split(command)
    except ValueError:
        tokens = command.split()
    i = 0
    while i < len(tokens):
        if tokens[i] == "make" or tokens[i].endswith("/make"):
            i += 1
            while i < len(tokens):
                tok = tokens[i]
                if tok in ("&&", "||", ";", "|"):
                    break
                if tok.startswith("-"):
                    # Skip options and a possible argument for -C, -f, -j.
                    if tok in ("-C", "-f", "-j", "-I", "-o", "-W") and i + 1 < len(tokens):
                        i += 2
                    else:
                        i += 1
                    continue
                if "=" in tok:
                    i += 1
                    continue
                if re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", tok):
                    make_targets.add(tok)
                i += 1
            break
        i += 1

for candidate in candidates:
    # A code line may chain commands with &&/;.
    for part in re.split(r"&&|\|\||;|\|", candidate):
        extract_make_targets(part)

for m in re.finditer(r"(?<![A-Za-z0-9_./-])((?:\./)?[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+\.(?:sh|py))", "\n".join(section)):
    path = m.group(1)
    if path.startswith("./"):
        path = path[2:]
    scripts.add(path)

if not make_targets and not scripts:
    print("SKIP\t'How to run' names no Makefile targets or scripts")
    raise SystemExit

defined = set()
makefile = os.path.join(root, "Makefile")
if os.path.isfile(makefile):
    buf = ""
    for raw in open(makefile, encoding="utf-8"):
        line = raw.rstrip("\n")
        if line.endswith("\\"):
            buf += line[:-1] + " "
            continue
        line = buf + line
        buf = ""
        if not line.strip() or line.startswith("\t") or line.lstrip().startswith("#"):
            continue
        m = re.match(r"^([^:=]+?)\s*:(?!=)", line)
        if not m:
            continue
        for tok in m.group(1).split():
            if tok.startswith(".") or "%" in tok or "$" in tok:
                continue
            defined.add(tok)

missing = []
checked = []
for target in sorted(make_targets):
    if target in defined:
        checked.append(f"make {target}")
    else:
        missing.append(f"make {target}")

for path in sorted(scripts):
    full = os.path.join(root, path)
    if os.path.isfile(full):
        checked.append(path)
    else:
        missing.append(path)

if missing:
    print("FAIL\tmissing: " + ", ".join(missing) + ("; found: " + ", ".join(checked) if checked else ""))
elif not checked:
    print("SKIP\t'How to run' names no Makefile targets or scripts")
else:
    print("PASS\t" + ", ".join(checked))
PY
)
readme_status=${readme_check%%$'\t'*}
readme_detail=${readme_check#*$'\t'}
case "$readme_status" in
  PASS) record "README How to run commands" "PASS" "$readme_detail" ;;
  FAIL) record_fail "README How to run commands" "$readme_detail" "" ;;
  SKIP) record "README How to run commands" "SKIP" "$readme_detail" ;;
  *) record "README How to run commands" "FAIL" "unexpected check output: $readme_check" ;;
esac

# ---------------------------------------------------------------------------
# Table, failure logs, cleanup and exit status.
# ---------------------------------------------------------------------------
print_table

if [ ${#FAIL_NAMES[@]} -gt 0 ]; then
  for i in "${!FAIL_NAMES[@]}"; do
    printf '\n--- %s failure log (last 80 lines) ---\n' "${FAIL_NAMES[$i]}"
    tail -n 80 "${FAIL_FILES[$i]}"
  done
fi

fail_count=0
for r in "${RESULTS[@]}"; do
  [ "$r" = "FAIL" ] && fail_count=$((fail_count + 1))
done

cleanup
TMP=""
printf '\nCleaned up temporary clone and target directory.\n'
if [ "$fail_count" -gt 0 ]; then
  printf 'CLEAN CLONE: FAIL (%d check(s) failed)\n' "$fail_count"
  exit 1
fi
printf 'CLEAN CLONE: PASS\n'
exit 0
