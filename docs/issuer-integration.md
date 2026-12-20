# Issuer integration

**Status:** issuer-facing integration material for Perihelion's covered loan. It is written for an issuer or fund administrator evaluating the contracts; it is not an agreement, endorsement or evidence that any issuer has approved or joined the project. No WisdomTree, Spiko or other issuer approval, partnership or production integration exists. The reusable arrangement is a proposed integration pattern with no official SEP status; see [docs/reference-architecture.md](reference-architecture.md) and [docs/conformance.md](conformance.md).

The pilot proposition, reserve-provider decision sheet and full public-source assessments for WisdomTree and Spiko are in [docs/pilot.md](pilot.md) (section 3). This document adds the issuer-controller lifecycle, the integration checklist, the adapter gap, and the status of the operational tooling. Where a fact is held in `docs/pilot.md`, the link is the source of record.

## 1. The issuer controller lifecycle

`contracts/issuer-controller` is an optional one-time handover of the GATED Stellar Asset Contract (SAC) admin role from the issuer account to a controller contract. The issuer can keep direct approval instead; the canonical covered-loan demonstration uses direct issuer approval and keeps controller-backed operation on an isolated market.

```mermaid
flowchart LR
    issuer["Issuer owner"] -->|"1. set_admin(controller) once on GATED"| controller["Issuer controller"]
    controller -->|"owner: approve_cover(cover)"| gated["GATED SAC authorization"]
    anyone["Anyone"] -->|"authorize_escrow(cover, escrow)"| controller
    controller -->|"checks cover approved + cover.is_escrow"| gated
    issuer -->|"owner: set_authorized / mint / clawback"| controller
    issuer -->|"owner: revoke_cover(cover)"| controller
    controller -->|"deauthorizes cover on GATED"| gated
    issuer -->|"owner: set_admin(new_admin)"| controller
```

| Step | What happens | Who may call | Code and tests |
|---|---|---|---|
| **1. Appoint a controller** | Deploy `IssuerController` with `(owner, gated)` and have the issuer call `set_admin(controller)` on the GATED SAC once. The controller becomes the SAC admin. The owner keeps the admin keys in one contract rather than in a browser key. | Issuer (current GATED SAC admin); constructor deployer; subsequent admin calls are owner-only | `contracts/issuer-controller/src/lib.rs:79-86` (`__constructor`), `152-156` (`set_admin`); unit tests `single_issuer_set_admin_makes_controller_the_sac_admin`, `set_admin_is_owner_only_and_issuer_can_take_admin_back`; real-cover setup `gates/src/controller.rs:32-88` |
| **2. Approve a specific market** | Owner calls `approve_cover(cover)`. It records `Approved(cover)` and calls GATED `set_authorized(cover, true)` in the same call, so the cover can hold GATED for the shared redemption pool. Owner auth is required. | Controller owner only | `contracts/issuer-controller/src/lib.rs:90-99`; unit test `approve_cover_authorizes_cover_on_gated_and_is_owner_only` |
| **3. Permit anyone to authorize a genuine registered escrow** | `authorize_escrow(cover, escrow)` is permissionless. It checks that `cover` is approved (`ControllerError::CoverNotApproved`) and that `cover.is_escrow(escrow)` is true (`ControllerError::NotEscrow`), then calls GATED `set_authorized(escrow, true)`. A loan therefore needs no per-loan issuer transaction. | Anyone | `contracts/issuer-controller/src/lib.rs:117-126`; `contracts/cover/src/lib.rs:382-384` (`is_escrow`); unit tests `authorize_escrow_is_permissionless_for_approved_cover`, `authorize_escrow_rejects_unregistered_address`, `authorize_escrow_rejects_unapproved_and_revoked_cover`; real-cover end-to-end tests in `gates/src/controller.rs` |
| **4. Retain the decision over individual redeemer eligibility** | The owner authorizes or deauthorizes a holder on GATED through `set_authorized(addr, authorize)`. `cover.register_redeemer(holder)` checks the issuer's GATED authorization and fails `CoverError::NotAuthorized` until the holder is authorized. | Controller owner only; holder calls the cover after authorization | `contracts/issuer-controller/src/lib.rs:131-135`; `contracts/cover/src/lib.rs:506-513`; unit test `set_authorized_is_owner_only`; gate test `unauthorized_outsider_cannot_register_or_withdraw_note` (`gates/src/attacks.rs`) |
| **5. Revoke a market** | Owner calls `revoke_cover(cover)`. It removes `Approved(cover)` from controller storage and calls GATED `set_authorized(cover, false)`. New escrows for that cover cannot be authorized through the controller; `authorize_escrow` fails `CoverNotApproved`. The cover's existing obligations are covered below. | Controller owner only | `contracts/issuer-controller/src/lib.rs:106-113`; unit test `revoke_cover_deauthorizes_cover_and_blocks_new_escrows`; testnet record with a stand-in cover in [docs/testnet/gate-ctl.md](testnet/gate-ctl.md) stage 7 |
| **6. Recover administrative control** | Owner calls `set_admin(new_admin)` (for example the original issuer account) to hand GATED's admin role back. The owner also keeps owner-only passthroughs for `set_authorized`, `mint` and `clawback`. Changing admin does not by itself restore any cover authorization removed in step 5. | Controller owner only | `contracts/issuer-controller/src/lib.rs:131-156`; unit tests `set_admin_is_owner_only_and_issuer_can_take_admin_back`, `mint_is_owner_only`, `clawback_is_owner_only`, `sac_flags_guard_unauthorized_mint_deauthorization_and_clawback`, `sac_without_flags_rejects_deauthorization_and_clawback` |

