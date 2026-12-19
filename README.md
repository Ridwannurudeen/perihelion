# Tidelock

## What it is

Tidelock is a covered-loan market for permissioned or regulated tokenized assets on Blend v2: the gated asset stays in a per-loan escrow and never enters the pool, and a buyer pre-commits USDC so any stranger can close a distressed loan in one call. Title mode adds on-chain fault attribution for a failed delivery of tokenized shares.

GATED is a Stellar asset whose issuer has auth required, revocable and clawback set, the flag set tokenized money-market funds use on Stellar. For each loan, the lender (the buyer) reserves USDC in a per-loan escrow and the borrower pledges GATED into it. A cover contract mints NOTE 1:1 against the GATED; the escrow posts NOTE as Blend collateral and borrows USDC to the borrower; the buyer's reserved USDC stays in the escrow to settle the loan or take the GATED.

## Who it is for

- **Tokenized fund issuers** who need borrowers to pledge fund shares as collateral without those shares leaving the issuer's authorization and clawback perimeter.
- **Holders of gated assets** who want USDC liquidity against their shares while keeping the issuer's controls on who may receive them.
- **USDC buyers and lenders** who reserve USDC for a specific loan and take the gated collateral on settlement if the borrower does not repay.
- **Counterparties in a title transfer** who need a neutral, on-chain verdict on which side failed to deliver shares (title mode).

## Market

Stellar carries $4.92B of distributed RWA value with 24,106 holders (rwa.xyz, live 2026-12-19) against Blend v2's $97.2M TVL (DefiLlama, live 2026-12-19), and RedStone put RWA-accepting Blend pools just above $2M in August 2026. Market fit, competitors, counter-evidence and first users are in [docs/market.md](docs/market.md).

## The problem

On a stock Blend v2 pool that lists GATED directly, the issuer cannot stop an unapproved party from taking over the collateral through liquidation. In the test `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), an approved holder supplies 1,000 GATED and borrows 850 USDC. The price is marked down to 0.90 and a liquidation auction opens. A stranger with no GATED authorization fills the auction, holds the GATED position, and borrows 100 USDC against it. The issuer's authorization stops the stranger from withdrawing GATED, and the pool's GATED balance is unchanged, but the collateral position now belongs to the stranger.

The fix is a restricted receipt token as the Blend reserve. Gate (e), `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`), shows Blend accepting NOTE as a reserve: the unregistered stranger who fills a liquidation still gets the NOTE position, but withdrawing NOTE fails with `NotAllowed` (`NoteError`), and the pool's NOTE balance is unchanged.

## How it works

### Contracts

| Contract | Path | Role |
|---|---|---|
| Cover | `contracts/cover` | One per market `(pool, GATED, NOTE, USDC)`. NOTE minter. Deploys per-loan escrows, registers them as NOTE holders, mints and burns NOTE, and holds the shared redemption pool. |
| NOTE | `contracts/note` | Restricted SEP-41 token. Transfers only move between the pool and a registered holder. Mint and burn require the cover's auth. Its constructor needs no minter auth, so it can deploy before the cover. |
| Covered escrow | `contracts/covered-escrow` | One per loan. Holds the buyer's USDC reserve and the borrower's GATED. Owns the Blend position. Exits with `repay`, `settle`, `claim`, `cancel` and `sync_orphans`. |
| Pool governor | `contracts/pool-governor` | The Blend pool admin for the market. Exposes a small set of admin actions and has no `propose_admin`, so it can never hand the role away. |
| Title desk | `contracts/title-desk` | Deploys title-mode escrows and runs `deliver`: pull, then probe on failure, in one call. |
| Title escrow | `contracts/title-escrow` | One per title-mode loan. Never holds the shares; is the spender on the underwriter's allowance and moves them to a fixed recipient. |
| Loan escrow | `contracts/loan-escrow` | Direct-collateral escrow used by gates (c) and (d): same exit shape, with raw GATED in the pool. Not used by the covered market. |

### The covered loan

1. **Fund.** The buyer and borrower call `cover.open_loan(borrower, buyer, reserve, maturity)`, and both authorize it. On this branch the cover checks that it is authorized on GATED, that the pool admin is its configured governor, and that NOTE's `l_factor` is zero in the pool; the hardened governor policy merging on `fix/governor-hardening` also checks the governor's `note()` and `cash()` getters. It deploys a `covered-escrow` for this loan alone, registers it as a NOTE holder, and the escrow's constructor pulls `reserve` USDC from the buyer. Before `open`, the buyer can call `escrow.cancel()` to recover the reserve; the escrow becomes `Settled` and cannot be opened later.
2. **Open.** The issuer authorizes the escrow on GATED. The borrower calls `escrow.open(collateral, borrow)`. `borrow` cannot exceed `reserve`, and NOTE's `l_factor` must still be zero. The escrow pulls the borrower's GATED, the cover mints the same amount of NOTE to the escrow (`mint_for` refuses to mint more NOTE than the GATED the escrow holds), and the escrow supplies the NOTE as Blend collateral and borrows USDC to the borrower in one `submit`.
3. **Repay.** The borrower calls `escrow.repay(max_amount)` while the loan is `Open`. `max_amount` must be at least the current Blend debt; any excess above the debt is refunded. The escrow sends only the Blend requests it needs (repay if there is debt, delete a live liquidation auction if one exists, withdraw collateral if any remains), burns only the NOTE withdrawn in that call, and sends the buyer's full reserve back to the buyer. If the USDC transfer to the buyer fails (for example, the buyer lowered its trustline limit), the reserve stays in the escrow and the escrow emits `cash_held`; repayment still settles. The borrower gets back the GATED above any orphaned NOTE backing.
4. **Settle and claim.** `escrow.settle(caller, max_topup)` repays the whole Blend debt from the escrow's reserve, plus a caller top-up if the reserve is short, deletes a live auction, withdraws and burns the NOTE, and marks the loan `Settled`, all in one call. The borrower may call it at any time. Anyone else may call it while a liquidation auction is live or after maturity; before that a non-borrower fails with `NotSettleable`. Settlement does not depend on the escrow or cover being authorized on GATED: if the GATED transfer to the cover fails, orphans stay outstanding and the GATED stays reserved in the escrow until a later `sync_orphans` succeeds. `claim` is separate: the buyer calls it after settlement to receive the GATED not backing orphaned NOTE plus any cash left in the escrow. If the GATED transfer fails, the escrow emits `gated_held` and keeps the GATED; if the cash transfer fails, it emits `cash_held` and keeps the cash. `claim` can be called again after the issuer or trustline condition is fixed.
5. **Orphaned NOTE.** If an outsider fills part of a liquidation auction, the seized NOTE stays in the pool at the outsider's position. The outsider is not registered with NOTE, so it cannot withdraw the NOTE. Anyone may call `escrow.sync_orphans()` on an `Open` or `Settled` loan (and `repay` and `settle` call the same logic). The escrow computes its orphan count as outstanding NOTE at the cover minus the NOTE it still holds as Blend collateral (rounded up), then transfers `min(GATED held, orphans)` GATED to the cover. Only if that transfer succeeds does it call `cover.pool_orphans`, which recomputes the orphan count itself, adds the orphans to `pooled_notes` and the moved GATED to `pooled_gated`, and reduces the escrow's outstanding count. If the GATED transfer fails (for example, the issuer deauthorized the escrow or the cover), nothing is recorded: settlement still succeeds, the orphans stay outstanding and the GATED stays reserved in the escrow until a later `sync_orphans` succeeds.
6. **Redemption.** The issuer authorizes the outsider on GATED. The holder calls `cover.register_redeemer(holder)`; the cover checks the issuer's authorization on GATED and registers the holder with NOTE. The holder withdraws the seized NOTE from the pool to its own address. `cover.request_redeem(holder, amount, min_payout)` burns `amount` NOTE immediately and reserves that amount of the pool's unrequested `pooled_notes`; pending requests cannot exceed `pooled_notes - pending`. After one day of ledgers (17,280 ledgers), anyone may call `cover.complete_redeem(holder)`. It pays `amount * pooled_gated / pooled_notes`, rounded down, where `pooled_gated` is the lesser of the stored `pooled_gated` and the GATED the cover actually holds. The payout must be at least `min_payout` and above zero, otherwise completion reverts and the request stays pending. Without a clawback the payout is 1:1; after a clawback every orphaned-NOTE holder shares the loss pro rata. The request delay gives open loans time to sync their orphans before a rate is fixed.
7. **Decayed partial fill.** If a partially filled auction has decayed so that the escrow's remaining NOTE collateral is worth less than its Blend debt, `settle` takes a bad-debt path. The escrow calls `cover.fill_auction`, and the cover fills the rest of the auction from its own Blend position; Blend moves the escrow's residual debt to the backstop. The escrow pays the cover's scaled bid from the reserve (or a caller top-up), the cover repays its own debt and withdraws the NOTE lot to the escrow (`release_lot`), the escrow burns the withdrawn NOTE, pools any orphans and settles. The buyer pays at most `reserve * kept / collateral_amount` USDC, and the rest of the reserve is returned on `claim`.
8. **Governor.** The pool's Blend admin is the `pool-governor`. On this branch its owner can take the admin role (`accept_admin`, which also cancels any NOTE reserve update queued before the handover), queue reserve updates (`queue_set_reserve` rejects any NOTE config with `l_factor != 0`), cancel queued updates, update pool parameters, set emissions config, and set status, but only to active status 0. It has no `propose_admin`, so it can never hand the role to another address. **Hardened policy, merging** on `fix/governor-hardening` (unmerged, not on this branch): the governor learns the cash asset; listed NOTE changes are limited to `supply_cap`, `enabled` and a higher `c_factor`; listed cash parameters may only move in the safer direction (`c_factor`, `l_factor`, `util` stay level or rise; `max_util`, rates and `reactivity` stay level or fall); `update_pool` may only lower `min_collateral` or raise `max_positions`; `accept_admin` cancels every queued reserve update and refuses a pool where listed NOTE is already borrowable; and the governor exposes `note()` and `cash()` getters that the cover checks in `open_loan`.

### Loan lifecycle

```mermaid
stateDiagram-v2
    [*] --> Funded: open_loan reserves buyer USDC
    Funded --> Settled: buyer cancel returns reserve
    Funded --> Open: issuer authorizes escrow; borrower opens with GATED
    Open --> Open: Blend auction opens when unhealthy
    Open --> Settled: borrower repay
    Open --> Settled: borrower settle anytime
    Open --> Settled: anyone settles if auction live or matured
    Settled --> Settled: buyer claim; anyone may sync_orphans
    note right of Open
        A partial liquidation fill leaves orphaned NOTE in the pool.
        sync_orphans pools it at any time after the fill;
        repay and settle also pool it.
    end note
