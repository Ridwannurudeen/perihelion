# Local demo

`NETWORK=local make demo` (or `bash scripts/demo-local.sh`) runs the
testnet demo on a local Stellar network through the durable pause, the
redemption request and completion
(with `make demo-request` / `make demo-complete`) and title delivery, with no
testnet transactions. No recorded run of this demo is kept in the
repository. A completed redemption is recorded in the keeper's local
long-redemption run (`keeper/test/local/long-redeem.result.md`). Local runs are local
evidence, not testnet evidence, and simulations are labelled separately from
confirmed transactions.

## Network and state files

- Starts or reuses only its own quickstart container, `stellar-ops-local`, on
  host port 8020 (`stellar container start local --protocol-version 30 --name
  ops-local --ports-mapping 8020:8000`). It never touches other containers
  such as `stellar-perihelion-local` or `stellar-keeper-*`.
- Configures a separate stellar-cli network alias, `ops-local`, pointing at
  `http://localhost:8020/soroban/rpc` with passphrase `Standalone Network ;
  February 2017`.
- Local state is kept out of the testnet files: `scripts/testnet/gate_a.local.env`,
  `scripts/testnet/gate_f.local.env`, `deployments/local-demo.json`, and the
  `*.local.txs` / `*.local.log` run logs. `scripts/testnet/gate_a.env`,
  `gate_a.txs`, `gate_f.env`, the live market's `fresh.*` files and
  `deployments/testnet.json` are never written.
- If the container is fresh and has none of the saved accounts, local-only
  state is cleared and redeployed with the same fixed salts.

## Market deployment

`bash scripts/demo-local.sh` runs the same `gate_a.sh` stages pointed at local:

`keys`, `local_blend`, `gated`, `controller`, `oracle`, `pool`, `note_queue`,
`note_apply`, `note_oracle`, `note_deploy`, `fund`, `activate`, `governor`,
`cover`, `cover_authorize`, `borrow`, `lifetimes`, `check`.

`local_blend` deploys the pinned Blend stack from `blend-wasm/` (comet,
emitter, backstop, pool factory, oracle mock, pool via the factory) plus local
USDC and BLND SACs issued by `tidelock-admin`. The whale is minted 120,000,000
BLND and 3,000,000 USDC, joins the comet with 10,000,000 LP and deposits
50,000 LP into the backstop for the pool (no external faucet). The NOTE reserve
is queued at index 1 and applied while the pool is still in setup (see below),
NOTE is deployed at its precomputed salt with the cover as minter, the pool
governor is deployed and takes the pool admin role, the cover is deployed, and
the issuer approves the cover through the controller.

## Local NOTE reserve path (why there is no timelock wait)

Blend applies a queued reserve change immediately while the pool is in setup
(`PoolConfig.status == 6`), before `set_status` activates it. The pinned wasm
used in `gates/src/fixture.rs` relies on this (reserves are set while the pool
is in setup, when changes apply at once). Locally `gate_a.sh` follows the same
path:

1. `stage_pool` adds the USDC reserve while status is 6. The raw shares are
   never listed.
2. `stage_note_queue` queues NOTE at index 1 (`queue_set_reserve`) still while
   status is 6.
3. `stage_note_apply` checks `get_config.status == 6`, calls
   `set_reserve(NOTE)` as `tidelock-holder`, verifies the applied config
   (`index 1`, `l_factor 0`, `util 0`, `max_util 1`, `c_factor 9000000`), and
   only then does `stage_activate` call `set_status(0)`.

This is Blend's own setup path, not a timed-out bypass: the pool is not yet
active when the reserve is listed. The live covered market on testnet was set
up the same way, with no wait. The older testnet pool was already active
(status 0) from 18 Dec when its NOTE reserve was queued on 19 Dec, so Blend's
7-day timestamp timelock (unlock 2026-12-26T13:47:55Z) applies there.

## Differences from testnet

- Blend contracts are deployed locally from the pinned `blend-wasm/` files
  (comet, emitter, backstop, pool factory, oracle mock, pool); the live
  covered market uses the same pinned files, while the older official-factory
  pool uses Blend's official backstop, comet and oracle.
- Backstop funding is locally minted BLND/USDC joined into the comet and
  deposited as 50,000 LP; the live covered market does the same, while the
  older pool used Blend's testnet faucet claims: 25 helper-account claims plus
  one manual whale claim, 26 total. The local threshold is 781250000 / 10000000
  (7812.5%); the older pool was 113.9%.
- USDC and BLND are SACs issued by the local `tidelock-admin` account; the
  live covered market issues its own, while the older pool's USDC/BLND are
  issued by Blend's test issuer.
- Local ledger close time is 1 s, so the 205-ledger auction decay wait is about
  3.5 minutes and the 17,280-ledger redemption delay is about 4.8 hours (testnet
  is 5 s/ledger, about 24 hours for redemption).
- Locally `tidelock-holder` is topped up with USDC by the admin issuer across
  reruns; the live covered market does the same with its own holder. The older
  pool has only the 100 USDC borrowed there.
- Local keys use the `tidelock-*` names (the live covered market uses
  `perihelion-fresh-*`) on the standalone chain, funded
  by the local friendbot at `http://localhost:8020/friendbot`. The RPC
  advertises its container-internal port 8000, so the scripts fund directly on
  port 8020 instead.
- The demo includes title mode only on the local network, where it runs
  `gate_f.sh` against `gate_f.local.env` / `gate_f.local.txs` /
  `gate_f.local.log`; TPROBE and TCASH are deployed locally from the same
  issuer keys. Title mode's testnet run is recorded in
  [gate-f.md](testnet/gate-f.md).
