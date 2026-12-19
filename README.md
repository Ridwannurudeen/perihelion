# Tidelock

## What it is

Tidelock lets a lender fund a USDC loan against an issuer-gated, tokenized real-world asset on an unmodified Blend v2 pool, without the gated asset ever reaching an unapproved holder. The gated asset (GATED) is a Stellar asset whose issuer has auth required, revocable and clawback set, the flag set tokenized money-market funds use on Stellar. For each loan, the lender (the buyer) reserves USDC in a per-loan escrow and the borrower pledges GATED into it. A cover contract mints NOTE 1:1 against the GATED; the escrow posts NOTE as Blend collateral and borrows USDC to the borrower; the buyer's reserved USDC stays in the escrow to settle the loan or take the GATED. A second product, title mode, classifies a failed delivery of tokenized shares on-chain.

## Who it is for

- **Tokenized fund issuers** who need borrowers to pledge fund shares as collateral without those shares leaving the issuer's authorization and clawback perimeter.
- **Holders of gated assets** who want USDC liquidity against their shares while keeping the issuer's controls on who may receive them.
- **USDC buyers and lenders** who reserve USDC for a specific loan and take the gated collateral on settlement if the borrower does not repay.
- **Counterparties in a title transfer** who need a neutral, on-chain verdict on which side failed to deliver shares (title mode).

## The problem

On a stock Blend v2 pool that lists GATED directly, the issuer cannot stop an unapproved party from taking over the collateral through liquidation. In the test `before_unapproved_filler_wins_and_token_stays_in_pool` (`gates/src/gate_b.rs`), an approved holder supplies 1,000 GATED and borrows 850 USDC. The price is marked down to 0.90 and a liquidation auction opens. A stranger with no GATED authorization fills the auction, holds the GATED position, and borrows 100 USDC against it. The issuer's authorization stops the stranger from withdrawing GATED, and the pool's GATED balance is unchanged, but the collateral position now belongs to the stranger.

The fix is a restricted receipt token as the Blend reserve. Gate (e), `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`), shows Blend accepting NOTE as a reserve: the unregistered stranger who fills a liquidation still gets the NOTE position, but withdrawing NOTE fails with `NotAllowed` (`NoteError`), and the pool's NOTE balance is unchanged.

## How it works

### Contracts

| Contract | Path | Role |
|---|---|---|
| Cover | `contracts/cover` | One per market `(pool, GATED, NOTE, USDC)`. NOTE minter. Deploys per-loan escrows, registers them as NOTE holders, mints and burns NOTE, holds the shared redemption pool. |
| NOTE | `contracts/note` | Restricted SEP-41 token. Transfers only move between the pool and a registered holder. Mint and burn require the cover's auth. |
| Covered escrow | `contracts/covered-escrow` | One per loan. Holds the buyer's USDC reserve and the borrower's GATED. Owns the Blend position. Exits with `repay`, `settle`, `claim`, `cancel`. |
| Pool governor | `contracts/pool-governor` | The Blend pool admin for the market. Exposes only safe admin actions and can never hand the role away. |
| Title desk | `contracts/title-desk` | Deploys title-mode escrows and runs `deliver`: pull, then probe on failure, in one call. |
| Title escrow | `contracts/title-escrow` | One per title-mode loan. Never holds the shares; is the spender on the underwriter's allowance and moves them to a fixed recipient. |
| Loan escrow | `contracts/loan-escrow` | Direct-collateral escrow used by gates (c) and (d): same exit shape, with raw GATED in the pool. Not used by the covered market. |

### The covered loan

