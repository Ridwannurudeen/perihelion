# Local demo rehearsal

`NETWORK=local make demo` (or `bash scripts/demo-local.sh`) runs the
testnet demo on a local Stellar network through the durable pause, the
redemption request and completion
(with `make demo-request` / `make demo-complete`) and title delivery, with no
testnet transactions
(`docs/testnet/runbook-dec26.md#local-demo-rehearsal`). The only recorded
rehearsal ran on 21 December 2026 at commit `9056776`, before the buyer
signature on `open` and the 14-decimal oracle rule, and its run directory was
not kept; it has not been repeated at the current commit. Redemption completion was also
demonstrated earlier in the keeper's local long-redemption run
(`keeper/test/local/long-redeem.result.md:23-32`). Local runs are local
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
  `gate_a.txs`, `gate_f.env` and `deployments/testnet.json` are never written.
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
is queued at index 2 and applied while the pool is still in setup (see below),
NOTE is deployed at its precomputed salt with the cover as minter, the pool
governor is deployed and takes the pool admin role, the cover is deployed, and
the issuer approves the cover through the controller.

## Local NOTE reserve path (why there is no timelock wait)

Blend applies a queued reserve change immediately while the pool is in setup
(`PoolConfig.status == 6`), before `set_status` activates it. The pinned wasm
used in `gates/src/fixture.rs` relies on this (reserves are set while the pool
is in setup, when changes apply at once). Locally `gate_a.sh` follows the same
path:

1. `stage_pool` adds USDC and GATED reserves while status is 6.
2. `stage_note_queue` queues NOTE at index 2 (`queue_set_reserve`) still while
   status is 6.
3. `stage_note_apply` (local branch) checks `get_config.status == 6`, calls
   `set_reserve(NOTE)` as `tidelock-holder`, verifies the applied config
   (`index 2`, `l_factor 0`, `util 0`, `max_util 1`, `c_factor 9000000`), and
   only then does `stage_activate` call `set_status(0)`.

This is Blend's own setup path, not a timed-out bypass: the pool is not yet
active when the reserve is listed. On testnet the pool was already active
(status 0) from 18 Dec when the NOTE reserve was queued on 19 Dec, so Blend's
7-day timestamp timelock (unlock 2026-12-26T13:47:55Z) applies; on local the
reserve is applied in setup at ledger 462 with no wait.

## Differences from testnet

- Blend contracts are deployed locally from the pinned `blend-wasm/` files
  (comet, emitter, backstop, pool factory, oracle mock, pool); the fresh
  testnet market uses the same pinned files, while the older official-factory
  pool uses Blend's official backstop, comet and oracle.
- Backstop funding is locally minted BLND/USDC joined into the comet and
  deposited as 50,000 LP; the fresh testnet market mints its own, while the
  older pool used Blend's testnet faucet claims: 25 helper-account claims plus
  one manual whale claim, 26 total. The local threshold is 781250000 / 10000000
  (7812.5%); the older pool was 113.9%.
- USDC and BLND are SACs issued by the local `tidelock-admin` account; the
  fresh testnet market issues its own, while the older pool's USDC/BLND are
  issued by Blend's test issuer.
- Local ledger close time is 1 s, so the 205-ledger auction decay wait is about
  3.5 minutes and the 17,280-ledger redemption delay is about 4.8 hours (testnet
  is 5 s/ledger, about 24 hours for redemption).
- Locally `tidelock-holder` is topped up with USDC by the admin issuer across
  reruns (there is no external testnet liquidity source); the older pool relies
  on the borrowed 100 USDC and the end-of-run sweeps.
- Local keys use the existing `tidelock-*` names on the standalone chain funded
  by the local friendbot at `http://localhost:8020/friendbot`. The RPC
  advertises its container-internal port 8000, so the scripts fund directly on
  port 8020 instead.
- Title mode runs `gate_f.sh` against `gate_f.local.env` / `gate_f.local.txs` /
  `gate_f.local.log`; TPROBE and TCASH are deployed locally from the same
  issuer keys.

## Local rehearsal on an earlier contract build, 21 Dec 2026

**This is LOCAL evidence, not testnet evidence.** The proof-4 console log
records a full local run on commit `9056776`
(`9056776732a0f8e476905c5ba9704a74031106bc`), run `20261221010632-2da137`;
the run directory was not kept and the details below come only from that
console log. The contracts have changed since this run and are now frozen at `736143c`:
`open` needs the buyer's signature and the price feed needs at least 14
decimals. Earlier, `6132bdd` and `aa2cd06` changed
`scripts/demo.sh`, `keeper/src/verify-demo.ts` and source-revision resolution
(`scripts/source_revision.py`), and this rehearsal was not repeated on those
commits.

- The demo exited 0 and saved the durable-pause record for run
  `20261221010632-2da137` in an ephemeral WSL `/tmp` directory that was not
  kept. Loan B was
  settled by the distinct stranger account. The bidder held 19.8000000 NOTE,
  and the pooled backing was 19.8000000 NOTE / 19.8000000 GATED with expected
  payout 19.8000000 GATED.
- The request transaction
  `16d3c9afb019838302780c473f3ddd0a4a6f58c7cd2842c0e5d2c78c3a362f4c`
  landed at ledger 656 and recorded ready ledger 17936 (17,280 ledgers
  later).
- The completion transaction
  `4262d04a6e66df939da00916c2e25f74ff6fc76de16c012554398b1bc72f6b26`
  landed at ledger 17982, signed by `tdemo-20261221010632-2da137-outsider`.
  It paid 198000000 GATED stroops (19.8 GATED), meeting the 198000000 minimum,
  for the 198000000 NOTE stroops burned by the request.
- The verify-demo step exited 0 (`verify rc=0`) and reported
  `run 20261221010632-2da137 network=local PASS`, with every check PASS, including
  `source_revision` (the source revision matches the expected release
  revision), `contract_wasm_live` (5 of 5 expected live identities matched),
  `loan_b_stranger_settlement`, `redemption_request` and
  `redemption_completion`. `transaction_receipts` reports 117 recorded
  transactions with SUCCESS receipts.

The run directory was on ephemeral WSL `/tmp` and was not kept; these details
come only from the console log.
