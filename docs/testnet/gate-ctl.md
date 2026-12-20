# Gate (ctl): issuer controller on testnet

**Result: pass, with a stand-in cover.** Run on 2026-12-19 (UTC), ledgers 6333241 to 6333360, with `scripts/testnet/gate_ctl.sh` and stellar-cli 30.0.1. The controller was proven against a fresh classic asset `TCTL` on testnet: the issuer called `set_admin(controller)` once on the SAC, after which the owner approved a cover, a stranger authorized a registered escrow, owner-only `set_authorized`, `mint` and `clawback` passed through the controller, revocation blocked a new escrow, and the owner returned admin to the issuer.

The stand-in cover is `contracts/cover-standin`. The real `cover` was not used on testnet because its constructor needs a live Blend pool, NOTE, cash asset and governor, and `open_loan` checks the pool admin and NOTE's `l_factor`; that market is covered locally in `gates/src/controller.rs`. `cover-standin` is a test-only contract that implements only `register_escrow` and `is_escrow`, with no auth check on `register_escrow`. The escrow addresses in this gate are fresh deployments of that same stand-in wasm used as placeholder contract addresses, so `is_escrow` and the SAC's contract-address authorization are exercised without a real covered-escrow.

Isolation: the four identities are new (`perihelion-ctl-*`), each funded by one friendbot request. `tidelock-admin`, `tidelock-gissuer`, `TGATE`, pool `CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2`, `gate_a.*` and `gate_f.*` were not used.

| Stage | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | Asset flags and SAC | **Pass** | `set-options` set required, revocable and clawback-enabled before any trustline; Horizon reads back `auth_required=true auth_revocable=true auth_immutable=false auth_clawback_enabled=true`; SAC `CAAJNNZC…` deployed. Txs `4343aa14…`, `9792cb5e…`, `577841d7…`. |
| 2 | Handover | **Pass** | Controller `CAGVAEIU…` deployed with owner `tidelock-ctl-owner` and gated `CAAJNNZC…`. The issuer called `set_admin(controller)` once; SAC `admin()` returns the controller. Txs `4fef42a7…`, `e6cacc4c…`, `caf3b7d0…`. |
| 3 | Owner approves cover | **Pass** | Stand-in cover `CCBMTB7Y…` deployed; owner `approve_cover` succeeded and SAC `authorized(cover)` is `true`. Txs `3deadc3e…`, `446970b6…`, `e4a0f39e…`. |
| 4 | Permissionless authorization | **Pass** | Stand-in cover registered escrow `CBPESYU5…`; the stranger called `authorize_escrow`; SAC `authorized(escrow)` went from `false` to `true`. Txs `a4c99a08…`, `bab91a10…`, `47dfb124…`. |
| 5 | Rejected calls | **Pass** | Stranger `authorize_escrow` on unregistered holder failed simulation with `HostError: Error(Contract, #2)`; stranger `set_authorized` failed simulation with `HostError: Error(Auth, InvalidAction)`; holder stayed unauthorized. No tx. |
| 6 | Admin calls through controller | **Pass** | Owner `set_authorized(holder, true)` succeeded (Horizon trustline `is_authorized: true`); owner `mint` 100 TCTL made balance `1000000000`; owner `clawback` 40 TCTL left `600000000` (Horizon balance `60.0000000`). Txs `4f4bb7de…`, `67fce28d…`, `9cfada78…`. |
| 7 | Revocation | **Pass** | Owner `revoke_cover` left SAC `authorized(cover)` `false`; the earlier escrow stayed authorized. A newly registered escrow `CDNOWPLH…` could not be authorized: stranger `authorize_escrow` failed simulation with `HostError: Error(Contract, #1)`, and its SAC `authorized` is `false`. Txs `d15d314d…`, `8b524366…`, `5752b6b8…`. |
| 8 | Takeback | **Pass** | Owner `set_admin(issuer)` through the controller succeeded; SAC `admin()` returns issuer `GBVJNC6P…` again. Tx `59907ea1…`. |

## Contract IDs and accounts