```

### Contracts and calls

```mermaid
flowchart LR
    buyer["Buyer (reserves USDC)"]
    borrower["Borrower (issuer-approved)"]
    escrow["Covered escrow (one per loan)"]
    cover["Cover (NOTE minter + shared redemption pool)"]
    pool["Blend v2 pool (unmodified)"]
    issuer["Issuer (GATED flags)"]

    buyer -->|"reserve USDC"| escrow
    borrower -->|"GATED"| escrow
    escrow -->|"mint_for: NOTE 1:1 against GATED"| cover
    cover -->|"NOTE"| escrow
    escrow -->|"supply NOTE as collateral, borrow USDC"| pool
    pool -->|"USDC loan"| borrower
    escrow -->|"sync_orphans / pool_orphans: min GATED held, orphans"| cover
    escrow -->|"claim: GATED excess + leftover USDC"| buyer
    cover -->|"fill_auction and release_lot on decayed fill"| pool
    issuer -.->|"set_authorized cover once"| cover
    issuer -.->|"set_authorized escrow per loan"| escrow
```

### Title mode

`title-escrow` is the spender on the underwriter's allowance and moves shares to the recipient fixed at construction. It never holds the asset. Its `probe` runs a self-transfer that always reverts with `ProbeOk` (9001) and rolls back. If `pull` failed and `probe` fails with an allowlisted Stellar Asset Contract error, the fault is on the underwriter's side; if `probe` reverts with `ProbeOk`, the underwriter's side is sound and the fault is on the borrower's side.

`title-desk` deploys every title-escrow itself (`open_escrow`) and records it. `open_escrow` rejects an asset whose executable is not a Stellar Asset Contract (`NotStellarAsset`, 9102) and rejects the asset's issuer as underwriter (`IssuerUnderwriter`, 9103). `deliver(escrow)` is admin-only, rejects escrows the desk did not open (`UnknownEscrow`, 9101), and calls `pull`; on success it returns `Delivered`. If `pull` fails with a contract error in the allowlist `{6, 9, 10, 11, 13}`, it calls `probe` in the same invocation: `ProbeOk` gives `BorrowerSide`, an allowlisted contract error gives `UnderwriterSide`, anything else gives `Inconclusive`. Any other pull failure is `Inconclusive`.

## Gates and evidence

Gate results are recorded in [docs/GATES.md](docs/GATES.md). Testnet runs are in [docs/testnet/gate-a.md](docs/testnet/gate-a.md) and [docs/testnet/gate-f.md](docs/testnet/gate-f.md); raw state and hashes are in `scripts/testnet/`.

| Gate | Check | Result | Evidence |
|---|---|---|---|
| (a) Official factory pool | Pool on Blend v2's official testnet factory with TGATE and USDC; holder posts 1,000 TGATE and borrows 100 USDC | Pass, testnet 2026-12-18 | [gate-a.md](docs/testnet/gate-a.md), tx `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405` |
| (b) Before: stock pool listing GATED | Unapproved stranger fills a liquidation, holds the GATED position and borrows 100 USDC against it, then cannot withdraw GATED | Pass, local | `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), [GATES.md](docs/GATES.md) |
| (c) Covered exit in one call | `settle` repays and withdraws with or without a live auction | Pass, local | `covered_exit_no_auction_is_one_call`, `covered_exit_with_open_auction_is_one_call` (`gates/src/gate_cd.rs`), [GATES.md](docs/GATES.md) |
| (d) Revoked buyer | Buyer revocation does not block repayment; new auction and claim fail while revoked | Pass, local | `revoked_buyer_repay_succeeds_and_new_auction_fails` (`gates/src/gate_cd.rs`), [GATES.md](docs/GATES.md) |
| (e) Restricted NOTE reserve | Blend lists NOTE; registered holder supplies, borrows, repays, withdraws; unregistered liquidation filler cannot withdraw NOTE | Pass, local | `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`), [GATES.md](docs/GATES.md) |
| (f) Title-mode fault attribution | `deliver` returns Delivered, BorrowerSide, UnderwriterSide or Inconclusive; unregistered escrow rejected | Pass, local and testnet 2026-12-18/19 | [gate-f.md](docs/testnet/gate-f.md), `title-desk` and `title-escrow` tests, txs below |