1. **Fund.** The buyer and borrower call `cover.open_loan(borrower, buyer, reserve, maturity)`, and both authorize it. The cover checks that it is authorized on GATED, that the pool admin is its configured governor, and that NOTE's `l_factor` is zero in the pool. It deploys a `covered-escrow` for this loan alone, registers it as a NOTE holder, and the escrow's constructor pulls `reserve` USDC from the buyer.
2. **Open.** The issuer authorizes the escrow on GATED. The borrower calls `escrow.open(collateral, borrow)`. `borrow` cannot exceed `reserve`, and NOTE's `l_factor` must still be zero. The escrow pulls the borrower's GATED, the cover mints the same amount of NOTE to the escrow (`mint_for` refuses to mint more NOTE than the GATED the escrow holds), and the escrow supplies the NOTE as Blend collateral and borrows USDC to the borrower in one `submit`.
3. **Repay.** The borrower calls `escrow.repay(max_amount)`. The borrower pays the USDC debt (any excess above the debt is refunded), the escrow deletes a live liquidation auction if there is one, withdraws the NOTE, burns the NOTE withdrawn, and sends the buyer's full reserve back to the buyer. The borrower gets back the GATED above any orphaned NOTE backing.
4. **Settle and claim.** `escrow.settle(caller, max_topup)` repays the whole Blend debt from the escrow's reserve, plus a caller top-up if the reserve is short, deletes a live auction, withdraws and burns the NOTE, and marks the loan `Settled`, all in one call. The borrower may call it at any time. Anyone may call it while a liquidation auction is live or after maturity. `claim` is separate: the buyer calls it after settlement to receive the GATED not backing orphaned NOTE plus any cash left in the escrow. Because delivery is separate, a buyer the issuer has revoked cannot block settlement.
5. **Orphaned NOTE.** If an outsider fills part of a liquidation auction, the seized NOTE stays in the pool at the outsider's position. The outsider is not registered with NOTE, so it cannot withdraw the NOTE. On settlement the escrow moves `min(GATED held, outstanding NOTE)` GATED to the cover and calls `pool_orphans`, which adds the escrow's outstanding NOTE to the cover's `pooled_notes` and the moved GATED to `pooled_gated`. The buyer claims only the remaining GATED. To redeem, the issuer first authorizes the outsider on GATED, the cover registers it as a redeemer, and the outsider withdraws the NOTE from the pool and calls `cover.redeem(holder, amount)`. `redeem` burns the NOTE and pays `amount * pooled_gated / pooled_notes`, rounded down. Without a clawback this is 1:1. After a clawback, all orphaned-NOTE holders share the shortfall pro rata, while borrowers and buyers stay isolated per loan.
6. **Governor.** The pool's Blend admin is the `pool-governor`. Its owner can take the admin role (`accept_admin`, which also cancels any NOTE reserve update queued before the handover), queue reserve updates (`queue_set_reserve` rejects any NOTE config with `l_factor != 0`), cancel queued updates, update pool parameters, set emissions config, and set status, but only to active status 0. It has no `propose_admin`, so it can never hand the role to another address.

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
    escrow -->|"pool_orphans: min GATED held, outstanding"| cover
    escrow -->|"claim: GATED excess + leftover USDC"| buyer
    issuer -.->|"set_authorized cover once"| cover
    issuer -.->|"set_authorized escrow per loan"| escrow