| What | ID |
|---|---|
| TCTL issuer (auth required, revocable, clawback; Horizon confirms all three) | `GBVJNC6PN2V2TYYVTJGQ6GJKW3DCK5XIH7TJ4JY6TWMPSRNNEZOKZOT4` |
| **TCTL SAC** (gated) | `CAAJNNZCO5UG24HTILVSZKGQD7MIC5FANZ7NDMMVNIUDAXDI6FUGNPFW` |
| Controller owner | `GBI3DPUAJO2LBTK24WIBATPT5GKUUNHBPFBHWDAFSNCCO4DYKKJBZO2Q` |
| **Issuer controller** | `CAGVAEIUQMZVMNB4RHIZWHX4JGAUOHIUPRRRSOGK5545CY4NLDJBJMXD` |
| Controller wasm hash | `b62ff3b0f4b0cbde88d2d7a5140355dc3349e4967c7f9c2e2f897808223a7ffa` |
| **Stand-in cover** | `CCBMTB7YRQAM44XHI2NCHGDMGS3NADZJT6XUON3CAOWRYQVSUTHUURGC` |
| Stand-in cover wasm hash | `5f80f85334297b2c7e4b47d00405917ccdec37ca5911ad2e07ba99ac0684d0ef` |
| Registered escrow (second stand-in deployment) | `CBPESYU5KTJTX53RFTTWSA4O46B4MW7C3Z2PXTO3ZTVL7YQKIGDLIB7Q` |
| New escrow after revocation (third stand-in deployment) | `CDNOWPLHPRWD5V46JZ5KNWOID52ICUJRLBW6SKGP7THRAUWT4DCEPLBR` |
| Authorized holder and `set_authorized`/`mint`/`clawback` target (`tidelock-ctl-holder`) | `GB4ZH5DCE3IHYPCETI6ELBOOPPHEN44TJRATAIWVNTUMG6PRCID3TGPK` |
| Permissionless caller (`tidelock-ctl-stranger`) | `GCURIZU5ZF4YU4IU5ZPJK4NMDTNESPBGVVGEKU4JGX5JM5L3KSFV724L` |

## Stage details

### 1. Asset flags

`tidelock-ctl-issuer` set `set-options --set-required --set-revocable --set-clawback-enabled` before any trustline (tx `4343aa14fdee8c787d5399f743c2b56e774e0e7d260b967582b6bfe378c39c43`, ledger 6333241). The TCTL SAC was deployed from the issuer (tx `9792cb5ef05143fea04ec8f5b8d14ffe84a55d2c9eb0e8ec97d49780cd76dc60`, ledger 6333243). The holder opened its TCTL trustline while the asset was auth-required (tx `577841d755e03cf0f80e423407ad85e0c14263c85652e0102d843026f0d6d024`, ledger 6333244); it started unauthorized.

Horizon `/accounts/<issuer>` read back:

```
"flags": {
  "auth_required": true,
  "auth_revocable": true,
  "auth_immutable": false,
  "auth_clawback_enabled": true
}
```

Horizon calls the clawback field `auth_clawback_enabled`, not `clawback_enabled`.

### 2. Handover

The controller wasm was uploaded (tx `4fef42a7f4b46e5ed56ce4424ac866758f7bb1f2cb9aecfc68f2c875c3149eba`, ledger 6333264) and deployed by `tidelock-ctl-owner` with constructor args `--owner GBI3DPUA… --gated CAAJNNZC…` (tx `e6cacc4c0b9df23c2e0541193e004a0b6283def253a70473918607bba3a9d1cd`, ledger 6333266). The issuer then called `set_admin(controller)` on the SAC once (tx `caf3b7d0bf52ab50ccf2697b0ce7f6aadb494433ea0cf6870abec25d71e51942`, ledger 6333268). Reading `admin()` from the SAC returned `CAGVAEIUQMZVMNB4RHIZWHX4JGAUOHIUPRRRSOGK5545CY4NLDJBJMXD`.

### 3. Owner powers and the stand-in cover

`cover-standin` was uploaded (tx `3deadc3ec9cce68ac4ce339d2d164e74feed19461cb491bedfc58281213d1254`, ledger 6333271) and deployed by the owner (tx `446970b6b218c7d0a5592add3b57c2a315efaeb1cda24f6502e8cc8a97da3af6`, ledger 6333273). The owner called `approve_cover(cover)` through the controller (tx `e4a0f39ea91c279e0c92dbb12f14d9926401c4dc45316e3226bfe81db4b550ef`, ledger 6333275). The controller's own contract auth was accepted by the real SAC: `authorized(cover)` reads `true`.

### 4. Permissionless authorization