The covered market contracts (`cover`, `covered-escrow`, `note`, `pool-governor`) are not deployed on testnet yet. Deployment is in progress; no testnet contract IDs exist for them on this branch. The recorded testnet gate (a) run lists TGATE directly on the pool and does not deploy the cover or the governor. On `lane/ops`, the NOTE reserve is queued 2026-12-19 to unlock `2026-12-26T13:47:55Z` (see known limits); it is not applied yet. The covered flow is proven by the local gate tests against Blend's pinned wasm.

## Testnet evidence

All ids and hashes below are copied from `docs/testnet/gate-a.md`, `docs/testnet/gate-f.md`, `scripts/testnet/gate_a.txs` and `scripts/testnet/gate_f.txs`. The full transaction lists are in the `.txs` files.

### Contract ids (gate a)

| What | ID |
|---|---|
| Pool factory v2 (Blend official) | `CDV6RX4CGPCOKGTBFS52V3LMWQGZN3LCQTXF5RVPOOCG4XVMHXQ4NTF6` |
| Backstop v2 (Blend official) | `CBDVWXT433PRVTUNM56C3JREF3HIZHRBA64NB2C3B2UNCKIS65ZYCLZA` |
| Comet BLND:USDC LP (Blend official) | `CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM` |
| BLND | `CB22KRA3YZVCNCQI64JQ5WE7UY2VAV7WFLK6A2JN3HEX56T2EDAFO7QF` |
| USDC (Blend test issuer) | `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU` |
| Pool "TidelockGateA" | `CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2` |
| Oracle (`oracle_mock.wasm`, hash `66c0b87b...`) | `CDXAJLARN654GDOULJBIDXNSCPJRCWW2JNMKUA6R5WQUSMI74O2ID22B` |
| TGATE SAC (the GATED test asset) | `CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB` |
| TGATE issuer (auth required, revocable, clawback) | `GDQQYR2ESI3I3Q2RNEGXLWVTBZDKTM3T675ENNYFYSEDAOSIFJEJWER6` |
| Pool admin and oracle admin (`tidelock-admin`) | `GCD27DD7TVOCMRUOKJMEXXL26YI2CTW2TVV2MMYGUSF2TFOB6G2FDMIA` |
| Backstop depositor and USDC lender (`tidelock-whale`) | `GAKV4AOPD3YKIHGYW2BCMBNCRWH4HEOM3JNTCDDO2WXRY5B2KIG2H7EH` |
| Authorized TGATE holder and borrower (`tidelock-holder`) | `GCJNU3U2OEHBHFE3NOEYWNOLQGVFD3A32KJ3XVMZSDISULND6WYR5M4F` |

### Contract ids (gate f)

| What | ID |
|---|---|
| TPROBE issuer (`tidelock-pissuer`, auth required, revocable, clawback) | `GC4GH7OFK6YHRVY7CVE74QPGIKPDP7JB6P22H5OFZZAOUQ77I6CGNPJ6` |
| TPROBE SAC | `CD2QASF7HE76GV55SNYS2VJH5S4HKXT2SGGERAJWUEK5I6MA2BHADOMR` |
| TCASH SAC | `CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU` |
| title-desk (admin `tidelock-desk` `GCIDICGQ7STMXYFRRLKDEEPFHXHLSCNZRR6G2DPF37VFRPUMJHTMGUZ6`) | `CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ` |
| title-desk wasm hash | `7ecdc6fdf086081f2a03aa410362b02109f1d25ae6d029fb2232fe55bb80c0f7` |
| title-escrow wasm hash (fixed in the desk; equals `contracts/title-desk/testdata/title_escrow.wasm`) | `c4e8da4c22d7e5d997576cc462d5ab9fa6b2dafcda73713830cdc6e5bf6b6aea` |

Title-mode escrows and case transactions:

| Case | Escrow | Verdict | Tx hash |
|---|---|---|---|
| 5, happy path | `CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX` | Delivered | `9ae8a584d1c5f59057b5f8d51dd4625e6116a1f19ef4100b1af1745788530272` |
| 1, sell-offer forgery | `CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO` | UnderwriterSide (#10, #10) | `b564e7d96140c07684042ed736f40058f74a7e0ac4033752b7dde038394a26ec` |
| 2, buyer trustline limit 500 | `CADU7A3NYPLRTGPX7ZNLSENGG6SGXASQGCRWTGRSQ5XUG2SIE3QUIWZW` | BorrowerSide (#10, #9001) | `42628804c5125272dd979bc0040ce8db42ad541c92d3523af929dabba30b00ab` |
| 3, buyer has no trustline | `CB2JWLSAUJZXQ77QKDRNZBPHPY5C7WWOTK2IIG2HRVVRZPU74DJPWLRY` | BorrowerSide (#13, #9001) | `e29aa7c6c71b2258178f4d77d901144ed6a9b9f179c2a42b52e82148757631ec` |
| 4, underwriter is issuer | `CCNEDNIOKBUJ44PH4HHO7O4X6XHRI5T3BDMAN3AYFQRLVEHUK5RGWT2Z` | Delivered (it mints) | `d5e564820de86ef942595d578a7d11a012e2759a789748b25b72b87012c98570` |
| 5 retry | (same escrow as case 5) | Inconclusive (#9003) | `1f760fdad833b6bfc836d9f040b37bf7f74307b2aea6ec318659504fce4c9809` |
| stray escrow not opened by desk | `CDGF5GTEXME76IUQWGS2XWVBKQRATV36QDXLIJVZ5QTE52T2R7NOQ2IF` | rejected 9101 in simulation, no tx | none |

### Key transaction hashes

Gate (a) (`scripts/testnet/gate_a.txs`):

| Step | Tx hash |
|---|---|
| `gated_issuer_flags` | `a79db03c4d312d957d5b8a218fca153a1ce1d718fbf5457208bf008350d52c00` |
| `gated_sac_deploy` | `2dd5775fb17cca5e57d6e361c0faf8b9b8437afa92d9883c9c626dfbad38423b` |
| `holder_authorize` | `61229a43bf5a9b858a1d170c59aa8e2ad1184a8bfbfa8c294896d7a723cdedd5` |
| `holder_mint_tgate` | `560ab6330da65644ecab9a9a57ba2b34c064b76646ca252c1a6d8ced653a66e2` |
| `oracle_deploy` | `c2793276644155e564f5d468caa5026d2661756bdbe768b8d5fddefc8f451bab` |
| `oracle_set_data` | `976fa1a65a22815920f5bf5dea506c6a4a2ceec11c1630f6e6ab82475366b4d2` |
| `pool_deploy` | `5402982af7295da7fb73d40d5529d69ba58a74714d60f9fa5bb2b60c72be275f` |
| `pool_set_usdc` | `7263ec9bd16e314c91b0c612a53f93f359022fd9210bb2c5e201e3002cec2e10` |
| `pool_set_gated` | `1b739bc2a3aaccce035919ca4fbf0ad379b0f2eee5a45270e8267de01b63c93c` |
| `gated_authorize_pool` | `f3d318c48f7a22d31017f32d07e14348be9a121a6a67b462362f174b40f4f3f0` |
| `pool_set_status_0` | `574a66c818bdac941ed7c84c88028c2ad1199f3077b44968bb48658dc915fb09` |
| `pool_supply_usdc` | `54b8f17c49c0db79efed40d4e72b0b65aa5a00403358f943542aee918e107c2c` |
| `pool_collateral_and_borrow` | `896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405` |

Gate (f) setup (`scripts/testnet/gate_f.txs`):

| Step | Tx hash |
|---|---|
| `escrow_upload` | `652642ff6ca504e2881d436ac93846925230988b04216652b92993e7f24778e4` |
| `desk_upload` | `97cadebd19947d4f473b87873fc81a6fd0e388700fc4951715b09d0acb82f93b` |
| `desk_deploy` | `2a3c65072846b49d0e8687aa60b60745bc42adb8349951487dc484a7fe9bdfe1` |
| `stray_escrow_deploy` | `c9dedc988e3c093132db16dce3c0909758aa6c66f462b0d396f2b6c60ced461b` |

## Security properties

Each property is tied to the test that proves it. Unless noted, tests are in `gates/src/attacks.rs`; other files are named.

- **In the covered flow, GATED stays in the per-loan escrow and never reaches an unapproved holder or the pool.** `outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`).
- **NOTE moves only between the pool and registered holders, and only the holder can burn its NOTE for redemption.** `outsider_fill_cannot_take_note_or_gated`, `redeem_stranger_cannot_burn_holders_note`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`).
- **NOTE is minted only against GATED held by a registered escrow; negative amounts are rejected by NOTE, and the cover rejects zero or negative amounts for its mint and burn.** `note_without_gated_cannot_be_minted`, `negative_amounts_are_rejected` (`contracts/note`). The unmerged `lane/props` commit `0e6f8da` adds zero-amount rejection and amount checks before allowances inside NOTE itself; they are not on this branch.
- **NOTE cannot be borrowed.** `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails`; the control `note_borrow_succeeds_when_lfactor_nonzero_control` shows the same borrow succeeds when `l_factor` is nonzero. The loan guards are `open_rejects_borrowable_note_reserve` and `open_loan_rejects_borrowable_note_reserve`.
- **The pool admin can never make NOTE borrowable or hand the admin role to another address.** `governor_rejects_borrowable_note_reserve`, `governor_cannot_transfer_admin`, `open_loan_requires_governor_admin`, `pre_handover_queued_note_update_is_neutralised`, `note_reserve_change_cannot_block_live_loans`; governor unit tests `rejects_borrowable_note_reserve`, `accept_admin_cancels_note_queue_and_keeps_other_assets`, `only_active_status_and_owner_auth` (`contracts/pool-governor`).
- **A reserve backs one loan only, and a funded escrow can be canceled by the buyer and never opened later.** `second_loan_needs_its_own_reserve`, `buyer_can_cancel_funded_escrow`; direct-collateral escrow: `reserve_covers_one_loan_only` (`gates/src/gate_cd.rs`).
- **A covered loan exits in one call (`repay` or `settle`), including with a live auction, after a full or partial liquidation, or with zero debt left.** `open_then_settle_with_live_auction_buyer_claims_gated`, `repay_clears_live_auction_and_returns_gated`, `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve` (`gates/src/covered.rs`), `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles`, `decayed_bid_partial_fill_settles_through_bad_debt`; direct-collateral: `covered_exit_no_auction_is_one_call`, `covered_exit_with_open_auction_is_one_call` (`gates/src/gate_cd.rs`).
- **A stranger cannot force a healthy loan to exit.** `stranger_cannot_force_healthy_exit`; direct-collateral: `stranger_cannot_force_a_healthy_loan_to_exit` (`gates/src/gate_cd.rs`).
- **A revoked buyer cannot block settlement, and a buyer cannot block repayment by refusing the reserve.** `revoked_buyer_cannot_block_settlement`, `buyer_cannot_block_repay_by_refusing_reserve`; direct-collateral: `revoked_buyer_repay_succeeds_and_new_auction_fails` (`gates/src/gate_cd.rs`).
- **Issuer deauthorization of the cover or escrow does not block settlement or repayment.** `settle_succeeds_with_cover_deauthorized`, `settle_succeeds_with_escrow_deauthorized`, `repay_succeeds_with_cover_deauthorized`. `open_loan` still fails with `NotAuthorized` if the cover is not authorized on GATED (`open_loan_rejects_unauthorized_cover`).
- **A clawback on one loan does not touch other borrowers or buyers.** `clawback_on_one_loan_is_isolated`.
- **Orphaned NOTE joins one shared redemption pool as soon as it exists, sync is permissionless and idempotent, and losses are shared pro rata.** `orphaned_note_redeems_from_shared_pool`, `clawback_loss_is_shared_pro_rata`, `rounding_never_overpays`, `open_loan_orphans_join_pool_before_settlement`, `sync_orphans_is_idempotent`, `sync_orphans_after_partial_fill`, `cover_clawback_loss_is_shared_pro_rata`, `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`, `pool_orphans_and_sync_orphans_auth`.
- **Redemption is a delayed two-step request with a minimum payout, and only the holder can request it.** `redeem_delay_and_min_payout`, `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder`, `redeem_stranger_cannot_burn_holders_note`, `redeem_cannot_drain_unsettled_backing`.
- **Foreign NOTE sent into an escrow cannot lock that loan's repayment or settlement.** `foreign_note_cannot_lock_settlement`.
- **NOTE can deploy without the minter's authorization, and a redeemer registers only if the issuer has authorized it on GATED.** `note_deploys_without_minter_auth`, `unauthorized_outsider_cannot_register_or_withdraw_note`.
- **Repay and settle accounting is exact.** `repay_below_debt_fails_cleanly`, `repay_max_amount_absorbs_accrued_interest`, `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly` (`gates/src/covered.rs`).
- **Title mode: only the desk can call the escrow, `probe` changes nothing, `pull` runs once, and inputs are validated.** `only_desk_can_call`, `probe_reverts_with_probe_ok_and_changes_nothing`, `pull_only_happens_once`, `unauthorized_contract_can_be_spender`, `negative_pay_is_rejected`, `constructor_rejects_negative_shares`, `constructor_rejects_zero_shares` (`contracts/title-escrow`).
- **Title mode: fault attribution has one verdict per cause, and everything else stays inconclusive.** `delivered`, `borrower_deauthorized_is_borrower_side`, `underwriter_frozen_is_underwriter_side`, `shares_moved_is_underwriter_side`, `allowance_revoked_is_underwriter_side`, `retry_after_delivery_is_inconclusive`, `host_error_is_inconclusive`, `non_allowlisted_code_is_inconclusive`, `probe_fallthrough_is_inconclusive`, `unregistered_escrow_is_rejected`, `non_sac_asset_is_rejected`, `issuer_cannot_be_underwriter`, `open_escrow_needs_admin_and_records_escrow`, `only_admin_can_deliver` (`contracts/title-desk`); escrow-side probes `allowance_expired_is_underwriter_side`, `clawback_at_underwriter_is_underwriter_side` (`contracts/title-escrow`).

### Attack tests in `gates/src/attacks.rs`

| Test | What it pins |
|---|---|
| `outsider_fill_cannot_take_note_or_gated` | Partial auction fill leaves NOTE at the outsider's position; outsider cannot withdraw NOTE (`NotAllowed`); buyer gets only GATED above orphaned NOTE. |
| `second_loan_needs_its_own_reserve` | One escrow's reserve cannot fund a second loan; the same escrow cannot open twice. |
| `revoked_buyer_cannot_block_settlement` | Settle succeeds after issuer revokes buyer; claim delivers cash, holds GATED and emits `gated_held`. |
| `stranger_cannot_force_healthy_exit` | Non-borrower `settle` before maturity with no live auction fails `NotSettleable`. |
| `clawback_on_one_loan_is_isolated` | Clawback on loan A does not affect loans B and C; cover refuses further NOTE without GATED backing; buyer A gets cash only. |
| `note_without_gated_cannot_be_minted` | `mint_for` refuses more NOTE than GATED backing; only registered escrows can mint; zero and negative amounts fail. |
| `orphaned_note_redeems_from_shared_pool` | Partial fill's NOTE is pooled on settlement; issuer-approved, registered redeemer withdraws NOTE and redeems at the pool rate; buyer claims the rest. |
| `clawback_loss_is_shared_pro_rata` | After two full fills, a clawback on one loan is shared equally by both orphaned-NOTE holders. |
| `rounding_never_overpays` | Redemption rounds down; the pool never pays out more GATED than it holds. |
| `full_liquidation_fill_still_settles` | Full fill leaves zero escrow debt and collateral; borrower or stranger can `settle` or `repay`; backstop carries unpaid debt; liquidators redeem. |
| `zero_debt_with_collateral_still_settles` | A 0.85 price full fill leaves zero debt but some collateral; settle and repay still work. |
| `unauthorized_outsider_cannot_register_or_withdraw_note` | Issuer-unauthorized outsider fails `register_redeemer` (`NotAuthorized`) and cannot withdraw NOTE (`NotAllowed`). |
| `redeem_cannot_drain_unsettled_backing` | NOTE from an open loan with no pooled backing cannot request redemption; after settlement pools the orphans the request succeeds. |
| `note_cannot_be_borrowed` | With NOTE `l_factor` zero, borrowing NOTE from the pool fails even with USDC collateral. |
| `note_borrow_succeeds_when_lfactor_nonzero_control` | Control: with `l_factor` 0.9 the same NOTE borrow succeeds, showing the guard is `l_factor`. |
| `note_unborrowable_with_zero_l_factor_alone` | Zero `l_factor` alone blocks dust and normal NOTE borrows even when `util` and `max_util` would allow them. |
| `dust_note_borrow_fails` | A 1-stroop NOTE borrow fails under the shipped zero-`l_factor` config. |
| `open_loan_rejects_borrowable_note_reserve` | `cover.open_loan` fails `NoteBorrowable` before moving the buyer's reserve when NOTE `l_factor` is nonzero. |
| `buyer_can_cancel_funded_escrow` | Only the buyer can cancel a `Funded` escrow; reserve returns; cancel fails on `Open`; settled escrow cannot reopen or claim. |
| `open_rejects_borrowable_note_reserve` | `escrow.open` fails `NoteBorrowable` before moving GATED; the same open succeeds at `l_factor` zero. |
| `foreign_note_cannot_lock_settlement` | Foreign NOTE withdrawn into a live escrow does not block repay or settle and does not change the buyer's payout. |
| `governor_rejects_borrowable_note_reserve` | Governor rejects a NOTE reserve config with nonzero `l_factor`; zero-`l_factor` NOTE and other asset updates pass. |
| `governor_cannot_transfer_admin` | Governor exposes no `propose_admin`; the pool admin cannot propose a new admin directly. |
| `open_loan_requires_governor_admin` | Cover refuses `open_loan` (`NotGovernor`) until the pool admin is the configured governor. |
| `pre_handover_queued_note_update_is_neutralised` | `accept_admin` cancels a NOTE update queued before handover; it cannot apply after the timelock; loans still open. |
| `note_reserve_change_cannot_block_live_loans` | Attempts to re-enable NOTE borrowing, change status and change other admin parameters leave NOTE `l_factor` zero and live loans repay and settle. |
| `open_loan_rejects_unauthorized_cover` | Cover fails `open_loan` (`NotAuthorized`) when the issuer has not authorized it on GATED. |
| `settle_succeeds_with_cover_deauthorized` | With the cover deauthorized, settle still succeeds; orphans stay outstanding and reserved; after reauthorization `sync_orphans` pools them. |
| `settle_succeeds_with_escrow_deauthorized` | With the escrow deauthorized, settle succeeds; claim pays cash and holds all GATED until reauthorization and sync; then claim pays the remainder. |
| `repay_succeeds_with_cover_deauthorized` | With the cover deauthorized, repay succeeds and borrower gets GATED above orphans; later sync pools orphans. |
| `open_loan_orphans_join_pool_before_settlement` | An open loan's orphans can be synced into the shared pool before settlement; after a clawback both holders get half regardless of redemption order. |
| `sync_orphans_is_idempotent` | Anyone can call `sync_orphans` with no auth; a second call changes no balances. |
| `sync_orphans_after_partial_fill` | Sync records exact orphans after partial fills; later repay and settle do not double count; both liquidators redeem in full. |
| `cover_clawback_loss_is_shared_pro_rata` | A clawback on the cover's pooled GATED halves the rate for both holders; a later healthy loan joins an empty pool at par. |
| `note_deploys_without_minter_auth` | NOTE deploys with no auth entries; the constructor fixes the minter in config, and only the minter can mint or register (`contracts/note/src/lib.rs:262-310`). |
| `pool_orphans_and_sync_orphans_auth` | `cover.pool_orphans` needs the registered escrow's auth; stranger and no-auth calls fail; unregistered address fails `NotEscrow`; anyone can call `sync_orphans`. |
| `redeem_stranger_cannot_burn_holders_note` | A stranger cannot request redemption of another holder's NOTE; `request_redeem` needs holder auth. |
| `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata` | A clawback and an open loan's sync during the one-day delay set the lower rate before completion; both holders get half; pending cap is enforced. |
| `redeem_delay_and_min_payout` | Completion before 17,280 ledgers fails `RedeemTooEarly`; payout below `min_payout` fails `PayoutBelowMin`; a second request fails `RedeemPending`. |
| `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder` | Zero pool yields `ZeroPayout` and the request stays pending; a stranger with no auth can complete another holder's request, paying only the holder. |
| `buyer_cannot_block_repay_by_refusing_reserve` | Buyer lowering its USDC trustline limit cannot block repay; reserve stays in escrow with `cash_held`; claim retries after the limit is restored. |
| `decayed_bid_partial_fill_settles_through_bad_debt` | 99% fill at 0.90 leaves 10 NOTE and 4.250427129 USDC debt; settle fills through the cover, buyer pays 4.2925022 USDC and gets 10 GATED, and the backstop absorbs the residual debt. |

## Known limits

- **Orphaned NOTE can be borrowed against until redeemed.** NOTE's `c_factor` stays 0.90, so a liquidation filler that holds a seized NOTE position can use it as Blend collateral to borrow other assets until the NOTE is redeemed. `l_factor` zero stops the NOTE reserve itself being borrowed out of the pool; it does not stop a holder using NOTE collateral.
- **Shared pro-rata redemption.** All orphaned-NOTE holders redeem from one market-wide pool at `amount * pooled_gated / pooled_notes`, rounded down. A clawback on one loan or on the cover's pooled GATED reduces the rate for every orphaned-NOTE holder, not only holders from that loan. Borrowers and buyers are isolated per loan (`clawback_on_one_loan_is_isolated`), but orphaned-NOTE holders are not.
- **Redemption delay and stuck requests.** `request_redeem` burns the holder's NOTE immediately. Completion pays the rate after 17,280 ledgers. If the pool is empty or the payout is below the holder's `min_payout`, `complete_redeem` reverts and the request stays pending; this branch has no cancel path for a pending request.
- **Issuer actions each loan needs.** The issuer must set auth required, revocable and clawback on GATED; authorize the cover once on GATED; authorize each new loan escrow on GATED so it can hold GATED (the test fixture does this in `CoverFixture::open_loan`); and authorize a liquidation filler on GATED before the filler can register as a redeemer and redeem orphaned NOTE. `open_loan` fails with `NotAuthorized` if the cover is not authorized (`open_loan_rejects_unauthorized_cover`). A revoked or deauthorized buyer still gets its cash; the GATED stays in the escrow and emits `gated_held` until the issuer re-authorizes it.
- **Pool governor scope.** On this branch the governor blocks NOTE `l_factor != 0` and restricts status to active 0, and it cannot hand the admin role away. It does not restrict other reserve fields (for example NOTE `c_factor`, USDC `l_factor`, rates or `util`), `update_pool` or emissions config. A NOTE `l_factor` update queued before handover is cancelled by `accept_admin`; a NOTE update already applied before handover is not changed by the governor. **Hardened policy, merging** on `fix/governor-hardening` (unmerged, not on this branch) adds a cash asset to the governor, bounds NOTE and cash reserve changes so positions stay healthy and debt stays no more expensive, bounds `update_pool` (`min_collateral` only falls, `max_positions` only rises), makes `accept_admin` cancel every queued reserve update and refuse a pool where listed NOTE already has nonzero `l_factor`, and exposes `note()`/`cash()` getters checked by `cover.open_loan`. Findings F9-F11 in `SECURITY.md` track the review findings that depend on that merge.
- **Blend pool status and backstop (open finding F12).** Pool liveness depends on the Blend backstop staying above its threshold and on queued backstop withdrawals staying below 50%. If the threshold falls below 100% or queued withdrawals reach 50%, anyone can call `update_status` and move the pool to on-ice (status 3). On-ice or frozen status with a live liquidation auction blocks `repay` and `settle` on this branch (Blend issue `#1206`; open finding F12 in `SECURITY.md`). A fix is being built; it is not on this branch and is not claimed fixed. In a decayed partial-fill settlement, Blend moves residual debt to the backstop; Tidelock does not insure the backstop.
- **NOTE amount validation on this branch.** NOTE rejects negative amounts (`negative_amounts_are_rejected`) but not zero amounts inside the token itself; the cover's `mint_for` and `burn_for` reject zero and negative amounts (`note_without_gated_cannot_be_minted`). The unmerged `lane/props` commit `0e6f8da` adds `ZeroAmount` rejection and checks amounts before allowances in NOTE; it is not on this branch.
- **Testnet backstop funding.** The gate (a) backstop was funded through Blend's testnet faucet in a way Blend does not intend: the endpoint is meant for the Blend UI, and the run claimed from 25 throwaway accounts (`tidelock-f1` to `tidelock-f25`) plus one manual claim, then pooled the assets into one account and deposited them as backstop LP shares. The assets are testnet tokens with no value, but this is not how the faucet is meant to be used. [docs/testnet/gate-a.md](docs/testnet/gate-a.md) states this in full. The backstop LP has no withdrawal queued; withdrawing requires Blend's 17-day queue (`Q4W_LOCK_TIME`).
- **Testnet coverage so far.** The recorded testnet runs on this branch cover gate (a) (a pool on the official factory with TGATE and USDC, with raw TGATE listed) and gate (f) (title mode). The covered-market contracts (`cover`, `covered-escrow`, `note`, `pool-governor`) are proven by local gate tests against Blend's pinned wasm, not yet by testnet transactions; deployment is in progress and no covered-market testnet contract IDs exist on this branch. On `lane/ops`, the NOTE reserve was queued on 2026-12-19 (tx `e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec`, ledger 6332884, queued at `2026-12-19T13:47:55Z`) and unlocks at `2026-12-26T13:47:55Z` (`scripts/testnet/gate_a.env` on `lane/ops`); it is not applied yet.
- **Title-mode requirements no code enforces yet.** `balance(U) >= N` is not proof of deliverable shares: an open SDEX sell offer locks the underwriter's shares without lowering the Stellar Asset Contract balance, and `docs/testnet/gate-f.md` case 1 shows that pull and probe both fail with the same SAC error #10 while the balance still reads N. The loan flow must check for SDEX liabilities before using title mode. `title-desk.open_escrow` rejects the issuer as underwriter on this branch (`issuer_cannot_be_underwriter`), but `title-escrow` itself has no such check, and `docs/testnet/gate-f.md` still lists "U must not be the issuer" as a requirement for the loan flow. The desk's admin is trusted to open escrows and to call `deliver`; `title-escrow.pay` exists but no loan flow uses it yet. A production desk also needs the simulation headroom described in `docs/testnet/gate-f.md` (4,096 write bytes and 1,000,000 stroops of resource fee on failed deliveries).
- **No fee and no external audit.** No contract charges a fee (see [docs/ECONOMICS.md](docs/ECONOMICS.md)). Two internal reviews ran on 2026-12-19; no external audit has been done. See [SECURITY.md](SECURITY.md).

## How to run

Requirements: WSL Ubuntu or Linux, Rust installed via rustup, the `wasm32v1-none` target, and `stellar-cli` 30.0.1 on `PATH`. On Windows, run everything inside WSL: the MSVC linker is not installed on the build machine.

```bash
rustup target add wasm32v1-none
# Install stellar-cli 30.0.1 and put `stellar` on PATH.
```

### Tests

This branch has no `Makefile`. Once the ops lane's `Makefile` merges, run `make test`. Until then, from the repo root in WSL or Linux run:

```bash
CARGO_TARGET_DIR=$HOME/tidelock-target cargo test -p gates   # about 90 seconds
CARGO_TARGET_DIR=$HOME/tidelock-target cargo test --workspace
```

The ops lane's `Makefile` (on `lane/ops`, not on this branch) defines these targets: `all` (`fmt test build verify`), `fmt` (`cargo fmt --all -- --check`), `test` (`cargo test -p gates` then `cargo test --workspace --exclude gates`), `build` (`stellar contract build --locked`), `verify` (checks the pinned `blend-wasm` hashes and rebuilds and compares the `covered-escrow`, `title-escrow` and `pool-governor` test wasm), `demo` (`bash scripts/demo.sh`), `health` (`bash scripts/testnet/health.sh`) and `clean-clone` (`bash scripts/clean-clone-check.sh`).

The full suite in `gates/` includes the 42 attack and regression tests in `gates/src/attacks.rs`, the covered-loan happy paths in `gates/src/covered.rs` (9 tests), and the gate tests in `gate_b.rs` (1), `gate_cd.rs` (6) and `gate_e.rs` (1). Contract unit tests live in `contracts/note` (1), `contracts/pool-governor` (3), `contracts/title-desk` (14) and `contracts/title-escrow` (14). The gate suite runs against Blend v2's unmodified wasm pinned in `blend-wasm/`; the hashes are in `blend-wasm/SHA256SUMS`.

Use a `CARGO_TARGET_DIR` under your home directory, never a Windows path, and run one `cargo test` at a time against a shared target directory. Rebuild test wasm after changing a contract that another crate loads from `testdata/`:

```bash
CARGO_TARGET_DIR=$HOME/tidelock-target stellar contract build --package covered-escrow
cp $CARGO_TARGET_DIR/wasm32v1-none/release/covered_escrow.wasm gates/testdata/covered_escrow.wasm

CARGO_TARGET_DIR=$HOME/tidelock-target stellar contract build --package title-escrow
cp $CARGO_TARGET_DIR/wasm32v1-none/release/title_escrow.wasm contracts/title-desk/testdata/title_escrow.wasm
```

### Demo on testnet

**Pending, and gated on the NOTE unlock.** On `lane/ops` (not on this branch), `make demo` runs `scripts/demo.sh`: one command, about 3 minutes, that runs the covered-loan story on the existing testnet pool and prints one plain line and the tx hash per step (setup and governor handover, a covered loan and repayment, a liquidated loan with an orphaned-NOTE redemption, and the title-mode happy path). The script stops before sending anything until the queued NOTE reserve unlocks at `2026-12-26T13:47:55Z` (queued 2026-12-19, tx `e553a00e...`, see `scripts/testnet/gate_a.env` on `lane/ops`). `make health` on `lane/ops` is a read-only check of the pool, the NOTE reserve state and the oracle. No covered-market testnet transaction is recorded yet.

### Web app

The web app lives in `web/` on its own lane and is not on this branch yet. It is a React, Vite and TypeScript app that connects Freighter or local throwaway keypairs and reads contract ids from `deployments/testnet.json`:

```bash
cd web
npm run dev
```

Without `deployments/testnet.json` it shows a "not deployed yet" state rather than fake contract ids.

### Testnet scripts

The recorded runs can be repeated in WSL with `stellar-cli` 30.0.1 and the local `tidelock-*` identities:

```bash
scripts/testnet/gate_a.sh    # gate (a): pool, reserves, backstop, first borrow
scripts/testnet/gate_f.sh    # gate (f): title-desk deliver cases
```

`gate_a.sh` on this branch also has `governor` and `cover` stages; they were not part of the recorded run below. `lane/ops` adds the covered-market stages `note_queue`, `note_apply`, `note_oracle`, `cover`, `note_deploy`, `governor`, `cover_authorize` and `later`, and records the NOTE reserve queue. Both scripts are idempotent by stage, save state in `scripts/testnet/gate_*.env`, and log hashes to `scripts/testnet/gate_*.txs`.

## Repository layout

```text
.
├── README.md                       this file
├── SECURITY.md                     threat model, invariants, attack test mapping, known limits
├── AGENTS.md                       build, test and evidence rules for AI agents
├── Cargo.toml, Cargo.lock          Rust workspace: soroban-sdk 30.0.0
├── blend-wasm/                     pinned Blend v2 wasm (pool, factory, backstop, comet, emitter, oracle mock)
│   ├── SHA256SUMS                  pinned hashes; do not edit
│   └── LICENSE-BLEND               Blend's MIT license
├── contracts/
│   ├── cover/                      per-market NOTE minter, loan factory, shared redemption pool
│   ├── covered-escrow/             per-loan escrow over NOTE (the covered loan)
│   ├── note/                       restricted SEP-41 NOTE token
│   ├── pool-governor/              Blend pool admin wrapper
│   ├── loan-escrow/                direct-collateral escrow for gates (c) and (d)
│   ├── title-desk/                 title-mode desk and deliver verdicts
│   └── title-escrow/               title-mode spender escrow
├── docs/
│   ├── GATES.md                    recorded gate results
│   ├── ECONOMICS.md                buyer economics and worked examples
│   ├── market.md                   market fit, competitors, counter-evidence, first users
│   ├── submission.md               draft hackathon submission text
│   ├── video-script.md             demo video shot list (planning only)
│   └── testnet/
│       ├── gate-a.md               gate (a) testnet run
│       └── gate-f.md               gate (f) testnet run
├── gates/                          integration tests against Blend's pinned wasm
│   ├── src/attacks.rs              42 attack and regression tests
│   ├── src/covered.rs              covered-loan happy paths
│   ├── src/gate_b.rs, gate_cd.rs, gate_e.rs, fixture.rs, blend.rs
│   └── testdata/covered_escrow.wasm  built escrow wasm loaded by fixture.rs
└── scripts/testnet/                gate_a.sh and gate_f.sh with saved env, txs and log
```

## What is mocked

- **The issuer.** GATED, TGATE and TPROBE are Stellar test assets whose issuer flags (auth required, revocable, clawback) we set and whose issuer keys we hold (`GDQQYR2...` for TGATE, `GC4GH7O...` for TPROBE). Authorization, minting and clawback are controlled by us, not by a real fund administrator.
- **The price oracle.** Tests use Blend's mock oracle (`blend-wasm/oracle_mock.wasm`, hash `66c0b87b...`). Tests set the price to 1.00 at open and move it to 0.90 or 0.85 by hand. On testnet our oracle contract `CDXAJLAR...` runs the same mock wasm and prices both assets at 1.00, refreshed on every run because Blend rejects prices older than 24 hours.
- **Liquidity providers and bidders.** The USDC lender, backstop depositor and liquidation fillers are test accounts we create and fund with minted test tokens: `whale` in the local fixture (100,000 USDC supplied to the pool, 50,000 LP shares deposited to the backstop) and `tidelock-whale` on testnet. Buyers, borrowers, liquidators and outsiders in the tests are generated or throwaway keypairs we control.
- **Auth in local tests.** Local tests use the Soroban test environment; most calls run under `mock_all_auths()`. The `settle`, `repay`, `request_redeem` and `pool_orphans` tests run with real auth and mock only the caller's own signature; `complete_redeem` is permissionless and tested with no auth entries. The escrow authorizes the pool's token pulls itself with `authorize_as_current_contract`. Blend itself is not mocked: the tests load Blend v2's unmodified wasm pinned in `blend-wasm/` (hashes in `blend-wasm/SHA256SUMS`).
- **Testnet assets and accounts.** All assets are testnet tokens with no value. Blend's test issuer provides USDC and BLND; the backstop was funded through Blend's faucet as described under known limits. Gate (f) uses throwaway classic accounts (`tidelock-u1`, `tidelock-u2`, `tidelock-u3`, `tidelock-u5`, `tidelock-bok`, `tidelock-blim`, `tidelock-bnone`) and adds a flat 4,096 write bytes and 1,000,000 stroops of resource fee to every `deliver` transaction because simulation under-counts write bytes for failed deliveries (`docs/testnet/gate-f.md`, finding 1).

## License

Blend's wasm in `blend-wasm/` is MIT licensed; the license text is in [blend-wasm/LICENSE-BLEND](blend-wasm/LICENSE-BLEND), and the pinned hashes are in `blend-wasm/SHA256SUMS`. No other license file is present in this repository.