```

### Title mode

`title-escrow` is the spender on the underwriter's allowance and moves shares to the recipient fixed at construction. It never holds the asset. Its `probe` runs a self-transfer that always reverts with `ProbeOk` (9001) and rolls back. If `pull` failed and `probe` fails with an allowlisted Stellar Asset Contract error, the fault is on the underwriter's side; if `probe` reverts with `ProbeOk`, the underwriter's side is sound and the fault is on the borrower's side.

`title-desk` deploys every title-escrow itself (`open_escrow`) and records it. `open_escrow` rejects an asset whose executable is not a Stellar Asset Contract (`NotStellarAsset`, 9102) and an issuer acting as underwriter (`IssuerUnderwriter`, 9103). `deliver(escrow)` is admin-only, rejects escrows the desk did not open (`UnknownEscrow`, 9101), and calls `pull`; on success it returns `Delivered`. If `pull` fails with a contract error in the allowlist `{6, 9, 10, 11, 13}`, it calls `probe` in the same invocation: `ProbeOk` gives `BorrowerSide`, an allowlisted contract error gives `UnderwriterSide`, anything else gives `Inconclusive`. Any other pull failure is `Inconclusive`.

## Security properties

Each property is tied to the test that proves it. Unless noted, tests are in `gates/src/attacks.rs`; other files are named.

- **In the covered flow, GATED stays in the per-loan escrow and never reaches an unapproved holder or the pool.** `outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`).
- **NOTE moves only between the pool and registered holders.** `outsider_fill_cannot_take_note_or_gated`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`).
- **NOTE is minted only against GATED held by a registered escrow, and negative or zero amounts are rejected.** `note_without_gated_cannot_be_minted`, `negative_amounts_are_rejected` (`contracts/note`).
- **NOTE cannot be borrowed.** `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails`; the control `note_borrow_succeeds_when_lfactor_nonzero_control` shows the same borrow succeeds when `l_factor` is nonzero. The loan guards are `open_rejects_borrowable_note_reserve` and `open_loan_rejects_borrowable_note_reserve`.
- **The pool admin can never make NOTE borrowable or hand the admin role to another address.** `governor_rejects_borrowable_note_reserve`, `governor_cannot_transfer_admin`, `open_loan_requires_governor_admin`, `pre_handover_queued_note_update_is_neutralised`, `note_reserve_change_cannot_block_live_loans`; governor unit tests `rejects_borrowable_note_reserve`, `accept_admin_cancels_note_queue_and_keeps_other_assets`, `only_active_status_and_owner_auth` (`contracts/pool-governor`).
- **A reserve backs one loan only, and a funded escrow can be canceled by the buyer and never opened later.** `second_loan_needs_its_own_reserve`, `buyer_can_cancel_funded_escrow`; direct-collateral escrow: `reserve_covers_one_loan_only` (`gates/src/gate_cd.rs`).
- **A covered loan exits in one call (repay or settle), including with a live auction or after a full liquidation.** `open_then_settle_with_live_auction_buyer_claims_gated` (`gates/src/covered.rs`), `repay_clears_live_auction_and_returns_gated` (`gates/src/covered.rs`), `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve` (`gates/src/covered.rs`), `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles`. Direct-collateral escrow: `covered_exit_no_auction_is_one_call`, `covered_exit_with_open_auction_is_one_call` (`gates/src/gate_cd.rs`).
- **A stranger cannot force a healthy loan to exit.** `stranger_cannot_force_healthy_exit`; direct-collateral escrow: `stranger_cannot_force_a_healthy_loan_to_exit` (`gates/src/gate_cd.rs`).
- **A revoked buyer cannot block settlement; delivery is separate and a failed GATED transfer emits `gated_held`.** `revoked_buyer_cannot_block_settlement`; direct-collateral escrow: `revoked_buyer_repay_succeeds_and_new_auction_fails` (`gates/src/gate_cd.rs`).
- **A clawback on one loan does not touch other borrowers or buyers; orphaned-NOTE holders share losses pro rata from one shared pool.** `clawback_on_one_loan_is_isolated`, `orphaned_note_redeems_from_shared_pool`, `clawback_loss_is_shared_pro_rata`.
- **Redeem cannot drain an open loan's backing, and rounding never overpays.** `redeem_cannot_drain_unsettled_backing`, `rounding_never_overpays`.
- **Foreign NOTE sent into an escrow cannot lock that loan's repayment or settlement.** `foreign_note_cannot_lock_settlement`.
- **Repay and settle accounting is exact.** `repay_below_debt_fails_cleanly`, `repay_max_amount_absorbs_accrued_interest`, `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly` (`gates/src/covered.rs`).
- **Title mode: only the desk can call the escrow, `probe` changes nothing, `pull` runs once, and inputs are validated.** `only_desk_can_call`, `probe_reverts_with_probe_ok_and_changes_nothing`, `pull_only_happens_once`, `unauthorized_contract_can_be_spender`, `negative_pay_is_rejected`, `constructor_rejects_negative_shares`, `constructor_rejects_zero_shares` (`contracts/title-escrow`).
- **Title mode: fault attribution has one verdict per cause, and everything else stays inconclusive.** `delivered`, `borrower_deauthorized_is_borrower_side`, `underwriter_frozen_is_underwriter_side`, `shares_moved_is_underwriter_side`, `allowance_revoked_is_underwriter_side`, `retry_after_delivery_is_inconclusive`, `host_error_is_inconclusive`, `non_allowlisted_code_is_inconclusive`, `probe_fallthrough_is_inconclusive`, `unregistered_escrow_is_rejected`, `non_sac_asset_is_rejected`, `issuer_cannot_be_underwriter`, `open_escrow_needs_admin_and_records_escrow`, `only_admin_can_deliver` (`contracts/title-desk`); the escrow-side probes `allowance_expired_is_underwriter_side` and `clawback_at_underwriter_is_underwriter_side` (`contracts/title-escrow`).