### What happens to existing obligations on revocation

The required statement, exactly as the plan states it:

> **Revoking a cover removes its authorization. Previously authorized loan escrows retain their authorization until separately changed. Returning administration alone does not automatically reauthorize the cover.**

What that means on-chain, and where each fact is established:

- **The cover is deauthorized on GATED.** `revoke_cover` removes its approval record and calls `set_authorized(cover, false)` (`contracts/issuer-controller/src/lib.rs:106-113`). The unit test asserts `gated.authorized(cover)` becomes `false`; [docs/testnet/gate-ctl.md](testnet/gate-ctl.md) stage 7 records the same result on the stand-in market.
- **Previously authorized loan escrows stay authorized.** `revoke_cover` does not iterate over escrows or call `set_authorized` for any of them. The unit test `revoke_cover_deauthorizes_cover_and_blocks_new_escrows` asserts that an escrow authorized before revocation is still `gated.authorized(escrow) == true` afterward. They remain authorized until the owner separately calls `set_authorized(escrow, false)` (`contracts/issuer-controller/src/lib.rs:131-135`).
- **New escrows from a revoked cover cannot be authorized through the controller.** `authorize_escrow` rejects the revoked cover with `ControllerError::CoverNotApproved` and leaves the new escrow unauthorized (`contracts/issuer-controller/src/lib.rs:117-126`; unit test `authorize_escrow_rejects_unapproved_and_revoked_cover`).
- **Existing loans still close.** Repayment and settlement do not depend on the cover being authorized on GATED. Tests `settle_succeeds_with_cover_deauthorized` and `repay_succeeds_with_cover_deauthorized` (`gates/src/attacks.rs:2354`, `2467`) close a loan with orphans while the cover is deauthorized. For the escrow-deauthorized case, see `settle_succeeds_with_escrow_deauthorized` (`gates/src/attacks.rs:2415`) and `repay_succeeds_with_escrow_deauthorized` (`gates/src/covered.rs:179`). Positive GATED transfers that require the cover are deferred: orphans stay reserved in the escrow, explicit `sync_orphans` returns `SyncBlocked` (9), and sync succeeds after re-authorization. `complete_redeem` transfers GATED from the cover and will revert while the cover is deauthorized, leaving the request pending; the same failed-transfer path is tested for a revoked holder in `orphaned_note_redeems_from_shared_pool`.
- **New loans from a revoked cover fail early.** `cover.open_loan` checks the cover's GATED authorization and rejects a deauthorized cover with `CoverError::NotAuthorized` (`contracts/cover/src/lib.rs:301-305`; gate test `open_loan_rejects_unauthorized_cover`). An already-open loan is not affected by that check.
- **Returning administration is not re-authorization.** `set_admin(new_admin)` only calls the GATED `set_admin`; it does not call `set_authorized` or restore the removed `Approved(cover)` entry (`contracts/issuer-controller/src/lib.rs:152-156`). After admin is returned, the former cover remains unauthorized until the new admin explicitly authorizes it on GATED (or a controller is appointed and approves it again). Unit tests pin each half (`set_admin_is_owner_only_and_issuer_can_take_admin_back`, `revoke_cover_deauthorizes_cover_and_blocks_new_escrows`); the combined sequence is also recorded with the stand-in cover in [docs/testnet/gate-ctl.md](testnet/gate-ctl.md) stages 7 and 8.

