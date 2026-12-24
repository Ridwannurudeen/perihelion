#!/usr/bin/env bash
# Shared retry for read-only network calls in the loan scripts. Source this
# file and prefix a read with `read_retry`:
#
#   read_retry "$S" contract invoke "${NET[@]}" --send=no --id "$id" -- fn
#   read_retry curl -sf -m 30 "$HORIZON/ledgers?order=desc&limit=1"
#
# Only calls that cannot change chain state are repeated: stellar-cli reads
# (`contract invoke --send=no`, `ledger latest`, `contract info`, `contract fetch`,
# `contract read`, `tx fetch`, `tx simulate`), the CLI's `--build-only` commands,
# and HTTP reads. `tx send`, signing and every other command runs once.
#
# A contract answer (HostError / Error(Contract, ...)) is an answer: it stops
# immediately and reaches the caller unchanged. A failed read returns the final
# exit code and the final attempt's stdout and stderr unchanged. `tx simulate`
# reads its envelope from stdin, which is kept and replayed for every attempt.
#
# Loan steps have deadlines, so the total wait is limited: a second attempt is
# always made, and a later one only starts within 30 seconds of the first.
# With calls that hang for T seconds the longest wait is 2T + 1 or 30 + T.

READ_RETRY_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export PERIHELION_READ_RETRY_DIR="$READ_RETRY_DIR"

read_retry() {
  local cmd=$1
  shift
  local ro=0 hold=0 is_curl=0 arg

  if [ "${cmd##*/}" = curl ]; then
    # Only the plain options the scripts use are recognised, so a send can never
    # pass as a read. A GET that names an account to fund (faucet) is no read.
    is_curl=1
    local i=1 value method="" data="" url="" write_out="" known=1
    while [ "$i" -le "$#" ]; do
      arg=${!i}
      i=$((i + 1))
      case "$arg" in
        -s | -f | -sf) ;;
        -m | -o | -H | -w | -X | -d)
          value=${!i:-}
          i=$((i + 1))
          case "$arg" in
            -w) write_out=$value ;;
            -X) method=$value ;;
            -d)
              [ -z "$data" ] || known=0
              data=$value
              ;;
          esac
          ;;
        http://* | https://*)
          [ -z "$url" ] || known=0
          url=$arg
          ;;
        *) known=0 ;;
      esac
    done
    if [ "$known" = 1 ]; then
      if [ -z "$data" ]; then
        case "$method:$url" in
          *[?\&]addr=*) ;;
          :* | GET:*) ro=1 ;;
        esac
      elif [ "$(grep -o '"method"' <<<"$data" | wc -l)" -eq 1 ] &&
        grep -qE '"method"[[:space:]]*:[[:space:]]*"get[A-Za-z]*"' <<<"$data"; then
        case "$method" in "" | POST) ro=1 ;; esac
      fi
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
      "contract invoke" | "contract upload" | "contract deploy" | "contract asset" | "tx new")
        for arg in "$@"; do
          case "$arg" in
            --) break ;;
            --send=no | --build-only) ro=1 ;;
            --send | --send=*)
              ro=0
              break
              ;;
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
  local network_re='client error|SendRequest|timeout|timed out|connection|dns|connect|error sending request|http error|status code: (429|5)|rejected `(429|5)'
  local inject_status=0
  if [ "$is_curl" = 1 ] && [ -z "$write_out" ] && [ "$(type -t "$cmd" 2>/dev/null)" = file ]; then
    inject_status=1
  fi
  local attempt rc=1 wait status http_fail size body_size start=$SECONDS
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
    if [ "$is_curl" = 1 ] && [ "$write_out" = '%{http_code}' ]; then status=$(tail -c 3 "$d/out"); fi
    http_fail=0
    if [[ $status =~ ^(429|5[0-9][0-9])$ ]]; then http_fail=1; fi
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
    if [[ $delay =~ ^[0-9]+$ ]]; then
      wait=$((delay * attempt))
    else
      wait=$(awk -v d="$delay" -v n="$attempt" 'BEGIN { printf "%.3f", d * n }')
    fi
    if [ "$attempt" -ge 2 ] && [ $((SECONDS - start + ${wait%.*})) -gt 30 ]; then break; fi
    if [ "$wait" != 0 ]; then sleep "$wait"; fi
  done

  cat "$d/out"
  cat "$d/err" >&2
  rm -rf "$d"
  return "$rc"
}