### Known limits

- **Pro-rata clawback sharing.** All orphaned-NOTE holders redeem from one market-wide pool at `amount * pooled_gated / pooled_notes`, rounded down. A clawback on one loan reduces the rate for every orphaned-NOTE holder, not only holders from that loan. Borrowers and buyers are isolated per loan (`clawback_on_one_loan_is_isolated`), but orphaned NOTE holders are not.
- **Issuer actions each loan needs.** The issuer must set auth required, revocable and clawback on GATED; authorize the cover once on GATED; authorize each new loan escrow on GATED so it can receive the borrower's GATED (the test fixture does this in `CoverFixture::open_loan`); and authorize a liquidation filler on GATED before that filler can register as a redeemer and redeem orphaned NOTE. `open_loan` fails with `NotAuthorized` if the cover is not authorized (`open_loan_rejects_unauthorized_cover`), and `pool_orphans` fails the same way if the cover loses authorization (`pool_orphans_rejects_unauthorized_cover`).
- **Testnet backstop funding.** The gate (a) backstop was funded through Blend's testnet faucet in a way Blend does not intend: the endpoint is meant for the Blend UI, and the run claimed from 25 throwaway accounts (`tidelock-f1` to `tidelock-f25`) plus one manual claim, then pooled the assets into one account and deposited them as backstop LP shares. The assets are testnet tokens with no value, but this is not how the faucet is meant to be used. `docs/testnet/gate-a.md` states this in full. The backstop LP has no withdrawal queued; withdrawing requires Blend's 17-day queue (`Q4W_LOCK_TIME`). If the threshold falls below 100%, anyone can call `update_status` and move the pool to on-ice status.
- **Title-mode requirements no code enforces yet.** `balance(U) >= N` is not proof of deliverable shares: an open SDEX sell offer locks the underwriter's shares without lowering the Stellar Asset Contract balance, and `docs/testnet/gate-f.md` case 1 shows that pull and probe both fail with the same SAC error #10 while the balance still reads N. The loan flow must check for SDEX liabilities before using title mode. `title-desk.open_escrow` rejects the issuer as underwriter on this branch (`issuer_cannot_be_underwriter`), but `title-escrow` itself has no such check, and `docs/testnet/gate-f.md` still lists "U must not be the issuer" as a requirement for the loan flow. The desk's admin is trusted to open escrows and to call `deliver`; `title-escrow.pay` exists but no loan flow uses it yet. A production desk also needs the simulation headroom described in `docs/testnet/gate-f.md` (4,096 write bytes and 1,000,000 stroops of resource fee on failed deliveries).
- **Testnet coverage so far.** The recorded testnet runs cover gate (a) (the pool with TGATE and USDC, with raw GATED listed) and gate (f) (title mode). The cover, covered escrow, NOTE and pool governor are proven by the local gate tests against Blend's pinned wasm, not yet by testnet transactions. The recorded gate (a) run does not deploy the cover or the governor; it lists TGATE directly on the pool.