### What is demonstrated, and where

- **Local, real cover and Blend wasm:** `gates/src/controller.rs` sets up GATED with auth-required, revocable and clawback flags, hands admin to the controller in the issuer's one `set_admin` call, approves the cover through the controller, and authorizes the escrow with no auth entries. `controller_authorized_escrow_repays_without_per_loan_issuer_action` and `controller_authorized_escrow_settles_and_buyer_claims_without_per_loan_issuer_action` complete repayment and settlement/claim with no per-loan issuer action and assert the controller remains SAC admin.
- **Public testnet, stand-in cover:** [docs/testnet/gate-ctl.md](testnet/gate-ctl.md) records handover, owner approval, permissionless escrow authorization, rejected stranger calls, owner-only `set_authorized`/`mint`/`clawback`, revocation blocking a new escrow, and admin takeback on a fresh `TCTL` asset using `contracts/cover-standin`. The real cover was not used on testnet because its constructor needs a live Blend pool, NOTE, cash asset and governor; the controller with the real cover is covered locally by `gates/src/controller.rs`.
- **Canonical covered-market demonstration:** the uploaded 26 December runbook keeps direct issuer authorization (`cover_authorize`) as the default for the public covered market. The controller-backed route is exercised on an isolated market, as planned, and is not the default scripted testnet path ([docs/testnet/runbook-dec26.md](testnet/runbook-dec26.md), `scripts/testnet/gate_a.sh`).

## 2. Issuer integration checklist