A contract-address escrow was deployed from the same stand-in wasm (tx `a4c99a082e0d6b78d7745b21ed2c11ff5eaf1d43b2c8246bc6e075038e08670f`, ledger 6333278) and registered in the stand-in cover (tx `bab91a10596d3c1821c3f4310653ec53095e5723b6831e58ac55089dad85baaf`, ledger 6333281). Its SAC `authorized` entry was `false`. The stranger called `authorize_escrow(cover, escrow)` with no owner signature (tx `47dfb1240c82b7f5c936afd63d4264af07f2f4a8d81d643dd8f28baf64ee50bf`, ledger 6333283); the SAC `set_authorized` event fired and `authorized(escrow)` reads `true`.

### 5. Rejected calls

Both are failing simulations, so neither has a tx hash:

- Stranger `authorize_escrow(cover, holder)` on the unregistered holder: `transaction simulation failed: HostError: Error(Contract, #2)` (`ControllerError::NotEscrow`). The holder's `authorized` stayed `false`.
- Stranger `set_authorized(holder, true)`: built with `--build-only`, then simulated with `stellar tx simulate --auth-mode enforce`: `transaction simulation failed: HostError: Error(Auth, InvalidAction)`. The holder's `authorized` stayed `false`.

### 6. Admin calls through the controller

Starting from the holder's unauthorized trustline:

- Owner `set_authorized(holder, true)` through the controller: tx `4f4bb7de94fabb9f2660d9725e1f8943bc950d0cca4367171a9ee723d86ae19b`, ledger 6333304. SAC `authorized(holder)` is `true`; Horizon shows the TCTL trustline with `is_authorized: true`, limit `922337203685.4775807`.
- Owner `mint(holder, 1000000000)` through the controller: tx `67fce28deb945faf2da0c9c0caa0e81f506fb1812ac821cf7ec21efb9be6ff08`, ledger 6333330. SAC `balance(holder)` is `1000000000` (100 TCTL).
- Owner `clawback(holder, 400000000)` through the controller: tx `9cfada784a0e2620d052576a66acd17dcf1e2daddcd9a7ff6904c855f59c1a39`, ledger 6333334. SAC `balance(holder)` is `600000000` (60 TCTL); Horizon shows balance `60.0000000`.

### 7. Revocation

Owner `revoke_cover(cover)` through the controller: tx `d15d314dd83465773b11faeef869399567eef95b78f5cebda64aeafe44b23c9a`, ledger 6333339. SAC `authorized(cover)` reads `false`; the escrow authorized in stage 4 still reads `true`, as designed (revocation deauthorizes the cover and stops new approvals, not escrows already authorized).

A new escrow `CDNOWPLHPRWD5V46JZ5KNWOID52ICUJRLBW6SKGP7THRAUWT4DCEPLBR` was deployed (tx `8b524366fc9147155b21a593698ec44955651e6ddbd41c1ecb16a32baec134a6`, ledger 6333352) and registered in the stand-in cover (tx `5752b6b85e2b60edf3b657a9e08f991c4c9d9920b50622b7661bdac0987b32e8`, ledger 6333355). Stranger `authorize_escrow(cover, new escrow)` failed simulation with `transaction simulation failed: HostError: Error(Contract, #1)` (`ControllerError::CoverNotApproved`), and its SAC `authorized` reads `false`.

### 8. Takeback

Owner `set_admin(issuer)` through the controller: tx `59907ea141f9eb11bc22caa141e14419ed05d0f0a7c859ee6cf4274c95744925`, ledger 6333360. SAC `admin()` reads `GBVJNC6PN2V2TYYVTJGQ6GJKW3DCK5XIH7TJ4JY6TWMPSRNNEZOKZOT4`, the issuer.

## Testnet versus local

- All real-SAC behaviour this gate checks matches the local `issuer-controller` unit tests: a contract can hold the SAC admin role; its own contract auth is accepted for `set_authorized`, `mint`, `clawback` and `set_admin`; `authorized(contract_address)` works for contract escrows. `ControllerError` codes matched (`#1` CoverNotApproved, `#2` NotEscrow).
- Horizon's issuer flag name is `auth_clawback_enabled`; the script reads that field.
- A missing owner signature does not fail a normal `stellar contract invoke --send=no` simulation: record mode succeeds and records the required auth. To observe the rejection without sending, the script builds with `--build-only` and simulates with `stellar tx simulate --auth-mode enforce`, which returns `HostError: Error(Auth, InvalidAction)`. In the local SDK test harness the wrong-signer rejection is reported as `Error(Context, InvalidAction)`.
- `stellar contract invoke --auth-mode enforce` cannot be used while building a new invocation (the CLI rejects it because there are no existing auth entries), hence the build-then-simulate step above.

## What did not pass or is open

