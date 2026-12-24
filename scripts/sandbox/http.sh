#!/usr/bin/env bash
# Small read-only HTTP helpers for the sandbox scripts. curl is used on purpose:
# the public Soroban testnet RPC answers Python's default urllib client with 403,
# while curl's generic client is accepted. These helpers only read.

rpc_post_json() {
  local url=$1 timeout=$2 data=$3
  curl -sS -m "$timeout" -X POST "$url" -H 'Content-Type: application/json' -d "$data"
}

horizon_get_url() {
  local timeout=$1 url=$2
  curl -fsS -m "$timeout" "$url"
}