1. **Confirm the asset model and flags.** The contracts use Stellar Asset Contract operations: issuer `authorized()`, `set_authorized()`, `set_admin()`, `mint()` and `clawback()`. Set auth-required, revocable and clawback flags on GATED before trustlines as needed (`gates/src/fixture.rs:117-121`). Revocation of a cover depends on the revocable flag; the controller unit tests `sac_flags_guard_unauthorized_mint_deauthorization_and_clawback` and `sac_without_flags_rejects_deauthorization_and_clawback` pin the flag requirements. A Soroban-native token with its own permission manager needs the compatibility work described for Spiko below.
2. **Choose the authorization path.** Use direct issuer approval for the canonical path (authorize the cover once and each loan escrow once). Or appoint `contracts/issuer-controller` with the owner key, call GATED `set_admin(controller)` once, and `approve_cover(cover)`; then anyone can authorize a genuine registered escrow and the owner retains redeemer eligibility, revocation and recovery.
3. **Decide who is authorized to receive shares.** Issuer approval on GATED is an explicit decision for each redeemer. Before authorizing a holder as a redeemer, confirm the holder can receive GATED and the issuer is willing to permit the indirect exposure through NOTE described in the next step.
4. **Review the indirect exposure and pool custody.** A liquidation bidder can hold a seized NOTE position and use it as Blend collateral while `c_factor` is 0.90; `l_factor == 0` only stops NOTE itself being borrowed out of the pool. The cover holds pooled GATED market-wide for orphaned NOTE, and a clawback from the pool lowers the redemption rate. The issuer should understand that contract custody appears in issuer records and how income accrual and time-based allocation treat shares in the escrow or cover pool (see the WisdomTree questions below and [docs/pilot.md](pilot.md)).
5. **Set up the market prerequisites.** The Blend pool must list USDC and NOTE with NOTE `l_factor == 0`, have the oracle configured, and hand the pool admin role to `contracts/pool-governor`, which rejects a borrowable NOTE reserve, bounds listed changes and cannot hand admin away (`contracts/cover/src/lib.rs:301-316`; `contracts/pool-governor/src/lib.rs:79-107`, `136-211`). On testnet the NOTE reserve queue unlocks `2026-12-26T13:47:55Z`; see [README.md](../README.md#version-and-artifact-compatibility).
6. **Name an operator for permissionless calls.** Someone must call `sync_orphans`, eligible `settle`, stale `del_auction` and ready `complete_redeem`; no fee or reimbursement pays these callers. `keeper/` implements the rules (`keeper/README.md`), is tested on a local network and is not deployed on testnet.
7. **Plan reconciliation and reporting.** Agree with the transfer agent what records are needed; the reconciliation report is planned, not built (section 4 below).
8. **Publish the evidence boundaries.** Identify the network, contract addresses, artifact hashes and version differences ([docs/integration.md](integration.md#3-version-and-artifact-compatibility)); disclose the team-controlled issuer, mock oracle prices, test assets and participants; no external audit has been completed. A production market needs a real price guard and issuer approvals that do not exist today.

## 3. Issuer integration assessments

These assessments state public-source observations and what would have to be tested. They are not endorsements, approvals or partnerships; no WisdomTree or Spiko approval or partnership has been established. The full assessment text is in [docs/pilot.md](pilot.md) section 3; this section records the integration status and adapter gap without duplicating it.

### What works today (any issuer)

Perihelion currently checks authorization through classic Stellar Asset Contract operations: `cover.register_redeemer` calls `StellarAssetClient::authorized(holder)` (`contracts/cover/src/lib.rs:506-513`), `cover.open_loan` checks the cover's GATED authorization (`contracts/cover/src/lib.rs:301-305`), and the optional issuer controller calls SAC `set_authorized`, `set_admin`, `mint` and `clawback` (`contracts/issuer-controller/src/lib.rs:90-156`). This is exercised locally with the team-controlled `GATED` test asset (auth required, revocable, clawback) and with a stand-in cover on a fresh `TCTL` test asset on testnet. It has not been tested against any production issuer token. The covered market itself is not deployed on testnet; the NOTE reserve is queued for `2026-12-26T13:47:55Z`.

### WisdomTree — recommended first assessment

| Item | Status / what is needed |
|---|---|
| Identity | WisdomTree's Stellar issuer metadata identifies **WTGXX** using asset code **WTGX**. Keep WTGXX separate from the WTSY example in [docs/market.md](market.md)'s dated issuer flag table; the WTGXX issuer account and flags were not fetched in the dated 2026-12-19 check, so they are missing coverage rather than confirmed either way. |
| Why assessed first | WisdomTree's [WTGXX fund FAQ](https://dataspanapi.wisdomtree.com/pdr/documents/WEBSITE_FUND_DETAILS/WDT/US/EN-US/WTGXX_3/#page=3) discusses collateral and lending integrations, a 3:30 p.m. ET processing cutoff and time-based income allocation. Its [onchain secondary-market service](https://www.wisdomtree.com/onchain/onchain-markets) is an existing competing route; Perihelion must explain when it is preferable. |
| What works today | Nothing has been tested against WTGX or WTGXX. The contracts work with a classic Stellar Asset Contract using auth-required, revocable and clawback flags; WTGX's actual contract form and flags are the first thing to confirm. The issuer account and flags are missing from the dated check. |
| What an integration needs | Confirm the WTGX SAC form and flags; then obtain issuer decisions on the evaluation questions in [docs/pilot.md](pilot.md): whether contract custody (per-loan escrow and cover pooled custody) is acceptable; how approved contracts appear in issuer records and what authorization process applies to cover, escrow and redeemer; whether NOTE's indirect economic exposure is acceptable; how income accrual and time-based allocation are assigned while shares sit in escrow or the cover pool; and whether a dealer can commit reserve inventory and receive restricted shares after issuer approval. A transfer-agent reconciliation report (planned, section 4) would support the records and income questions. Any dedicated adapter, if needed, would have to be specified after those checks. |
| Status | **No WisdomTree approval, pilot, partnership or integration exists.** |

### Spiko — second assessment

| Item | Status / what is needed |
|---|---|
| Public contract model | Spiko publishes [Stellar fund, permission-manager and redemption-manager contracts](https://docs.spiko.io/documentation/tokenization/addresses/). Its [transfer documentation](https://docs.spiko.io/documentation/tokenization/transfers/) requires approved addresses, and its [Stellar implementation](https://github.com/spiko-tech/stellar-contracts/blob/main/contracts/token/src/contract.rs) uses a separate permission manager rather than relying only on Stellar Asset Contract authorization. Spiko was not located as a classic issuer in the dated [docs/market.md](market.md) check; its tokens appear to be Soroban-native (unverified). |
| What works today | Perihelion's current issuer checks call Stellar Asset Contract operations (the authorization check in `cover.register_redeemer` and the optional controller's SAC admin handover). Those checks are designed for classic Stellar assets wrapped by a SAC. The contracts have not been tested against Spiko's token contract, permission manager or redemption manager. |
| What an adapter would need | An explicit compatibility assessment of Spiko's token contract, permission manager and redemption manager against Perihelion's cover, escrow and issuer-controller calls. Potentially a dedicated adapter that queries and uses Spiko's permission manager for holder approval and registration instead of the SAC `authorized`/`set_authorized` operations. A decision on how Spiko redemption-manager timing interacts with Perihelion's 17,280-ledger redemption delay and the cover's pooled redemption rate. Tests against the actual Spiko contract interfaces before any claim that the integration works. |
| Status | **No Spiko approval, partnership or integration exists.** Current Perihelion contracts should not be described as compatible with Spiko without the adapter work and tests above. |

## 4. Planned transfer-agent reconciliation report

**Planned for a later round; not implemented in this checkout.** No `keeper/src/reconciliation.ts`, `keeper/test/reconciliation.test.ts` or reconciliation view in `web/src/pages/Market.tsx` exists on this branch.

The proposed report would let a prospective issuer or transfer agent reconcile the official ownership record with contract activity. It should cover, per holder or position:

- Original holder.
- Contract custody address.
- Time and quantity deposited.
- Time spent in the escrow.
- Time spent in shared cover custody.
- Recipient authorization.
- Pending claims.
- Final delivery.
- Unresolved dividend or income entitlement.
- Indirect economic exposure through NOTE.

The report must flag questions that require an issuer decision and **must not infer legal ownership from contract balances**. WisdomTree's published material describes wallet-level income allocation based on holding duration and its transfer agent maintains the official ownership record; the report is designed to reconcile against that record, not replace it. This is a keeper feature for a later round and is not evidence that any issuer has agreed to it.

## 5. Operational and tooling status (§4.6)

| Tooling item | Status in this checkout | Where / what is needed |
|---|---|---|
| Contract interfaces and TypeScript consumers | **Present** | Contracts in `contracts/`; keeper contract bindings in `keeper/src/contracts/`; web call layer in `web/src/lib/`. The interfaces are the repository source, not a separately versioned package. |
| Deployment compatibility manifest | **Partial** | `deployments/testnet.json` records network, contract IDs, salts, NOTE reserve queue and title escrows; the human-readable version and artifact table is in [docs/integration.md](integration.md#3-version-and-artifact-compatibility). A machine-readable release manifest with instance/template hashes and matching revision is planned ops/release work and is not in this checkout. |
| Read-only transaction verifier | **Planned (ops lane); not present here** | `make verify-demo` and `keeper/src/verify-demo.ts` are not in this checkout's `Makefile`. The planned verifier should validate the source revision, network and deployed contract identities; match each transaction to its successful receipt; check actual transaction-specific token movements, the escrow's NOTE position, borrower USDC receipt, zero extra TGATE into Blend, the buyer cap, and the redemption request/ready ledger/holder/completion/GATED delta. It should label results as live, archived metadata, locally observed, simulated or unavailable. Do not claim it runs until the ops lane lands it. |
| Keeper deployment and recovery guide | **Partial** | `keeper/README.md` documents discovery, rules, configuration and local integration; `keeper/test/local/long-redeem.result.md` records a local long-redemption run. The keeper is not deployed on testnet. Testnet deployment and recovery operations are still pending. |
| Economic test vectors | **Present** | [docs/ECONOMICS.md](ECONOMICS.md) contains the buyer-economics formulas, worked examples and the measured local gate values. |
| Issuer integration checklist | **Present** | Section 2 of this document. |
| Historical and current contract version boundaries | **Present** | [docs/integration.md](integration.md#3-version-and-artifact-compatibility) separates the historical title-escrow `c4e8da4c...`, current fixture `5d5b2b23...`, deployed testnet NOTE `7ced86fc...`, pinned Blend wasm hashes and pending cover/governor. Historical artifacts without matching attestations remain explicitly identified. Draft SEP-55's build-verification approach is a future consideration for new builds, not something this checkout claims to have applied. |