- Nothing in the eight stages failed on testnet.
- The real `cover` with a real Blend pool, NOTE, cash asset and governor was not exercised on testnet; this gate used `cover-standin`. Local `gates/src/controller.rs` covers the controller with the real cover, covered-escrow and Blend wasm.
- Absent-flag rejections (`set_authorized(false)` without revocable, `clawback` without clawback enabled) are covered only locally by `sac_without_flags_rejects_deauthorization_and_clawback`, not re-run here on testnet.
- The owner's `set_authorized(holder, false)` deauthorization path was not run on testnet; only `set_authorized(holder, true)` was.

## Rerun

```bash
scripts/testnet/gate_ctl.sh          # all stages, idempotent; or one of keys|asset|handover|approve|authorize|reject|admin|revoke|takeback|report
```

Run it in WSL with `CARGO_TARGET_DIR=$HOME/perihelion-target-controller`. State is in `scripts/testnet/gate_ctl.env` and hashes in `scripts/testnet/gate_ctl.txs`, with full local CLI output in `scripts/testnet/gate_ctl.log` (ignored). Identities are stellar-cli key names (`tidelock-ctl-issuer`, `tidelock-ctl-owner`, `tidelock-ctl-holder`, `tidelock-ctl-stranger`); no secrets are in the repo. A full `gate_ctl.sh all` rerun after the pass exited 0 and sent no transactions (`gate_ctl.txs` stayed at 19 entries).

## All transaction hashes (from `gate_ctl.txs`)

| Step | Tx hash | Ledger |
|---|---|---|
| `ctl_issuer_flags` | `4343aa14fdee8c787d5399f743c2b56e774e0e7d260b967582b6bfe378c39c43` | 6333241 |
| `ctl_sac_deploy` | `9792cb5ef05143fea04ec8f5b8d14ffe84a55d2c9eb0e8ec97d49780cd76dc60` | 6333243 |
| `holder_trust_tctl` | `577841d755e03cf0f80e423407ad85e0c14263c85652e0102d843026f0d6d024` | 6333244 |
| `controller_upload` | `4fef42a7f4b46e5ed56ce4424ac866758f7bb1f2cb9aecfc68f2c875c3149eba` | 6333264 |
| `controller_deploy` | `e6cacc4c0b9df23c2e0541193e004a0b6283def253a70473918607bba3a9d1cd` | 6333266 |
| `handover_set_admin` | `caf3b7d0bf52ab50ccf2697b0ce7f6aadb494433ea0cf6870abec25d71e51942` | 6333268 |
| `standin_upload` | `3deadc3ec9cce68ac4ce339d2d164e74feed19461cb491bedfc58281213d1254` | 6333271 |
| `cover_standin_deploy` | `446970b6b218c7d0a5592add3b57c2a315efaeb1cda24f6502e8cc8a97da3af6` | 6333273 |
| `cover_approve` | `e4a0f39ea91c279e0c92dbb12f14d9926401c4dc45316e3226bfe81db4b550ef` | 6333275 |
| `escrow_contract_deploy` | `a4c99a082e0d6b78d7745b21ed2c11ff5eaf1d43b2c8246bc6e075038e08670f` | 6333278 |
| `escrow_register` | `bab91a10596d3c1821c3f4310653ec53095e5723b6831e58ac55089dad85baaf` | 6333281 |
| `stranger_authorize_escrow` | `47dfb1240c82b7f5c936afd63d4264af07f2f4a8d81d643dd8f28baf64ee50bf` | 6333283 |
| `owner_set_authorized` | `4f4bb7de94fabb9f2660d9725e1f8943bc950d0cca4367171a9ee723d86ae19b` | 6333304 |
| `owner_mint` | `67fce28deb945faf2da0c9c0caa0e81f506fb1812ac821cf7ec21efb9be6ff08` | 6333330 |
| `owner_clawback` | `9cfada784a0e2620d052576a66acd17dcf1e2daddcd9a7ff6904c855f59c1a39` | 6333334 |
| `cover_revoke` | `d15d314dd83465773b11faeef869399567eef95b78f5cebda64aeafe44b23c9a` | 6333339 |
| `escrow2_contract_deploy` | `8b524366fc9147155b21a593698ec44955651e6ddbd41c1ecb16a32baec134a6` | 6333352 |
| `escrow2_register` | `5752b6b85e2b60edf3b657a9e08f991c4c9d9920b50622b7661bdac0987b32e8` | 6333355 |
| `controller_return_admin` | `59907ea141f9eb11bc22caa141e14419ed05d0f0a7c859ee6cf4274c95744925` | 6333360 |