## How to run

Requirements: WSL Ubuntu or Linux, a Rust toolchain, and `stellar-cli` 30.0.1 on `PATH`. On Windows, run everything inside WSL: the MSVC linker is not installed on the build machine.

### Tests

From the repo root, in WSL or Linux:

```bash
make test
```

The ops lane's Makefile defines `make test` to run `cargo test --workspace`: the gate suite in `gates/` against Blend v2's pinned wasm, plus the unit tests in the contract crates (`note`, `pool-governor`, `title-escrow`, `title-desk`).

The `Makefile` is added by the ops lane and is not on this branch yet. Until it lands, run the same tests directly:

```bash
CARGO_TARGET_DIR=$HOME/tidelock-target cargo test -p gates   # about 90 seconds
CARGO_TARGET_DIR=$HOME/tidelock-target cargo test --workspace
```

Use a `CARGO_TARGET_DIR` under your home directory, never a Windows path, and run one `cargo test` at a time against a shared target directory.

### Demo on testnet

**Pending.** The ops lane is building `make demo` (backed by `scripts/demo.sh`): one command, about 3 minutes, that runs the covered-loan story on the existing testnet pool and prints one plain line and the tx hash per step (setup and governor handover, a covered loan and repayment, a liquidated loan with an orphaned-NOTE redemption, and the title-mode happy path). It is not on this branch yet, and the testnet NOTE reserve has not been applied in the recorded evidence.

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

Both scripts are idempotent by stage, save state in `scripts/testnet/gate_*.env`, and log hashes to `scripts/testnet/gate_*.txs`.

## What is mocked

- **The issuer.** GATED, TGATE and TPROBE are Stellar test assets whose issuer flags (auth required, revocable, clawback) we set and whose issuer keys we hold (`GDQQYR2...` for TGATE, `GC4GH7O...` for TPROBE). Authorization, minting and clawback are controlled by us, not by a real fund administrator.
- **The price oracle.** Tests use Blend's mock oracle (`blend-wasm/oracle_mock.wasm`, hash `66c0b87b...`). Tests set the price to 1.00 at open and move it to 0.90 or 0.85 by hand. On testnet our oracle contract `CDXAJLAR...` runs the same mock wasm and prices both assets at 1.00, refreshed on every run because Blend rejects prices older than 24 hours.
- **Liquidity providers and bidders.** The USDC lender, backstop depositor and liquidation fillers are test accounts we create and fund with minted test tokens: `whale` in the local fixture (100,000 USDC supplied to the pool, 50,000 LP shares deposited to the backstop) and `tidelock-whale` on testnet. Buyers, borrowers, liquidators and outsiders in the tests are generated or throwaway keypairs we control.
- **Auth in local tests.** Local tests use the Soroban test environment; most calls run under `mock_all_auths()`. The `settle` and `repay` tests run with real auth and mock only the caller's own signature; the escrow authorizes the pool's token pulls itself with `authorize_as_current_contract`. Blend itself is not mocked: the tests load Blend v2's unmodified wasm pinned in `blend-wasm/` (hashes in `blend-wasm/SHA256SUMS`).
- **Testnet assets and accounts.** All assets are testnet tokens with no value. Blend's test issuer provides USDC and BLND; the backstop was funded through Blend's faucet as described under known limits. Gate (f) uses throwaway classic accounts (`tidelock-u1`, `tidelock-u2`, `tidelock-u3`, `tidelock-u5`, `tidelock-bok`, `tidelock-blim`, `tidelock-bnone`) and adds a flat 4,096 write bytes and 1,000,000 stroops of resource fee to every `deliver` transaction because simulation under-counts write bytes for failed deliveries (`docs/testnet/gate-f.md`, finding 1).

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
