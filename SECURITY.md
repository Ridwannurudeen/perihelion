# Security

The contracts hold test assets only. No outside audit and no human audit has been done. Do not treat these contracts as production-ready.

**Who can lose what.** If the issuer takes the shares back and the loan is not repaid, the buyer loses the cash that closes it. A bidder who won shares in a liquidation can lose them to a take-back too. Blend's backstop (the pool's safety fund), then the USDC lenders, can lose to a late liquidation or to a stranger who defaults on purpose. A borrower who does not repay loses its shares; one who repays after a take-back gets only the shares the issuer left.

**What our local tests show, against Blend's own contract files.** An unrelated account closes a frozen loan from the buyer's cash once it is due or in a live auction. Taking back one loan's shares leaves other borrowers and buyers alone. A liquidator without the issuer's approval never gets the shares. The pool admin's owner cannot push a live loan into liquidation through settings.

**What stays open.** Nothing of ours stops a planned default in the shared pool. The price is a mock, without a production guard. No real issuer, buyer or lender has joined.

**The main tests** are in `gates/src/attacks.rs`, `gates/src/covered.rs`, `gates/src/audit.rs`, `gates/src/governor_attacks.rs` and `gates/src/pool_default.rs`.

Sections:

- [Who can do what](#who-can-do-what), and [raw shares with the same cash](#raw-shares-with-the-same-cash)
- [Known limits](#known-limits), most of all the [operational ones](#operational-and-issuer-limits)
- [Every rule with its tests](#invariants-and-the-tests-that-pin-them)
- [Findings and fixes](#findings), [review history](#review-history), [report a vulnerability](#report-a-vulnerability)
- [What a keeper must do](#keeper-responsibilities)
- [Rules in detail](#rules-in-detail): pool status, governor, title mode, NOTE amounts, the older pool
- [Every attack test](#attack-tests-mapped-to-threats)

## Who can do what

In this document, GATED means the issuer's shares and NOTE means our receipt for them. The escrow is the contract that holds one loan's shares and the buyer's cash. The cover is the contract that issues NOTE for all loans. A clawback is a take-back. `c_factor` and `l_factor` are Blend's settings for how much an asset counts as collateral and as debt; with `l_factor` 0 nobody can borrow it.

Orphaned NOTE is NOTE that a bidder won in a liquidation; it is redeemed for GATED from one shared pool in the cover. On ice and frozen are the states in which Blend pauses new borrowing. Debt that moves to Blend's backstop is counted in `dTokens`, Blend's debt units. It becomes a loss for backstop depositors when Blend's bad-debt auction runs.

| Who | Can | Must never be able to |
|---|---|---|
| **Issuer** of the shares | Approve or freeze any holder. Take shares back from an escrow or the cover. | Move a loan's USDC or change its terms. Stop a loan from closing by freezing the escrow or the cover (`experiment_a_frozen_escrow_settlement_and_recovery`, `settle_succeeds_with_escrow_deauthorized`, `settle_succeeds_with_cover_deauthorized`, `repay_succeeds_with_cover_deauthorized`). |
| **Borrower** | Sign `open` with the buyer, borrow up to the buyer's cash, repay, and call `settle` at any time. | Borrow more than the buyer locked (`ReserveBelowLoan`). Open after the due date (`open_refuses_at_and_after_maturity_and_buyer_cancels`). Open alone, without the buyer's signature (`open_requires_exact_buyer_signature`). Repay less than the debt (`repay_below_debt_fails_cleanly`). Receive the buyer's cash directly. (Calling `settle` spends it on the Blend debt and leaves the shares to the buyer.) |
| **Buyer** | Lock cash for one loan, cancel before it opens, and claim what is left after it closes. | Take the cash back while the loan is open, or claim before it closes (`WrongState`). Use one deposit for two loans (`second_loan_needs_its_own_reserve`). Block repayment by refusing the returned cash (`buyer_cannot_block_repay_by_refusing_reserve`), or block settlement by losing approval for the shares (`revoked_buyer_cannot_block_settlement`). |
| **Liquidator** without approval for the shares | Win a Blend auction and hold the receipt position with its debt. Borrow against the seized NOTE until it is redeemed. Redeem it for shares after the issuer approves the account. | Withdraw NOTE or receive shares before that approval (`outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`). Redeem more than its share of the pool (`rounding_never_overpays`) or take another loan's backing (`open_loan_orphans_join_pool_before_settlement`), except in the [frozen-escrow case](#operational-and-issuer-limits), which the issuer must handle by procedure. |
| **Anyone** (the keeper has no special rights) | Close a loan that is due, in a live auction or free of debt. Call `sync_orphans`. Finish a redemption that is ready, which always pays the holder. | Force a healthy loan to close (`stranger_cannot_force_healthy_exit`). Redeem for another holder (`redeem_stranger_cannot_burn_holders_note`). Lock a loan by sending it NOTE (`foreign_note_cannot_lock_settlement`). |
| **Pool admin**, the owner of `pool-governor` | Queue bounded changes to the USDC and NOTE reserves, change pool settings only in ways that do not make a live loan less healthy, stop new loans, set emissions, and set the pool active. | Make NOTE borrowable (`governor_rejects_borrowable_note_reserve`). List any other asset (`UnsafeReserve`). Push a live loan into liquidation through settings (`note_collateral_cut_cannot_force_liquidation`, `cash_l_factor_cut_cannot_force_liquidation`, `cash_rate_hike_cannot_bury_loan`). Hand the admin role away (`governor_cannot_transfer_admin`). |
| **Blend backstop depositors** | Queue withdrawals. Once half the backstop is queued, or it falls below its threshold, anyone can move the pool on ice. That blocks ordinary exits from a live auction from ledger 201 to 499. | Move escrow or buyer assets. They carry the bad debt that is left after a late auction fill (`full_liquidation_fill_still_settles`, `decayed_bid_partial_fill_settles_through_bad_debt`), and any [planned default in the shared pool](#operational-and-issuer-limits). When the backstop is empty, the USDC lenders lose next. |

### Raw shares with the same cash

A loan with raw shares in Blend and the same locked cash can also clear its debt during a freeze, if it repays without withdrawing in the same call (`frozen_direct_loan_clears_its_debt_when_it_repays_without_withdrawing`; the test sends that call to Blend itself, because `loan-escrow` has no function for it). So the freeze alone does not set covered loans apart. These points do (all in `gates/src/audit.rs`):

- **Who holds the frozen shares.** With raw shares, the pool does. In a covered loan, the loan's own escrow does.
- **Approval.** The issuer must approve the pool to hold raw shares. A covered loan opens without that (`raw_shares_need_the_issuer_to_approve_the_pool_and_a_covered_loan_does_not`).
- **What a freeze reaches.** Freezing one borrower's address leaves the others alone in both designs. With raw shares it does not hold that borrower's shares either: once the debt is repaid, the pool can pay them straight to another approved account. A comparison contract that sent them to the buyer would therefore close and deliver while only its own address is frozen. Freezing the pool stops this, and every other withdrawal of raw shares (`frozen_direct_loan_clears_its_debt_when_it_repays_without_withdrawing`). Freezing a covered loan's escrow holds exactly that loan's shares.
- **What a take-back reaches.** A take-back from the pool is not tied to a borrower. In the test it took one borrower's worth of shares, and whoever withdrew last got nothing, even after repaying in full. The issuer can try to protect the others by freezing its target first, but a target with a second approved account can still withdraw to that one (`take_back_from_a_raw_share_pool_falls_on_whoever_withdraws_last`).

The same loan with and without cover (freeze, auction timing, approvals) is measured in [docs/ECONOMICS.md](docs/ECONOMICS.md#measured-local-experiments).

## Known limits

### What a covered loan does not promise

- **No guaranteed price, return or delivery.** The buyer's cash closes the loan. Shares can stay undelivered until the issuer authorizes the recipient and the backing allows it.
- **The loan does not close at the moment of the freeze.** Anyone but the borrower has to wait until the loan is due, in a live auction or free of debt.
- **The buyer bears a take-back.** The buyer loses the cash used, and a fee does not cover it.
- **Liquidation does not remove debt.** The debt moves to the bidder, or what is left moves to Blend's backstop.
- **A take-back loss is shared only after a sync.** A loss in one escrow enters the shared redemption rate once that loan's orphans are synced. A frozen escrow cannot be synced until it is thawed, so follow the [procedure for frozen escrows](#operational-and-issuer-limits) before taking shares back from one.
- **No production price guard.** The price is a mock we set; a production market needs a real feed and a guard.
- **No real participants.** No regulated issuer has approved or integrated this, and all test accounts are ours. [Issuer assessments](docs/pilot.md) are our own reading of public facts.

### Operational and issuer limits

**1. A stranger can default on purpose in the shared pool.** USDC is both collateral and debt there, so anyone who holds this pool's USDC can borrow against their own deposit and wait until interest makes the position liquidatable. If nobody else bids for 400 ledgers, they take the deposit back from a second account without the debt. Blend's backstop loses first, then the USDC lenders. The tests named in limits 1 and 2 are in `gates/src/pool_default.rs` unless another file is named.

- *What we measured.* In a local test with 100,000 USDC lent and 50,000 LP tokens in the backstop, a stranger with 2,000 USDC emptied the backstop and took 18% of the lenders' money. No new covered loan could open after that. Blend refused a new deposit into the emptied backstop, so expect to need a new pool. Covered loans that were already open still settled and repaid, the buyer paid only its own loan's debt, and NOTE stayed backed (`planned_default_empties_backstop_and_open_covered_loans_still_close`). The live testnet market was set up with the same USDC settings (`scripts/testnet/gate_a.sh`), and every account in it is ours.
- *What stops it.* Someone else must bid in time with enough USDC. In the test a bid at auction ledger 200 stopped it, and one at 300 was too late (`watcher_bid_at_ledger_200_stops_a_planned_default_and_at_300_is_too_late`). **Our keeper does not do this.** It only looks at covered loans. The governor cannot lower USDC's collateral factor (`cash_rate_hike_cannot_bury_loan` in `gates/src/governor_attacks.rs`) or stop the pool, and a supply cap or switching off borrowing takes effect only after Blend's seven-day delay.
- *Repay the backstop's debt at once.* A covered loan that is liquidated late can leave a small debt on the backstop. A stranger without any USDC can turn that debt into enough USDC to start such a default (`debt_left_by_late_liquidation_lets_a_stranger_without_usdc_start_a_default`). Anyone can prevent this by repaying the debt through Blend's bad-debt auction one ledger after starting it. In the test that cost only the debt itself (`repaying_backstop_debt_at_once_leaves_a_stranger_nothing`).

**2. Listing USDC as debt only helps, but does not end this.** A new pool can list USDC with collateral factor 0 before the governor takes over; the live pool cannot change to that. The governor's owner could later raise the factor, and then never lower it (`governor_keeps_zero_cash_factor_until_its_owner_raises_it_for_good`).

- *What it stops.* Nobody can borrow against USDC any more (`zero_cash_factor_stops_the_default_against_cash_but_not_the_free_backstop_lp`). Covered loans still open, repay, and close after a missed due date, a freeze or a take-back (`covered_loans_close_repaid_unpaid_frozen_or_taken_back_with_zero_cash_factor`).
- *What it costs.* A bidder can no longer post USDC for the debt it takes. It must repay in the same call what the won NOTE cannot carry: in our example about 81 of 850 USDC for the whole auction at ledger 200 (`bidder_must_repay_in_its_bid_with_zero_cash_factor`).
- *What stays.* **Anyone who wins NOTE in a liquidation can still default on purpose, with either setting.** In the test 1,000 NOTE at a price of 0.90 left about 769 USDC on the backstop per round. Each round took under ten hours, and a second account got the same NOTE back for the next one (`seized_note_backs_a_planned_default_whatever_the_cash_factor`).
- *It can start without any cash.* If nobody bids earlier, a bidder with none can take the whole auction from ledger 219 at that price, and then default (`bidder_without_cash_can_take_the_whole_auction_from_ledger_219_and_default`). With one loan of 20,000 shares, two such rounds emptied the backstop and cost the lenders over 30% (`stranger_without_cash_empties_backstop_through_seized_note_with_zero_cash_factor`).
- *Late liquidations stay costly.* A late partial liquidation leaves the same debt on the backstop (`late_partial_liquidation_leaves_the_same_backstop_debt_with_zero_cash_factor`), and its tokens still go for nothing after 400 ledgers.

**3. More limits for lenders and the backstop.**

- **A late free fill can put the whole loan on the backstop.** After an auction is left unsettled for hundreds of ledgers, a free partial fill as small as about `(1 - debt / reserve)` rounded up can make `settle` take the [bad-debt path](docs/ECONOMICS.md#what-the-reserve-covers). The buyer gets its whole reserve back and the backstop takes the whole debt. This late-fill behaviour is accepted.
- **After a take-back, empty NOTE still counts as Blend collateral.** Blend prices NOTE at the share price even with nothing behind it, so a holder can borrow against it until borrowing is switched off. The loss falls on the backstop and then lenders. After any clawback that leaves `pooled_gated < pooled_notes`, the operator should queue the USDC reserve with `enabled = false`. Blend applies this only after its timelock.
- **NOTE interest auction block.** A registered redeemer can donate NOTE to the pool and call `gulp`; the resulting NOTE interest auction blocks USDC interest auctions until a registered holder fills it. Keep one issuer-approved registered address ready to do so. Loans, `repay` and `settle` are unaffected.

**4. Limits that delay a closing or tie up the buyer's cash.**

- **Backstop queue pauses exits.** Whoever can queue half the backstop can pause `settle` and `repay` for a live auction from ledger 201 to 499 (`AuctionDecaying`). A planned default that empties the backstop has the same effect. The operator must hold more than half the backstop and never queue it; the keeper must settle every live auction within 200 ledgers.
- **An early partial fill turns off the bad-debt path.** It leaves the auction lot smaller than all remaining NOTE, so `settle` asks for a large top-up until the auction is stale at 500. The keeper deletes the stale auction; the operator or anyone else must then start a new 100% auction on Blend, and the loan settles after it decays. This is a delay, not a loss.
- **Oracle decimals.** With 7 decimals, Blend values a 1-stroop NOTE remainder at zero. After repeated free 99% fills and `del_auction` it then refuses a new auction, and `settle` by anyone but the borrower fails `NotSettleable` until maturity. The buyer's reserve can be locked, and the buyer may have to pay the debt then (`coarse_oracle_dust_lock_still_present_on_escrow_directly`). So `cover.open_loan` refuses fewer than 14 decimals (`CoverError::OracleDecimalsTooLow`, 15). With 14, Blend accepts a new 100% auction and a stranger settles at its zero bid with no top-up (`fourteen_decimal_oracle_lets_dust_auction_restart_and_settle`; both tests are in `gates/src/covered.rs`).
- **A redeemer registration is permanent in practice.** `note` has `unregister`, which only its minter may call, but `cover`, the minter, never calls it (`contracts/note/src/lib.rs`, `register_redeemer` in `contracts/cover/src/lib.rs`). A registered holder that the issuer later freezes still cannot redeem its shares, and the registration stays.
- **A queued first listing of a third asset survives the handover.** `accept_admin` in `contracts/pool-governor/src/lib.rs` cancels queued updates only for NOTE and cash, as its comment says, so a first listing of another asset that the old admin queued earlier is not cancelled. `cover.open_loan` checks NOTE's `l_factor` and the pool's oracle, but does not check the pool's reserve list again.
- **The keeper may skip or miss loans if archived state is involved.** It refuses a call whose simulation asks for state to be restored (`keeper/src/executor.ts`), and its loan list stops at the first entry it cannot read (`keeper/src/discovery.ts`). We have not tested it against entries past their lifetime.
- **A paid buyer must stay approved for the shares until it has its cash.** This is a fault of the experimental `reserve-quote`; the core `claim` pays the cash even when the shares cannot move. The quote's `release` sends cash and shares in one call, so if the provider is not approved, the cash stays too. That can hold back the whole reserve after a normal repayment, because any approved holder can send an approved quote a tiny amount of shares. Only the issuer can then free the cash: by approving the provider again, by taking those shares back or, if they are still in the loan's escrow, by removing the quote's own approval.
- **Settle caller balance.** The settle caller must hold all of `max_topup`, not only the shortfall, because `settle` pulls it once before refunding the unused part.

**5. Limits around a take-back.**

- **Frozen escrow orphans before a clawback (issuer procedure).** While an escrow is frozen its orphans stay out of the shared pool, so an approved holder of another loan's NOTE can redeem the pooled GATED first. If the frozen escrow is then clawed back, other holders can get nothing. So, before taking shares back from a frozen escrow with unsynced orphans:
  1. Deauthorize the cover on GATED.
  2. Claw back the escrow in full.
  3. Call `sync_orphans`. It works with a zero balance while the cover is deauthorized.
  4. Reauthorize the cover.

  Until step 4, `open_loan`, all redemptions, and other loans' syncs that would transfer positive GATED are blocked. `frozen_escrow_clawback_procedure_needs_a_full_clawback` (`gates/src/covered.rs`) runs these steps. After a partial clawback the sync stays blocked (`SyncBlocked`) until both the cover and the escrow are reauthorized.
- **Impaired NOTE shares future loans.** The redemption pool is market-wide and has no time limit, so an unredeemed NOTE impaired by a clawback also shares the backing of loans opened later. Check `pooled_gated / pooled_notes` before opening a loan or bidding, and deploy a new market (cover, NOTE and pool) when a pool is materially impaired.
- **Shares put back after a take-back.** While the loan is open, the issuer should put them back into its escrow. Once the borrower has repaid, it should send them to the borrower's own account. Sent to the escrow then, they go to the buyer on top of its returned cash, because the escrow has no record that they are owed to the borrower (`repay` and `claim` in `contracts/covered-escrow/src/lib.rs`).

**6. BLND emissions cannot be claimed.** The escrow never calls Blend's `claim` and cannot be upgraded, so BLND earned by an escrow's Blend position would be unclaimable. Keep emissions off for USDC borrowers and NOTE suppliers.

### Issuer powers

The issuer controls GATED: auth required, revocable and clawback. It must authorize three things: the cover once, so it can hold the shared redemption pool; each loan escrow, so the borrower's GATED can enter; and a liquidation filler, before the cover can register it as a redeemer. `open_loan` fails with `NotAuthorized` if the cover is not authorized (`open_loan_rejects_unauthorized_cover`).

Its other powers do not stop a loan from closing:

- **Clawback** from an escrow or from the cover's pool. A clawed-back buyer receives no GATED and still receives any cash left after the debt. Other borrowers and buyers are not touched; orphaned-NOTE holders share the loss (rule 12, F19).
- **Freezing the buyer.** Its GATED stays in the escrow until the issuer authorizes it again (rule 13).
- **Freezing the cover or an escrow.** Undelivered GATED stays reserved until a transfer succeeds (rule 8). With only the cover frozen, the escrow still returns excess GATED to an authorized borrower on repayment. Events: `borrower_gated_held` and `gated_withdrawn` (`contracts/covered-escrow/src/lib.rs:396-409`, `531-540`, `599-637`, `844-874`).

**In the app at `/app` a demo contract plays the issuer.** `open-desk` owns that market's issuer controller. It carries out a freeze, a lifted freeze or a take-back when the borrower or the buyer of the loan asks, and only for that loan's shares (`stranger_cannot_freeze`, `sandbox-gates/src/open.rs`). That is a rule of the demo, not of the product. The accounts that set the market up can still sign, so nothing on chain stops them from issuing more test assets.

**The optional `issuer-controller`** can take the GATED SAC admin role once. It is the shares' admin on the live covered market; the older pool used direct issuer authorization. Its owner approves the cover and performs owner-only admin calls; anyone can authorize an escrow that the cover registered (`cover.is_escrow`). `gates/src/controller.rs` covers it with the real cover locally, and `docs/testnet/gate-ctl.md` records its testnet pass on a fresh `TCTL` asset with a stand-in cover.

- `authorize_escrow` works once per escrow and does nothing while the escrow is authorized. Once the owner has frozen or authorized an escrow, only the owner can authorize it again: while it is unauthorized, a stranger's call fails `ControllerError::IssuerDecides` (3).
- While a cover is revoked, `authorize_escrow` fails `ControllerError::CoverNotApproved` (1) for all its escrows. If the owner approves the cover again, anyone can authorize an escrow that has not been authorized or frozen through the controller before.
- Freezes made before the controller took over are not remembered. Repeat each one through `set_authorized(escrow, false)` before approving the cover, and revoke the cover before handing the admin role away.

### Orphaned NOTE collateral, pooled custody and residual exposure

A liquidation filler that holds seized NOTE can use it as Blend collateral to borrow other assets until the NOTE is redeemed. Its `c_factor` starts at 0.90 and the governor may only raise it (`contracts/pool-governor/src/lib.rs:86-98`). `l_factor` zero stops only the NOTE itself being borrowed out of the pool.

The cover holds the shared redemption pool's GATED in one balance for the whole market, not per loan. A clawback from it lowers the rate at once. A loss in an unsynced escrow enters the rate only after that loan's orphans are synced. The redemption delay gives time for that, but completion uses only what is already synced, so an independent caller can complete a ready redemption before other losses enter the pool (`open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`).

### The older pool's backstop was funded through Blend's faucet in a way Blend does not intend

Blend's testnet faucet is meant for the Blend UI at `testnet.blend.capital` and allows one claim per account. The gate (a) run called it from the command line from 25 throwaway accounts (`tidelock-f1` to `tidelock-f25`) plus one manual claim on the whale account, 26 claims in total, then deposited the pooled assets as backstop LP shares (`docs/testnet/gate-a.md`). The assets are testnet tokens with no value. That LP has no withdrawal queued; withdrawing needs Blend's 17-day queue (`Q4W_LOCK_TIME`). The live covered market does not use the faucet: we issue its test BLND and USDC ourselves.

### NOTE event compatibility

NOTE implements the SEP-41 token operations but does not publish the standard Stellar token event stream (approval, transfer, delegated transfer, burn and mint events). Downstream indexers must not assume full SEP-41 event compliance.

## Invariants and the tests that pin them

Unless another file is named, tests are in `gates/src/attacks.rs`, `gates/src/covered.rs` or `gates/src/pool_status.rs`, and direct-collateral tests are in `gates/src/gate_cd.rs`.

1. **In the covered flow, GATED stays in the loan's escrow or the cover's redemption pool. It never reaches an unapproved holder or the Blend pool.** Absent an issuer clawback, `gated.balance(escrow) >= cover.outstanding(escrow)`: `mint_for` never mints beyond the GATED an escrow holds, outstanding falls before GATED leaves, and `claim` pays only GATED above outstanding and the borrower's reservation. After a clawback the cover refuses more minting, and settlement pools what GATED remains.
   Tests: `outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note`, `note_is_accepted_as_blend_reserve` (`gates/src/gate_e.rs`), `open_loan_orphans_join_pool_before_settlement`, `sync_orphans_after_partial_fill`.
2. **NOTE moves only between the pool and registered holders; only the minter can mint or register.** `check_transfer` rejects every other direction with `NoteError::NotAllowed` (`contracts/note/src/lib.rs:171-176`). `mint`, `register` and `unregister` require the minter (`298-323`); the constructor does not (`275-296`).
   Tests: `outsider_fill_cannot_take_note_or_gated`, `note_is_accepted_as_blend_reserve`, `note_deploys_without_minter_auth`.
3. **NOTE is never issued without backing.** A later take-back can still leave it empty (rule 12). `mint_for` requires a registered escrow and caps its outstanding NOTE at the GATED it holds. `cancel_redeem` re-mints exactly what the request burned. `burn_from` requires the minter and the spender, so a holder's approved spender cannot burn NOTE alone. NOTE and the cover reject negative and zero amounts ([details](#note-amount-validation-and-the-older-note-on-testnet)).
   Tests: `note_without_gated_cannot_be_minted`, `clawback_on_one_loan_is_isolated`, `note_burn_from_needs_minter_and_cannot_strand_backing`; in `contracts/note`: `negative_amounts_are_rejected`, `burn_from_requires_minter_and_spender`, `zero_amounts_are_rejected_everywhere`, `amounts_sweep_rejects_negative_and_zero`, `negative_rejected_before_allowance_and_registration_checks`, `approve_zero_revokes_allowance`.
4. **NOTE cannot be borrowed.** Both `open_loan` and `open` refuse a pool where it could be (`contracts/cover/src/lib.rs:347-349`, `contracts/covered-escrow/src/lib.rs:466-468`).
   Tests: `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails`, `open_rejects_borrowable_note_reserve`, `open_loan_rejects_borrowable_note_reserve`; the control `note_borrow_succeeds_when_lfactor_nonzero_control` shows the same borrow succeeds when `l_factor` is nonzero.
5. **The pool admin is the governor. It cannot hand the role away, make NOTE borrowable, list another asset, or push a live loan into liquidation through settings** ([full policy](#governor-owner-powers)). The cover refuses a pool with another admin or a coarse price feed.
   - Tests of the role: `governor_rejects_borrowable_note_reserve`, `governor_cannot_transfer_admin`, `open_loan_requires_governor_admin`, `open_loan_refuses_coarse_oracle`, `pre_handover_queued_note_update_is_neutralised`, `note_reserve_change_cannot_block_live_loans`.
   - Settings, in `gates/src/governor_attacks.rs`: `note_collateral_cut_cannot_force_liquidation`, `listed_note_only_changes_cap_enabled_and_higher_c_factor`, `cash_l_factor_cut_cannot_force_liquidation`, `cash_rate_hike_cannot_bury_loan`, `cash_rate_parameters_cannot_move_because_a_change_resets_ir_mod`, `allowed_note_changes_keep_loans_live`, `allowed_cash_changes_keep_loans_live`, `update_pool_cannot_raise_min_collateral_or_cut_positions`, `update_pool_backstop_take_rate_only_stays_equal_or_falls`, `allowed_pool_and_emission_changes_keep_loans_live`, `control_timelock_jump_keeps_loans_healthy`, `pool_status_follows_the_backstop_not_the_governor`.
   - Handover, in the same file: `pre_handover_applied_note_update_blocks_handover`, `accept_admin_cancels_every_pending_update`, `accept_admin_refuses_pool_with_third_listed_asset`, `accept_admin_queue_and_list_on_setup_pool_with_no_reserves`, `unlisted_note_first_listing_keeps_l_factor_zero`, `accept_admin_refuses_governor_for_other_note`, `accept_admin_refuses_governor_for_other_cash`.
   - Strangers, in the same file: `stranger_cannot_accept_admin`, `stranger_cannot_queue_set_reserve`, `stranger_cannot_cancel_set_reserve`, `stranger_cannot_update_pool`, `stranger_cannot_set_status`, `stranger_cannot_set_emissions_config`.
   - Unit tests in `contracts/pool-governor`: `rejects_borrowable_note_reserve`, `accept_admin_cancels_unlisted_note_and_cash_queues`, `accept_admin_refuses_another_pool`, `only_active_status_and_owner_auth`.
6. **A reserve backs one loan only, and both sides sign its exact terms.** Each loan has its own escrow, which opens once. `open` refuses at or after maturity with `LoanMatured` (21). The buyer can cancel a funded escrow, which can then never open (`contracts/covered-escrow/src/lib.rs:511-516`). Events: `loan_funded`, `loan_opened`, `loan_cancelled`, and `loan_settled` only from `repay` or `settle`.
   Tests: `second_loan_needs_its_own_reserve`, `buyer_can_cancel_funded_escrow`, `open_requires_exact_buyer_signature`, `one_stroop_draw_cannot_lock_reserve_without_buyer`, `open_one_second_before_maturity_succeeds`, `open_refuses_at_and_after_maturity_and_buyer_cancels`, `loan_lifecycle_emits_events`, `cancel_emits_loan_cancelled_not_loan_settled`; direct-collateral `reserve_covers_one_loan_only`.
7. **A covered loan exits in one call, `repay` or `settle`:** with a live auction, after a full or a decayed partial liquidation, or with zero debt left. In a paused pool rule 18 applies. Only NOTE withdrawn during the call is burned.
   Tests: `open_then_settle_with_live_auction_buyer_claims_gated`, `repay_clears_live_auction_and_returns_gated`, `open_then_borrower_repays_gets_gated_back_buyer_gets_reserve`, `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles`, `decayed_bid_partial_fill_settles_through_bad_debt`, `foreign_note_cannot_lock_settlement`; direct-collateral `covered_exit_no_auction_is_one_call`, `covered_exit_with_open_auction_is_one_call`.
8. **A blocked GATED transfer does not block `repay` or `settle`.** The orphans stay outstanding and their backing stays reserved until `sync_orphans` succeeds; until then it returns `SyncBlocked` (9). GATED owed to the borrower is reserved for `withdraw_gated`. After a partial clawback the borrower is paid first, up to what survives, and the rest stays owed.
   Tests: `settle_succeeds_with_escrow_deauthorized`, `settle_succeeds_with_cover_deauthorized`, `repay_succeeds_with_cover_deauthorized`, `repay_succeeds_with_escrow_deauthorized`, `partial_clawback_does_not_strand_deferred_borrower_gated`, `partial_clawback_withdraw_before_orphan_sync`, `partial_clawback_sync_before_withdraw`.
9. **A stranger cannot force a healthy loan to exit.** Anyone but the borrower fails `NotSettleable` unless an auction is live, the loan is due, or the escrow has no Blend debt. After a debt-free settlement, GATED above orphaned NOTE backing belongs to the borrower (`BorrowerGated`, `withdraw_gated`), not to the buyer.
   - Who can settle: `stranger_cannot_force_healthy_exit`, `full_outside_fill_before_maturity_stranger_settles_and_buyer_claims_reserve`, `stranger_settles_zero_debt_with_collateral_left_before_maturity`; direct-collateral `stranger_cannot_force_a_healthy_loan_to_exit`.
   - The borrower's leftover: `full_fill_at_elapsed_199_leftover_gated_belongs_to_borrower`, `dust_left_by_repeated_fills_belongs_to_borrower`, `deauthorized_escrow_still_reserves_leftover_gated_for_borrower`, `debt_free_leftover_gated_belongs_to_borrower_after_maturity`.
10. **Orphaned NOTE enters one market-wide redemption pool on a successful sync, even from an `Open` loan.** Anyone can sync, and a second sync changes nothing. The cover computes the orphan count from Blend's position itself (`contracts/cover/src/lib.rs:236-253`, `475-500`).
    Tests: `open_loan_orphans_join_pool_before_settlement` (both redemption orders), `sync_orphans_is_idempotent`, `pool_orphans_and_sync_orphans_auth`, `orphaned_note_redeems_from_shared_pool`.
11. **Redemption has two steps, a day apart.** `request_redeem` needs the holder's signature and burns the NOTE; after 17,280 ledgers anyone can call `complete_redeem`, which always pays the holder the pool rate at completion, rounded down. It reverts below `min_payout` or at zero. The holder can cancel and get the NOTE back ([mechanics](docs/ECONOMICS.md#5-shared-redemption-pool-and-two-step-redemption)).
    Tests: `redeem_delay_and_min_payout`, `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder`, `redeem_stranger_cannot_burn_holders_note`, `rounding_never_overpays`, `redeem_request_and_completion_emit_events`, `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata`.
12. **A clawback on one loan does not touch other borrowers or buyers.** Orphaned-NOTE holders share losses pro rata from the one pool, including a clawback from the cover itself.
    Tests: `clawback_on_one_loan_is_isolated`, `stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched`, `clawback_loss_is_shared_pro_rata`, `cover_clawback_loss_is_shared_pro_rata`.
13. **A buyer cannot block an exit.** If it refuses the returned cash or is not approved for the shares, the loan still closes. The escrow keeps what it could not deliver, emits `cash_held` or `gated_held`, and `claim` retries (`contracts/covered-escrow/src/lib.rs:143-157`, `609-615`, `859-873`).
    Tests: `buyer_cannot_block_repay_by_refusing_reserve`, `revoked_buyer_cannot_block_settlement`; direct-collateral `revoked_buyer_repay_succeeds_and_new_auction_fails`.
14. **Exit accounting is exact.** The caller's top-up never exceeds the `max_topup` it signed, and the unused part comes back. The buyer never pays more than its fair share, and its cash never goes to the caller. `settle` never stores `Settled` unless the Blend position is empty ([formulas](docs/ECONOMICS.md#what-the-reserve-covers)).
    - Repayment and top-ups: `repay_below_debt_fails_cleanly`, `repay_max_amount_absorbs_accrued_interest`, `settle_with_topup_covers_accrued_interest`, `settle_with_topup_too_low_fails_cleanly`, `settle_topup_auth_survives_interest_normal_path`, `settle_topup_auth_survives_decaying_bad_debt_bid`, `settle_topup_auth_survives_on_ice_and_frozen_live_auction`.
    - Bad debt: `decayed_bid_partial_fill_settles_through_bad_debt`, `bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash`, `early_then_late_partial_fills_do_not_settle_over_live_debt`, `young_second_auction_never_settles_over_locked_note`.
15. **Title mode: only the desk can call the escrow, `probe` changes nothing, `pull` runs once, and inputs are validated** (`ZeroAmount` #9005 at `contracts/title-escrow/src/lib.rs:24`).
    Tests in `contracts/title-escrow`: `only_desk_can_call`, `probe_reverts_with_probe_ok_and_changes_nothing`, `pull_only_happens_once`, `unauthorized_contract_can_be_spender`, `negative_pay_is_rejected`, `constructor_rejects_negative_shares`, `constructor_rejects_zero_shares`; in its `props.rs`: `pay_rejects_zero_amount`, `pay_rejects_negative_amounts_sweep`, `pull_runs_at_most_once_across_call_orders`, `pull_retries_after_failure_then_runs_once`, `entry_points_reject_strangers_and_change_nothing`, `constructor_requires_desk_auth`.
16. **Title mode: fault attribution has one verdict per cause, and everything else stays inconclusive.**
    - `contracts/title-desk`: `delivered`, `borrower_deauthorized_is_borrower_side`, `underwriter_frozen_is_underwriter_side`, `shares_moved_is_underwriter_side`, `allowance_revoked_is_underwriter_side`, `retry_after_delivery_is_inconclusive`, `host_error_is_inconclusive`, `non_allowlisted_code_is_inconclusive`, `probe_fallthrough_is_inconclusive`, `unregistered_escrow_is_rejected`, `non_sac_asset_is_rejected`, `admin_cannot_be_underwriter`, `actual_issuer_cannot_underwrite_after_admin_handover`, `open_escrow_needs_admin_and_records_escrow`, `only_admin_can_deliver`.
    - Its `props.rs`: `random_fake_outcomes_are_total_and_sound`, `delivered_moves_shares_to_recipient`, `borrower_failures_are_borrower_side`, `underwriter_failures_are_underwriter_side`, `retry_after_delivery_is_inconclusive_and_moves_nothing`, `unregistered_escrow_is_rejected_before_call`, `issuer_cannot_be_underwriter_and_failed_open_leaves_nothing`.
    - `contracts/title-escrow`: `allowance_expired_is_underwriter_side`, `clawback_at_underwriter_is_underwriter_side`.
17. **NOTE's `b_rate` stays one, and an auction's lot equals the escrow's Blend collateral in bTokens.** A reserve with zero `l_factor` cannot be borrowed, so it pays no interest. Blend rejects lowering a listed `l_factor` back to zero (`#1202`), so no reserve can arrive at zero with a borrow history. The escrow and cover still convert with the reserve's rates (`contracts/covered-escrow/src/lib.rs:231-286`, `370-389`; `contracts/cover/src/lib.rs:236-253`, `542-558`).
    Tests: `note_b_rate_stays_one_with_zero_l_factor`, `listed_note_l_factor_cannot_return_to_zero`, `auction_lot_matches_escrow_b_token_collateral`.
18. **While the pool is on ice or frozen, a loan with a live auction still closes, in [phases](#blend-pool-status-and-backstop-dependence).** Up to auction ledger 200 it closes at once (not in the ledger that creates the auction), from 201 to 499 an ordinary exit waits, and from 500 it closes again. On an active pool the normal path is used throughout. Tests, all in `gates/src/pool_status.rs`:
    - Blend's own refusal, and no auction: `live_auction_on_ice_or_frozen_blocks_delete_repay_and_withdraw`, `on_ice_without_auction_still_repays`.
    - Live auction: `on_ice_with_live_auction_still_repays`, `frozen_with_live_auction_still_repays_one_block_in`, `on_ice_with_live_auction_still_settles`, `frozen_with_live_auction_still_settles`.
    - Boundaries: `active_auction_boundaries_repay_and_settle`, `on_ice_auction_boundaries_repay_and_settle`, `frozen_auction_boundaries_repay_and_settle`, `same_ledger_auction_repay_succeeds_active_and_waits_one_ledger_on_ice_or_frozen`, `partial_percent_auction_repay_needs_a_one_stroop_margin`.
    - Decayed and stale auctions: `on_ice_stale_auction_settles_through_del_auction`, `on_ice_decayed_auction_repay_waits_until_stale`, `decayed_partial_fill_just_after_block_200_settles`, `on_ice_after_early_partial_fill_still_settles`, `zero_bid_partial_fill_settles`, `stale_partial_auction_deleted_then_new_auction_settles`, `early_then_late_partial_fills_do_not_settle_over_live_debt`, `zero_bid_reaches_zero_at_block_400`.

**Random sequences of calls.** `covered_loan_invariants_two_loans_seed_a`, `covered_loan_invariants_three_loans_seed_a`, `covered_loan_invariants_two_loans_seed_b` and `covered_loan_invariants_three_loans_seed_b` in `gates/src/invariants.rs` run two or three loans through public calls, check the accounts against a model and then drive every loan to its end. `random_operation_sequences_preserve_supply_holding_and_allowances` (`contracts/note/src/props.rs`) does the same for NOTE, and `random_fake_outcomes_are_total_and_sound` (`contracts/title-desk/src/props.rs`) for title verdicts.

## Findings

Each finding from the [reviews](#review-history) has the commit that fixed it and the test that keeps it fixed. F1 to F17 are fixed; F18 and F19 are accepted limits. Severity is the reviewer's first rating unless a second one is given. "Single" means that no second agent reproduced the finding before it was fixed; "confirmed" means that one did. "Rule 5" and "rule 18" are the [rules above](#invariants-and-the-tests-that-pin-them), which list the tests.

| ID | Finding | Severity | Review | Fix commit | Test that pins the fix |
|---|---|---|---|---|---|
| F1 | A fully liquidated loan could never settle: `repay` and `settle` always sent `REPAY` and `WITHDRAW_COLLATERAL`, which Blend rejects on an empty or zero-debt position (`#1219`). | critical | 1, single | `37ffa37` | `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles` |
| F2 | The GATED behind NOTE won in a full liquidation fill was permanently locked, because `release_to` required `Settled`. | high | 1, single | `37ffa37`, `d185e21` | `full_liquidation_fill_still_settles`, `orphaned_note_redeems_from_shared_pool`, `open_loan_orphans_join_pool_before_settlement` |
| F3 | NOTE from a still-Open loan redeemed against settled loans' pooled backing, so a clawback loss landed on whoever redeemed last instead of pro rata. | high | 1, single; 2, confirmed | `ff5d14f`, `9777e9b` | `open_loan_orphans_join_pool_before_settlement`, `sync_orphans_is_idempotent`, `sync_orphans_after_partial_fill`, `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata` |
| F4 | Redemption was priced from the stored `pooled_gated` counter, so a clawback from the cover hit whoever redeemed last. | high | 2, confirmed | `864b048` (live-balance cap), `9777e9b` (completion-time payout) | `cover_clawback_loss_is_shared_pro_rata`, `redeem_delay_and_min_payout` |
| F5 | Settlement with orphaned NOTE reverted when the escrow was deauthorized on GATED; the loan stayed Open and the buyer's reserve was locked. | medium | 2, confirmed | `26e312a` | `settle_succeeds_with_escrow_deauthorized` |
| F6 | One deauthorization of the cover on GATED blocked settlement for every loan holding orphaned NOTE. | medium | 2, confirmed | `26e312a` | `settle_succeeds_with_cover_deauthorized`, `repay_succeeds_with_cover_deauthorized` |
| F7 | A Funded escrow had no exit, and the `NoteBorrowable` guard ran only after the buyer's reserve had moved. | medium | 1, single | `2a348bb` (guard first in `18a7abb`, `0c4893a`) | `open_loan_rejects_borrowable_note_reserve`, `buyer_can_cancel_funded_escrow`, `open_rejects_borrowable_note_reserve` |
| F8 | A pool admin could make NOTE borrowable on live loans after `open` and block every exit. | low | 1, single; 2 confirmed that the admin could do more | `03417d2` (NOTE `l_factor` and admin handover; F9 the rest) | `governor_rejects_borrowable_note_reserve`, `pre_handover_queued_note_update_is_neutralised`, `open_loan_requires_governor_admin`, `note_reserve_change_cannot_block_live_loans`; governor unit tests |
| F9 | The governor's owner could still force-liquidate or bury live loans through reserve fields the governor ignored (NOTE `c_factor`, cash `l_factor` and rates). The pool-fields part of the finding was refuted. | high, then medium on the second check | 2, confirmed | `297db57`, `b65e977` | The settings tests of rule 5 |
| F10 | `accept_admin` missed a NOTE update applied before the handover; Blend forbids restoring `l_factor` 0, so the market could not open loans again. | low | 2, confirmed | `297db57` | `pre_handover_applied_note_update_blocks_handover`, `accept_admin_cancels_every_pending_update`, `unlisted_note_first_listing_keeps_l_factor_zero`, `pre_handover_queued_note_update_is_neutralised` |
| F11 | The cover did not verify that its governor guards the cover's own NOTE. | low | 2, confirmed | `297db57` | `cover_refuses_governor_for_other_note`, `cover_refuses_governor_for_other_cash` (`gates/src/covered.rs`), `accept_admin_refuses_governor_for_other_note`, `accept_admin_refuses_governor_for_other_cash` |
| F12 | Anyone could move the pool on ice or frozen and so block `repay` and `settle` for any loan with a live auction (Blend `#1206`). | high, then medium on the second check | 2, confirmed | `ef8c6ef`, `e3407e5`, `9d77bfa`, `a79f62c` (tests added in `ec468d8`, `b0ca73f`, `2547f16`, `c5f0b5c`) | All tests of rule 18 |
| F13 | The covered stages of the testnet script `gate_a.sh` could not produce a working market (no NOTE reserve or oracle price, no cover salt, `activate` used the old admin after handover and broke on-ice recovery). | medium | 2, confirmed | `c1e0ed8`, `c5e7162`, `d873dd4`, `1c671e7`, `e0031ef`, `980506a`, `a20d421`, `c589d3c` | The script built the live market on 23 December 2026: [docs/testnet/covered-market.md](docs/testnet/covered-market.md) |
| F14 | No test pinned `pool_orphans` escrow auth or its cap; deleting `require_auth` left the suite green. | medium | 2, single | `42e83ca` (cap test added in `a39b197`) | `pool_orphans_and_sync_orphans_auth` (`contracts/cover/src/lib.rs:476`), `pool_orphans_cap_boundaries_authorized` (`contracts/cover/src/lib.rs:486-488`) |
| F15 | No test checked that the cover's redemption entry points and the governor's other entry points reject a stranger. | low | 2, single | `42e83ca`, `9777e9b`, `297db57` | `redeem_stranger_cannot_burn_holders_note`, `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder` (completion is open to anyone on purpose and pays the holder), the stranger tests of rule 5 |
| F16 | `foreign_note_cannot_lock_settlement` could not tell the required delta burn from the forbidden `min(balance, outstanding)` burn. | low | 2, single | `9fec45a` (test extended in `42e83ca`) | `foreign_note_cannot_lock_settlement` (second victim with its own orphans and pool rate below 1) |
| F17 | NOTE-borrow tests asserted only `is_err()` and could not tell `max_util` from `l_factor`; `note_cannot_be_borrowed` was stopped by `max_util`. | low | 1, single | `c7e2dd2` (guard tightened in `0c4893a`) | `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails`, `note_borrow_succeeds_when_lfactor_nonzero_control` |
| F18 | Checkouts sharing `CARGO_TARGET_DIR` share one gates test binary, so `cargo test` can run another checkout's code. | low | 1, single | none, accepted limit | Development process only; `AGENTS.md` requires one `cargo test` at a time against a shared target directory |
| F19 | A clawback loss reduces the redemption rate for every orphaned-NOTE holder in the market, not only holders from the clawed loan. | design choice | 2; the owner approved the design | none, accepted limit | Deliberate: one fungible NOTE cannot be traced to a loan. Tests of rule 12, `orphaned_note_redeems_from_shared_pool` |

## Review history

AI agents reviewed earlier versions of the code twice on 19 December 2026, and the contracts changed after both reviews.

- **Review 1** read the first round of fixes for correctness, regressions, weak tests and Blend settings. A second check of its findings was planned but did not run. Review 2 later confirmed some of them.
- **Review 2** read the core at commit `03417d2`. A second set of agents tried to reproduce each finding against Blend's own contract file, `blend-wasm/pool.wasm`. The findings about missing tests got no second check.

The fixes are part of `7d998f1`, the core that contains the merges `fa2cf91` and `35107d3`. Apart from the experiment `dealer-exit`, changed in `f68a248`, the source of the contracts that existed at `736143c` has not changed since. This document covers that source, except the experiments `reserve-quote`, `dealer-exit`, `dealer-holder` and `valuation-guard`, which [docs/reference.md](docs/reference.md#experiments) describes. For `reserve-quote` it names one known fault, [above](#operational-and-issuer-limits). Ten contracts were added later and are not covered: `guarded-feed` ([docs/price-feed.md](docs/price-feed.md)); `standby-escrow`, `standby-factory` and `standby-desk` ([buyer-funded loans](docs/buyer-funded.md)); `sandbox-desk`, `sandbox-seat` and `sandbox-oracle`, which only serve the [judge sandbox](docs/reference.md#the-judge-sandbox); and `open-desk`, `drill-desk` and `drill-oracle`, which only serve the app's [practice markets](docs/reference.md#the-practice-markets). The sandbox, open and drill contracts handle test money only.

## Report a vulnerability

Open a GitHub issue in this repository. Include the affected contract and commit hash, the steps or test that reproduces the issue, and whether funds are at risk.

## Keeper responsibilities

No privileged keeper key is needed for safety, but someone has to send some of the public calls. The keeper in `keeper/` does this. It has run on a local network, and it closed a loan on public testnet (tx `10d5d8ef91d4a123d50b98b2c4ff0a639302d08ec619a9162d6c94f68dd80bc9`). `keeper/README.md` records its integration run of 19 December 2026:

- It found a loan by counter and sent `sync_orphans` (`3b4d978e0e4ab41d6e917a6e88b200a6186100117ebb8718081de49f94feef2f`), `settle` while an auction was live (`890536f2101c7f7eb8285a19d79bbf4b4668198669c67f41d3c8d8029f49ac31`) and `settle` after maturity (`5066ba6eeaab6c81b8e3b4cb5649ce8cba311cc54f96c24d4fd7027e4ef7e2ad`).
- It found a pending redemption in the cover's storage and skipped it before `ready_ledger`. In the [long-redemption run](keeper/test/local/long-redeem.result.md) on a local Stellar network its `complete_redeem` transaction `4deacd86a43ab4f26d2eee283e101148a7b5c4907dfaf883eba556afd11e369a` landed at ledger 17,481 and paid the holder 17.5 GATED at the pro-rata pool rate.

It simulates each sync first, logs `skipped=SyncBlocked` on error #9 and tries again on later cycles. Orphans without backing can be synced even during a deauthorization, because no GATED moves. After a failed, skipped or incomplete sync or settlement, or a loan it could not read, it holds back ready redemptions for that cycle.

| Public call | Who can call | Why someone must call it |
|---|---|---|
| `escrow.sync_orphans()` | Anyone, while the escrow is `Open` or `Settled` | Moves orphaned-NOTE backing into the shared pool. `repay` and `settle` do it too, but an `Open` loan with orphans needs a sync before a pending redemption completes, so that its loss joins the rate. Rules 8 and 10. |
| `escrow.settle(caller, max_topup)` | Borrower at any time; anyone after maturity, while a liquidation auction is live, or once the escrow has no Blend debt | Closes a defaulted, auctioned, matured or debt-free loan when the borrower does not repay. Rules 7, 9, 14 and 18; [step by step](docs/ECONOMICS.md#what-the-reserve-covers). |
| `escrow.withdraw_gated()` | The borrower | Pays the shares the escrow could not deliver earlier. A failed transfer leaves the claim intact (`contracts/covered-escrow/src/lib.rs:641-664`). Rule 8. |
| `cover.cancel_redeem(holder)` | The holder with a pending request | Returns the burned NOTE and frees the reservation; a new request starts a new delay (`contracts/cover/src/lib.rs:632-653`; `holder_can_cancel_impaired_redemption`, `cancel_redeem_then_request_starts_fresh_delay`). |
| `cover.complete_redeem(holder)` | Anyone, after the holder's request delay | Pays the holder. Rule 11. |
| Stale `del_auction` | Anyone on the Blend pool | Deletes an auction that is 500 ledgers old. `repay` and `settle` do it themselves on an ice/frozen pool (`contracts/covered-escrow/src/lib.rs:333-336`) and send Blend's `DeleteLiquidationAuction` request (type 9) on an active one (`569-590`, `778-784`). |

No fee or reimbursement is paid for any of these calls. Relying on one is a liveness assumption, not a safety assumption, for a covered loan. The pool's lenders and backstop do need someone to watch other positions, because the keeper only looks at covered loans and does not prevent a [planned default in the shared pool](#operational-and-issuer-limits).

## Rules in detail

### Blend pool status and backstop dependence

The market runs on an unmodified Blend v2 pool. It stays active only while the Blend backstop is above its threshold and less than 50% of it is queued for withdrawal. Otherwise anyone can call `update_status` and move the pool from active to on ice (status 3); in the local tests, 60% queued from status 1 moves it to frozen (status 5).

What `repay` and `settle` then do with a live auction, by its age in ledgers:

- **Up to 200:** the cover fills the whole auction at its whole bid. The borrower pays the full debt, or the buyer pays it out of the reserve, and the backstop takes no loss.
- **201 to 499:** ordinary exits fail `AuctionDecaying` and wait.
- **500 and after:** `del_auction` removes the stale auction and the loan exits at the full debt.
- **In the ledger that creates the auction** the cover's fill raises a host invalid-action error and changes nothing, because Blend sets the auction's `block` one ledger ahead. One ledger later repayment succeeds.
- **Repay margin:** for a partial-percent auction, interest rounds the full debt and the cover's bid up separately. Exactly the rounded debt is one stroop short and reverts; `debt + 1` works and the buyer's reserve is whole.

On an active pool (status 0 or 1) the normal Blend request deletes the auction at every age.

**When the backstop pays.** Blend moves unpaid debt to the backstop after a full liquidation fill, and after a late partial one that `settle` finishes through the cover ([conditions](docs/ECONOMICS.md#what-the-reserve-covers)). From auction ledger 400 the bid is zero: the buyer pays nothing for the kept NOTE and the backstop carries the rest of the debt. In `zero_bid_reaches_zero_at_block_400` the buyer pays 425,001 stroops at 399 and zero at 400 and 401, when the backstop owes 4,292,500,000 `dTokens`; that test records no conversion rate. Perihelion does not insure the backstop.

On the older testnet pool, the backstop stood at 113.9% of its threshold at activation (`docs/testnet/gate-a.md`). That figure moves with the comet price and other testnet activity.

### Governor owner powers

The pool admin is the governor. Its owner can call `accept_admin`, `queue_set_reserve`, `cancel_set_reserve`, `update_pool`, `set_status` (status 0 only) and `set_emissions_config` (`contracts/pool-governor/src/lib.rs:118-244`). There is no `propose_admin`. The policy came in `297db57` and `b65e977` and was tightened in `eefdf5e`, `74bab99` and `a7990b7`:

- **NOTE.** Once listed, only `supply_cap`, `enabled` and a higher `c_factor` can change (`86-98`). Any NOTE config with nonzero `l_factor` is refused (`188-190`).
- **Cash.** `c_factor` and `l_factor` stay level or rise, and `max_util` stays level or falls (`104-116`). `util`, `r_base`, `r_one`, `r_two`, `r_three`, `decimals` and `index` stay equal, because Blend resets `ir_mod` when `util` or the rates change. `reactivity` stays equal because it controls how fast a high `ir_mod` falls.
- **Pool settings.** In `update_pool`, `min_collateral` may only fall, `max_positions` may only rise and `backstop_take_rate` may only stay equal or fall (`211-226`).
- **Other assets.** Queueing any asset but NOTE or cash fails `UnsafeReserve` (`178-204`).
- **Handover.** `accept_admin` cancels queued updates for NOTE and cash. It refuses a pool other than the stored one (`PoolAlreadySet`, 6), one that lists a third asset (`UnsafeReserve`), and one whose listed NOTE already has nonzero `l_factor` (`140-176`). A queued first listing of another asset survives.
- **The cover's check.** `open_loan` requires `pool.get_admin() == config.governor` and that the governor's `note()` and `cash()` are the cover's own, or fails `NotGovernor` (`contracts/cover/src/lib.rs:341-346`).

**What the owner must do by hand.** Check cash `util`, rates and `reactivity` before listing cash, since they can never change afterwards. After handover, read the queue events, call `cancel_set_reserve` for every other asset and confirm the list is exactly USDC and NOTE before funding.

### Title-mode requirements

- **`balance(U) >= N` is not proof of deliverable shares.** An open SDEX sell offer locks the underwriter's shares without lowering the Stellar Asset Contract balance. In gate (f) case 1, pull and probe both failed with SAC error `#10` while the balance still read `N` (tx `b564e7d9...`, verdict `UnderwriterSide`). The loan flow must check for SDEX liabilities before relying on title mode.
- **The desk enforces underwriter eligibility.** `title-desk.open_escrow` rejects the current SAC admin and the original issuer with `IssuerUnderwriter`, also after an admin handover (rule 16). `title-escrow` relies on the desk for this. The recorded testnet run of gate (f) was on an earlier tree: its case 4 (`U = issuer`) returned `Delivered` because the pull minted new supply (tx `d5e56482...`, `docs/testnet/gate-f.md`). The two builds are listed in [docs/integration.md](docs/integration.md#3-version-and-artifact-compatibility).
- **Desk trust.** The desk admin is trusted to open escrows and to call `deliver`.
- **Never send cash to a title escrow.** Only the desk may call `title-escrow.pay`, and `title-desk` has no function that calls it and cannot be upgraded. Cash sent to an escrow the desk opened stays there for good, for everyone. The comment at the top of `contracts/title-escrow/src/lib.rs`, which says the escrow holds the loan's cash for payouts, describes a flow that was never built.
- **Simulation headroom.** A production desk needs the margin described in `docs/testnet/gate-f.md`: a flat 4,096 write bytes and 1,000,000 stroops of resource fee on every `deliver`, because simulation under-counts write bytes for failed deliveries.

### NOTE amount validation, and the older NOTE on testnet

`contracts/note/src/lib.rs` rejects negative amounts with `NegativeAmount` (#5) and zero amounts with `ZeroAmount` (#6) on `transfer`, `transfer_from`, `burn`, `burn_from` and `mint` (`require_positive`, `134-139`). It checks the amount before transfer-direction, registration or allowance. `approve` permits zero to revoke an allowance and rejects negative (`189-210`). The cover's `mint_for` and `burn_for` reject zero and negative amounts too (`contracts/cover/src/lib.rs:419-468`), and `request_redeem` rejects `amount <= 0 || min_payout < 0` (`587-590`). The tests are under rule 3.

The live covered market runs this source (code hash `c073b625...`). The older pool's NOTE (wasm `7ced86fc…`) was built before commit `66f94c5` (merged in `35107d3`) and cannot be changed, because it has no admin setters or upgrade path. It differs in two ways:

- **Direct destruction of NOTE (C02, low severity): fixed in the current source, still present there.** `burn_from` now also requires the minter (`contracts/note/src/lib.rs:245-258`). In the older NOTE a holder or approved spender can still destroy its own NOTE outside the cover's accounting. Only that holder loses value; the matching GATED stays in the cover.
- **Amounts.** It rejects negative amounts but not zero ones, and an allowance, registration or direction check can fail before a negative amount is reported. The cover and escrow still reject both for their own mint, burn and redemption requests.

### Two testnet pools

The [live covered market](docs/testnet/covered-market.md) is separate from the older pool of the gate (a) run of 18 December 2026. That pool lists TGATE directly, has no cover or governor, and its price feed has 7 decimals, so the contracts refuse a covered loan on it.

Its older NOTE is `CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD` (tx `4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b`, code hash `7ced86fcf8dbbd1140d4e4a99d63266ab738addeac058582571ce4cdd3d5a26d`, upload tx `b1eda00ffb970e2fbeee52faf9f6729650b5c145715f9ab88e28c944503a4c3b`). Its reserve was queued on 19 December 2026 (tx `e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec`, ledger 6332884, `2026-12-19T13:47:55Z`) and unlocks at `2026-12-26T13:47:55Z`. Which build runs where is listed in [docs/integration.md](docs/integration.md#3-version-and-artifact-compatibility).

### Attack tests mapped to threats

All 53 attack tests in `gates/src/attacks.rs`, plus the two oracle precision tests from `gates/src/covered.rs`, by the actor each guards against:

| Actor | Threat and what the tests show | Test |
|---|---|---|
| Outsider who wins an auction | Taking NOTE or shares without approval: registration fails `NotAuthorized` and withdrawal `NotAllowed`; the buyer gets only GATED above orphaned NOTE. | `outsider_fill_cannot_take_note_or_gated`, `unauthorized_outsider_cannot_register_or_withdraw_note` |
| Outsider | Minting or stranding backing: only registered escrows mint, never beyond their GATED; a holder's spender cannot burn NOTE alone; the constructor fixes the minter. | `note_without_gated_cannot_be_minted`, `note_burn_from_needs_minter_and_cannot_strand_backing`, `note_deploys_without_minter_auth` |
| Outsider | Borrowing NOTE itself: a dust borrow of 1 stroop fails too, and zero `l_factor` alone is enough even when `util` and `max_util` allow it. With `l_factor` 0.9 the control succeeds. | `note_cannot_be_borrowed`, `note_unborrowable_with_zero_l_factor_alone`, `dust_note_borrow_fails`, `note_borrow_succeeds_when_lfactor_nonzero_control` |
| Outsider | Locking a loan by sending it NOTE: exits still work and the buyer's payout does not change. | `foreign_note_cannot_lock_settlement` |
| Outsider or other holder | Redeeming what is not theirs: requests are capped at pooled backing and need the holder's signature; payouts round down and never exceed the pool. | `orphaned_note_redeems_from_shared_pool`, `redeem_cannot_drain_unsettled_backing`, `rounding_never_overpays`, `redeem_stranger_cannot_burn_holders_note`, `stranger_cannot_cancel_redeem` |
| Outsider or keeper | Rushing or blocking a redemption: too early fails `RedeemTooEarly`, a second request `RedeemPending`, a payout below the holder's floor `PayoutBelowMin`, an empty pool `ZeroPayout`. A stranger can complete, and only the holder is paid. The holder can cancel. | `redeem_delay_and_min_payout`, `redeem_zero_payout_reverts_and_stranger_can_complete_for_holder`, `redeem_request_and_completion_emit_events`, `holder_can_cancel_impaired_redemption`, `cancel_redeem_then_request_starts_fresh_delay` |
| Keeper | Closing early or counting twice: a healthy loan stays open; a second sync changes nothing; `pool_orphans` needs a registered escrow (`NotEscrow`) and its signature, and rejects one above the orphan count (`ExceedsOutstanding`). | `stranger_cannot_force_healthy_exit`, `sync_orphans_is_idempotent`, `sync_orphans_after_partial_fill`, `open_loan_orphans_join_pool_before_settlement`, `pool_orphans_and_sync_orphans_auth`, `pool_orphans_cap_boundaries_authorized` |
| Outsider or keeper | Leaving a loan stuck after a liquidation: full, 0.85-price and late partial fills all close, also when the bid exceeds the escrow's cash ([numbers](docs/ECONOMICS.md#4-liquidation-partial-full-and-decayed-bid-partial)). | `full_liquidation_fill_still_settles`, `zero_debt_with_collateral_still_settles`, `decayed_bid_partial_fill_settles_through_bad_debt`, `bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash`, `auction_lot_matches_escrow_b_token_collateral` |
| Buyer or borrower | Reusing or trapping a reserve: one reserve per loan; only the buyer cancels, and only before `open`; refusing the returned cash does not block repayment. | `second_loan_needs_its_own_reserve`, `buyer_can_cancel_funded_escrow`, `buyer_cannot_block_repay_by_refusing_reserve` |
| Issuer | Freezing the buyer, cover or escrow: the loan still closes, and undelivered shares wait for approval and a sync. An unapproved cover opens no loan. | `revoked_buyer_cannot_block_settlement`, `settle_succeeds_with_cover_deauthorized`, `settle_succeeds_with_escrow_deauthorized`, `repay_succeeds_with_cover_deauthorized`, `open_loan_rejects_unauthorized_cover` |
| Issuer | Taking shares back: other loans are untouched, whether opened before or after; NOTE holders share the loss pro rata; a later healthy loan joins an empty pool at par. | `clawback_on_one_loan_is_isolated`, `stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched`, `clawback_loss_is_shared_pro_rata`, `cover_clawback_loss_is_shared_pro_rata`, `open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata` |
| Pool admin | Making NOTE borrowable or handing the role away: refused before any reserve or GATED moves, also for an update queued before the handover. Live loans still close. | `open_loan_rejects_borrowable_note_reserve`, `open_rejects_borrowable_note_reserve`, `governor_rejects_borrowable_note_reserve`, `governor_cannot_transfer_admin`, `open_loan_requires_governor_admin`, `pre_handover_queued_note_update_is_neutralised`, `note_reserve_change_cannot_block_live_loans` |
| Pool settings | Interest on NOTE: `b_rate` and `d_rate` stay `SCALAR_12` across 100,000 blocks, and Blend refuses lowering `l_factor` from 0.9 to 0. | `note_b_rate_stays_one_with_zero_l_factor`, `listed_note_l_factor_cannot_return_to_zero` |
| Operator | A coarse price feed: `open_loan` refuses 7 decimals. After five free 99% fills leave 1 stroop of NOTE, 14 decimals still allow a new auction; the 7-decimal lock is kept on record in `coarse_oracle_dust_lock_still_present_on_escrow_directly`. | `open_loan_refuses_coarse_oracle`, `fourteen_decimal_oracle_lets_dust_auction_restart_and_settle` |

The direct-collateral `loan-escrow` also has a buyer-only `cancel` while `Funded` (`buyer_can_cancel_unopened_direct_escrow`, `opened_loan_cannot_be_cancelled`). After settlement its `claim` can pay unused cash when all collateral was clawed back (`approved_buyer_claims_after_settle`). It returns `NothingToClaim` when both balances are zero, and a rejected collateral transfer aborts it. These tests are in `gates/src/gate_cd.rs`.
