#!/usr/bin/env bash
# Shared retry for read-only network calls in the loan scripts. Source this
# file and prefix a read with `read_retry`:
#
#   read_retry "$S" contract invoke "${NET[@]}" --send=no --id "$id" -- fn
#   read_retry curl -sf -m 30 "$HORIZON/ledgers?order=desc&limit=1"
#
# Only calls that cannot change chain state are repeated: stellar-cli reads
# (`contract invoke --send=no` or `--build-only`, `ledger latest`,
# `contract info`, `contract fetch`, `contract read`, `tx fetch`, `tx simulate`)
# and HTTP reads. `tx send`, signing and every other command runs once.
#
# A contract answer (HostError / Error(Contract, ...)) is an answer: it stops
# immediately and reaches the caller unchanged. A failed read returns the final
# exit code and the final attempt's stdout and stderr unchanged. `tx simulate`
# reads its envelope from stdin, which is kept and replayed for every attempt.

READ_RETRY_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export PERIHELION_READ_RETRY_DIR="$READ_RETRY_DIR"

read_retry() {
  local cmd=$1
  shift
  local ro=0 hold=0 is_curl=0

  if [ "${cmd##*/}" = curl ]; then
    is_curl=1
    local args="$*" method=GET has_data=0 upload=0
    local -a tokens=()
    mapfile -d '' tokens < <(printf '%s\0' "$@")
    local i=0 count=${#tokens[@]}
    while [ "$i" -lt "$count" ]; do
      local arg=${tokens[i]}
      case "$arg" in
        -X | --request)
          i=$((i + 1))
          [ "$i" -lt "$count" ] && method=${tokens[i]}
          ;;
        -X*) method=${arg#-X} ;;
        --request=*) method=${arg#--request=} ;;
        -d | --data | --data-raw | --data-binary | --data-urlencode | --json | -F | --form)
          has_data=1
          ;;
        --data=* | --data-raw=* | --data-binary=* | --data-urlencode=* | --json=* | -F* | --form=* | -d*)
          has_data=1
          ;;
        -T | --upload-file | --upload-file=*) upload=1 ;;
      esac
      i=$((i + 1))
    done
    method=${method^^}
    if [ "$upload" = 0 ]; then
      case "$method" in
        GET | HEAD) [ "$has_data" = 0 ] && ro=1 ;;
        POST)
          if [ "$has_data" = 1 ] &&
            grep -qE '"method"[[:space:]]*:[[:space:]]*"get[A-Za-z]*"' <<<"$args"; then
            ro=1
          fi
          ;;
      esac
    fi
  else
    case "${1:-} ${2:-}" in
      "tx simulate")
        ro=1
        hold=1
        ;;
      "ledger latest" | "contract info" | "contract fetch" | "contract read" | "tx fetch")
        ro=1
        ;;
      "contract invoke")
        local arg
        for arg in "$@"; do
          [ "$arg" = -- ] && break
          case "$arg" in
            --send=no | --build-only) ro=1 ;;
          esac
        done
        ;;
    esac
  fi

  if [ "$ro" != 1 ]; then
    local direct_rc=0
    if "$cmd" "$@"; then direct_rc=0; else direct_rc=$?; fi
    return "$direct_rc"
  fi

  local d
  d=$(mktemp -d) || {
    local direct_rc=0
    if "$cmd" "$@"; then direct_rc=0; else direct_rc=$?; fi
    return "$direct_rc"
  }
  if [ "$hold" = 1 ]; then
    if ! cat >"$d/in"; then
      rm -rf "$d"
      local direct_rc=0
      if "$cmd" "$@"; then direct_rc=0; else direct_rc=$?; fi
      return "$direct_rc"
    fi
  fi

  local attempts=${PERIHELION_READ_RETRY_ATTEMPTS:-7}
  [[ $attempts =~ ^[1-9][0-9]*$ ]] || attempts=7
  local delay=${PERIHELION_READ_RETRY_DELAY:-${RECEIPT_DELAY:-${READ_DELAY:-1}}}
  local contract_re='HostError|Error\((Contract|Auth|Value|WasmVm|Storage|Budget)'
  local network_re='client error|SendRequest|timeout|timed out|connection|dns|connect|error sending request|http error|status code: (429|5)'
  local inject_status=0 has_write_out=0 arg
  if [ "$is_curl" = 1 ] && [ "$(type -t "$cmd" 2>/dev/null)" = file ]; then
    for arg in "$@"; do
      case "$arg" in
        -w | -w* | --write-out | --write-out=*) has_write_out=1 ;;
      esac
    done
    [ "$has_write_out" = 1 ] || inject_status=1
  fi
  local attempt rc=1 wait status http_fail size body_size
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    status=""
    if [ "$inject_status" = 1 ]; then
      if [ "$hold" = 1 ]; then
        if "$cmd" --write-out '%{http_code}' "$@" <"$d/in" >"$d/raw" 2>"$d/err"; then rc=0; else rc=$?; fi
      else
        if "$cmd" --write-out '%{http_code}' "$@" >"$d/raw" 2>"$d/err"; then rc=0; else rc=$?; fi
      fi
      size=$(wc -c <"$d/raw" | tr -d ' ')
      if [ "$size" -ge 3 ]; then
        body_size=$((size - 3))
        if [ "$body_size" -gt 0 ]; then
          head -c "$body_size" "$d/raw" >"$d/out"
        else
          : >"$d/out"
        fi
        status=$(tail -c 3 "$d/raw")
      else
        cp "$d/raw" "$d/out"
      fi
      rm -f "$d/raw"
    elif [ "$hold" = 1 ]; then
      if "$cmd" "$@" <"$d/in" >"$d/out" 2>"$d/err"; then rc=0; else rc=$?; fi
    else
      if "$cmd" "$@" >"$d/out" 2>"$d/err"; then rc=0; else rc=$?; fi
    fi
    http_fail=0
    if [ "$inject_status" = 1 ] && [[ $status =~ ^(429|5[0-9][0-9])$ ]]; then http_fail=1; fi
    if [ "$rc" -eq 0 ] && [ "$http_fail" = 0 ]; then break; fi
    # A contract answer is an answer, never hidden and never repeated.
    if grep -qE "$contract_re" "$d/out" "$d/err"; then break; fi
    local transient=0
    if [ "$http_fail" = 1 ]; then transient=1; fi
    if grep -qiE "$network_re" "$d/err"; then transient=1; fi
    if [ "$is_curl" = 1 ]; then
      case "$rc" in
        5 | 6 | 7 | 16 | 18 | 22 | 28 | 35 | 52 | 55 | 56 | 92 | 97) transient=1 ;;
      esac
      if [ "$rc" -eq 22 ] && [[ $status =~ ^4[0-9][0-9]$ ]]; then transient=0; fi
      if grep -qE 'returned error: (429|5[0-9][0-9])' "$d/err"; then transient=1; fi
    fi
    [ "$transient" = 1 ] || break
    [ "$attempt" -lt "$attempts" ] || break
    if [ "$delay" != 0 ] && [ "$delay" != 0.0 ]; then
      if [[ $delay =~ ^[0-9]+$ ]]; then
        wait=$((delay * attempt))
      else
        wait=$(awk -v d="$delay" -v n="$attempt" 'BEGIN { printf "%.3f", d * n }')
      fi
      sleep "$wait"
    fi
  done

  cat "$d/out"
  cat "$d/err" >&2
  rm -rf "$d"
  return "$rc"
}
