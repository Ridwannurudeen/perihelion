import { embeddedEvidence, parseEvidence } from "../lib/evidence";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import { embeddedPricePanel } from "../lib/price-panel";
import { coveredLoanCount } from "../lib/loan-count";
import { PricePanel } from "../components/PricePanel";
import { PriceReference } from "../feed/PriceReference";

export const guarantees = [
  {
    id: "reserves",
    title: "Buyer and borrower protections",
    tests: [
      [
        "second_loan_needs_its_own_reserve",
        "Each reserve funds one loan. A second loan needs its own escrow.",
      ],
      [
        "buyer_can_cancel_funded_escrow",
        "Only the buyer can cancel before opening. Cancellation returns the reserve and prevents reopening.",
      ],
      [
        "stranger_cannot_force_healthy_exit",
        "A third party cannot close a healthy loan before maturity without a live auction.",
      ],
      [
        "buyer_cannot_block_repay_by_refusing_reserve",
        "The buyer cannot block repayment by refusing USDC. The escrow retains the reserve for a later claim.",
      ],
      [
        "buyer_claim_excludes_deferred_borrower_gated",
        "The buyer cannot claim GATED that the escrow owes the borrower.",
      ],
      [
        "foreign_note_cannot_lock_settlement",
        "Unrelated NOTE sent to an escrow cannot lock the loan or change the buyer’s payout.",
      ],
      [
        "open_loan_rejects_unauthorized_cover",
        "Funding fails if the issuer has not authorized the cover on GATED.",
      ],
      [
        "revoked_buyer_cannot_block_settlement",
        "Revoking a buyer’s approval leaves settlement and cash claims available. The escrow holds the GATED.",
      ],
      [
        "settle_succeeds_with_cover_deauthorized",
        "A revoked cover cannot block settlement. Orphan backing stays reserved until a later sync.",
      ],
      [
        "settle_succeeds_with_escrow_deauthorized",
        "A revoked escrow can settle and pay cash. GATED waits for reauthorization and sync.",
      ],
      [
        "repay_succeeds_with_cover_deauthorized",
        "When the cover loses approval, repayment still returns excess GATED to the borrower.",
      ],
      [
        "clawback_on_one_loan_is_isolated",
        "A clawback from one escrow leaves other loans intact and prevents further minting without backing.",
      ],
    ],
  },
  {
    id: "note",
    title: "NOTE and the pool governor",
    tests: [
      [
        "note_without_gated_cannot_be_minted",
        "Only registered escrows can mint against their GATED. The cover rejects nonpositive amounts and excess issuance.",
      ],
      [
        "note_deploys_without_minter_auth",
        "Deployment needs no minter signature. Only the fixed minter can mint NOTE or register holders.",
      ],
      [
        "note_cannot_be_borrowed",
        "USDC collateral cannot be used to borrow NOTE while its borrowing factor is zero.",
      ],
      [
        "note_borrow_succeeds_when_lfactor_nonzero_control",
        "In the control case, the same borrow succeeds with a borrowing factor of 0.9.",
      ],
      [
        "note_unborrowable_with_zero_l_factor_alone",
        "A zero borrowing factor alone stops borrowing, even with permissive utilization limits.",
      ],
      ["dust_note_borrow_fails", "Even a one-stroop NOTE loan fails."],
      [
        "open_loan_rejects_borrowable_note_reserve",
        "The cover checks that NOTE cannot be borrowed before moving the buyer’s USDC.",
      ],
      [
        "open_rejects_borrowable_note_reserve",
        "The escrow checks again before moving the borrower’s GATED.",
      ],
      [
        "listed_note_l_factor_cannot_return_to_zero",
        "Blend rejects a change from 0.9 back to zero on a listed reserve. The initial setting matters.",
      ],
      [
        "governor_rejects_borrowable_note_reserve",
        "The governor rejects any nonzero NOTE borrowing factor.",
      ],
      [
        "governor_cannot_transfer_admin",
        "The governor cannot hand the pool admin role to another address.",
      ],
      [
        "open_loan_requires_governor_admin",
        "The cover refuses new loans until its configured governor controls the pool.",
      ],
      [
        "pre_handover_queued_note_update_is_neutralised",
        "Taking control cancels a NOTE update queued before the handover.",
      ],
      [
        "note_reserve_change_cannot_block_live_loans",
        "Attempts to enable NOTE borrowing or change protected admin settings leave live loans able to repay and settle.",
      ],
      [
        "note_b_rate_stays_one_with_zero_l_factor",
        "At a zero borrowing factor, the tested NOTE supply and debt rates stay at one over 100,000 blocks.",
      ],
      [
        "note_burn_from_needs_minter_and_cannot_strand_backing",
        "A holder or its approved spender cannot burn NOTE without the cover’s signature.",
      ],
    ],
  },
  {
    id: "auctions",
    title: "Liquidation and settlement",
    tests: [
      [
        "outsider_fill_cannot_take_note_or_gated",
        "A partial fill gives an outsider a position in Blend. It gives no direct access to NOTE or GATED.",
      ],
      [
        "unauthorized_outsider_cannot_register_or_withdraw_note",
        "Without issuer approval a liquidator cannot register or withdraw NOTE.",
      ],
      [
        "auction_lot_matches_escrow_b_token_collateral",
        "At a supply rate of one the auction lot matches the remaining collateral tokens after a partial fill.",
      ],
      [
        "full_liquidation_fill_still_settles",
        "After a full fill clears the position, repayment or settlement can still close the loan. The backstop bears unpaid debt.",
      ],
      [
        "zero_debt_with_collateral_still_settles",
        "A loan with zero debt and leftover collateral can still close through either exit.",
      ],
      [
        "decayed_bid_partial_fill_settles_through_bad_debt",
        "After a 99% fill at 0.90, the buyer pays 4.2925022 USDC for 10 GATED. The backstop absorbs residual debt.",
      ],
      [
        "bad_debt_settle_pulls_topup_before_filling_a_bid_above_cash",
        "The escrow collects a required top-up before filling a bid above its cash. A limit one stroop too low leaves the loan open.",
      ],
    ],
  },
  {
    id: "pooling",
    title: "Shared backing",
    tests: [
      [
        "orphaned_note_redeems_from_shared_pool",
        "An approved, registered holder can redeem orphaned NOTE at the shared pool rate.",
      ],
      [
        "redeem_cannot_drain_unsettled_backing",
        "A request cannot draw on backing that has yet to reach the shared pool.",
      ],
      [
        "open_loan_orphans_join_pool_before_settlement",
        "An open loan can pool its orphaned NOTE before settlement. After sync, both tested holders share the loss in either redemption order.",
      ],
      [
        "sync_orphans_is_idempotent",
        "Anyone can sync. Repeating the sync leaves balances unchanged.",
      ],
      [
        "sync_orphans_after_partial_fill",
        "Sync counts a partial fill once, even when repayment or settlement follows.",
      ],
      [
        "pool_orphans_and_sync_orphans_auth",
        "Anyone may trigger a sync, but only a registered escrow can authorize pooling its orphans.",
      ],
      [
        "pool_orphans_cap_boundaries_authorized",
        "One orphan above the escrow’s count is rejected without moving accounting. The exact count is accepted, and an impaired escrow pools its orphans with zero GATED backing.",
      ],
      [
        "clawback_loss_is_shared_pro_rata",
        "After a clawback on one of two equal full fills, both holders share the loss equally.",
      ],
      [
        "cover_clawback_loss_is_shared_pro_rata",
        "A clawback from the cover lowers both payouts. A healthy loan entering an empty pool starts at par.",
      ],
      [
        "open_loan_clawback_sync_inside_redeem_delay_shares_pro_rata",
        "Syncing an impaired loan during the delay lowers the rate for pending redemptions without exceeding the pool cap.",
      ],
      [
        "rounding_never_overpays",
        "Payouts round down so the total never exceeds pooled GATED.",
      ],
    ],
  },
  {
    id: "redemption",
    title: "Redemption rights",
    tests: [
      [
        "redeem_stranger_cannot_burn_holders_note",
        "A third party cannot burn someone else’s NOTE through a redemption request.",
      ],
      [
        "redeem_request_and_completion_emit_events",
        "Request and completion events identify the holder and record the request terms or final payout.",
      ],
      [
        "redeem_delay_and_min_payout",
        "The cover enforces a 17,280-ledger delay, a minimum payout and one pending request per holder.",
      ],
      [
        "redeem_zero_payout_reverts_and_stranger_can_complete_for_holder",
        "A zero payout leaves the request pending. Anyone can complete a valid request, but only the holder receives GATED.",
      ],
      [
        "holder_can_cancel_impaired_redemption",
        "The holder can cancel after a clawback, recover the NOTE and release the pending reservation.",
      ],
      [
        "stranger_cannot_cancel_redeem",
        "A third party cannot cancel the holder’s request.",
      ],
      [
        "cancel_redeem_then_request_starts_fresh_delay",
        "Submitting a new request after cancellation starts a fresh delay.",
      ],
    ],
  },
];

export default function Security() {
  const publicLoans = coveredLoanCount(
    parseLoanEvidence(embeddedLoanEvidence()),
    parseEvidence(embeddedEvidence()),
  ).publicLoans;
  return (
    <>
      <section id="scope">
        <h2>Scope of the tests</h2>
        <p>
          AI agents ran two automated reviews on 19 December 2026. No human
          audit and <strong>no external audit</strong> has been done. The local
          tests run against pinned, unmodified Blend v2 contracts. They cover
          specific scenarios and cannot establish how every market or issuer
          will behave.
        </p>
        <p>
          The cases below pair all 52 attack tests with the behavior they check,
          plus one separate covered-loan repayment test (
          <code>buyer_claim_excludes_deferred_borrower_gated</code>) for GATED
          owed to the borrower. The{" "}
          <a href="/status">testnet record</a> covers an earlier NOTE build and
          only part of the market.
        </p>
      </section>
      <section id="not-claimed">
        <h2>What this page does not claim</h2>
        <p>
          Perihelion does not guarantee an exit price, a return or delivery. A
          buyer commits reserve cash with conditional settlement expenditure and
          recovery; delivery can remain pending until the issuer authorizes the
          recipient and backing conditions permit it. Anyone cannot settle any
          loan immediately: the borrower may call <code>settle</code> at any
          time, while anyone else is eligible once a liquidation auction is
          live, the loan matures, or the loan has no debt left, subject to
          funding and pool state.
        </p>
        <p>
          Liquidation does not eliminate debt. The escrow can close while
          matching debt is assumed by the bidder or residual debt moves to
          Blend’s backstop. Clawback losses do not automatically become shared:
          a loss from an unsynchronized escrow enters the shared rate only after
          that loan’s orphans are synced, while a loss from the cover’s pooled
          GATED lowers the rate immediately. The cover holds pooled GATED in one
          market-wide custody balance.
        </p>
        <p>
          NOTE is not fully SEP-41 event compliant: it implements token
          operations without the standard Stellar token event stream. We do not
          have a regulated issuer integration; we demonstrate an issuer-controlled
          test asset and publish integration assessments. The testnet deployment
          does not match the latest source everywhere: NOTE is the earlier{" "}
          <code>7ced86fc</code> build, the recorded title-escrow artifact{" "}
          <code>c4e8da4c</code> matched the fixture at <code>1d751e1</code>{" "}
          while the current fixture is <code>5d5b2b23</code>, the issuer
          controller ran as <code>b62ff3b0</code>, before the rule that only
          the issuer can lift a freeze (current build{" "}
          <code>6366db103cae721ee8dba3311449142913cffc18cff396f95cfe67ee12c2e522</code>
          ), and cover, covered escrow and governor are not deployed yet. The 26
          December pool&apos;s price feed has 7 decimals and it lists the raw
          shares, so with the frozen contracts it cannot run a covered loan;
          covered loans will run on a new pool with a price feed of at least 14
          decimals.
        </p>
      </section>
      <section id="measured">
        <h2>What local gate experiments measured</h2>
        <p id="experiment_a_frozen_escrow_settlement_and_recovery">
          These are local gate tests against Blend v2’s pinned wasm, not
          testnet results. The matched issuer freeze{" "}
          <code>experiment_a_normal_settlement_matched_direct_and_covered</code>{" "}
          and <code>experiment_a_frozen_escrow_settlement_and_recovery</code>{" "}
          (<code>gates/src/audit.rs</code>) shows both markets settling
          normally to zero debt, with the buyer recovering 149.9995728 USDC and
          1,000 GATED. With the escrow deauthorized on GATED, the borrower
          could still repay the covered loan
          (<code>repay_succeeds_with_escrow_deauthorized</code>). In our
          version of a direct loan (the team’s own escrow, not a plain Blend
          position), an outsider could not close it while the freeze lasted:
          the settle failed and debt stayed <code>Open</code> with 1,000 raw
          GATED in Blend. The covered loan settles to zero debt using
          the buyer’s cash while the issuer’s revocation keeps the 1,000 GATED
          shares reserved in the escrow, and the buyer recovers 149.9995728
          USDC; after authorization is restored, the direct settle and claim
          and the covered buyer claim succeed, ending with 149.9995728 USDC and
          1,000 GATED for the buyer in both.
        </p>
        <p>
          The liquidation timing controls{" "}
          <code>experiment_b_liquidation_timing_controls</code>,{" "}
          <code>experiment_b_insufficient_funding_and_zero_contribution</code>{" "}
          and <code>experiment_b_inactive_pool_waiting_periods</code>{" "}
          (<code>gates/src/audit.rs</code>) leave backstop liability change 0
          for prompt and delayed no-fill settles at 850.0000015 and
          about 850.0004 USDC debt, with buyers receiving 149.9999985 and
          149.9995728 USDC plus 1,000 GATED. After a 99% outside fill, delayed
          settlement carries 429.2502158 USDC debt; the buyer spends 4.2500022
          USDC and receives 995.7499978 USDC plus 10 GATED, the bidder owed
          420.7502115 USDC after settlement, repaid it in full, then redeemed
          990 GATED, and backstop liability changes by +4,250,000,000 dTokens. On the full-reserve loan, zero and
          4,271-stroop top-ups fail <code>TopupTooLow</code> against the
          4,272-stroop (0.0004272 USDC) shortfall, while 4,272 stroops succeeds
          with the buyer spending 850.0000000 USDC and receiving 1,000 GATED. On
          an on-ice or frozen pool, age 300 fails <code>AuctionDecaying</code>{" "}
          and age 500 succeeds with the buyer spending 850.0007111 USDC and
          backstop change 0.
        </p>
        <p>
          The pool is never authorized for GATED and holds 0 raw GATED at every
          checked stage in{" "}
          <code>experiment_c_pool_never_authorized_for_gated</code>{" "}
          (<code>gates/src/audit.rs</code>), with 1,000 GATED moving borrower to
          escrow, escrow to cover and cover to bidder. Matched positions in{" "}
          <code>experiment_d_matched_auction_positions_and_approval_paths</code>{" "}
          (<code>gates/src/audit.rs</code>) are 1,000 tokens each (GATED direct,
          NOTE covered) with 425.0002136 USDC debt and a 100 USDC extra borrow;
          after both bidders repay their entire debt, including the additional
          100 USDC borrow, restricted withdrawal fails before approval in both,
          covered registration before issuer approval fails{" "}
          <code>CoverError::NotAuthorized</code>, direct delivery needs issuer
          authorization only, and covered delivery needs{" "}
          <code>register_redeemer</code> plus withdrawal,{" "}
          <code>request_redeem</code>, the 17,280-ledger delay and{" "}
          <code>complete_redeem</code>. Final bidder GATED is 1,000 in both. The
          direct maturity boundary settles at exact maturity and fails{" "}
          <code>NotSettleable</code> one second earlier{" "}
          (<code>gates/src/gate_cd.rs</code>:{" "}
          <code>stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both</code>
          ). The funded mixed-fill regression{" "}
          <code>funded_mixed_fill_settles_and_reconciles_cash</code>{" "}
          (<code>gates/src/pool_status.rs</code>) asserts zero and{" "}
          <code>shortfall - 1</code> top-ups fail <code>TopupTooLow</code>,
          exact funding succeeds, USDC nets to 0 and GATED is conserved at
          1,000.{" "}
          <code>stranger_settles_zero_debt_with_collateral_left_before_maturity</code>{" "}
          and{" "}
          <code>debt_free_leftover_gated_belongs_to_borrower_after_maturity</code>{" "}
          show that a debt-free loan can settle before maturity and leftover
          GATED is reserved for the borrower.{" "}
          <code>fourteen_decimal_oracle_lets_dust_auction_restart_and_settle</code>{" "}
          shows a new 100% auction after a stale delete settles once it decays.
          {publicLoans > 0
            ? "The four covered loans have run on public testnet."
            : "The public testnet four-loan lifecycle stays pending."}
        </p>
      </section>
      <section id="price">
        <h2>When the price stops</h2>
        <div className="price-pair">
          <PricePanel data={embeddedPricePanel()} />
          <PriceReference />
        </div>
      </section>
      {guarantees.map(({ id, title, tests }) => (
        <section key={id} id={id}>
          <h2>{title}</h2>
          {tests.map(([name, claim]) => (
            <p key={name} id={name}>
              {claim}
              <br />
              <code>{name}</code>
            </p>
          ))}
        </section>
      ))}
      <section id="issuer">
        <h2>Issuer powers</h2>
        <p>
          Holders need issuer approval to receive GATED. The issuer can revoke
          approval or claw tokens back. It approves the cover, each escrow and
          each redeemer. Those powers do not extend to USDC or the loan terms. A
          buyer may wait indefinitely for approval to receive GATED.
        </p>
        <p>
          A clawback from an escrow can reduce the buyer’s recovery. Its effect
          on the shared redemption rate appears when orphaned NOTE joins the
          pool. A clawback from the cover affects the rate immediately. The
          contracts cannot restore confiscated backing.
        </p>
        <p>
          The optional issuer controller lets anyone trigger approval for a
          new registered escrow after the issuer delegates administration.
          Anyone can approve a new registered escrow once. After an issuer
          freeze, only the issuer can lift it, and the loan can still be
          settled. Its testnet run used a stand-in cover and the earlier{" "}
          <code>b62ff3b0</code> build, before that issuer-only rule; the current
          build is{" "}
          <code>6366db103cae721ee8dba3311449142913cffc18cff396f95cfe67ee12c2e522</code>
          . The real cover was tested locally. We have no regulated issuer
          integration, approval or partnership; WisdomTree and Spiko assessments
          are written material, not an integration.
        </p>
      </section>
      <section id="keeper">
        <h2>Keeper responsibilities</h2>
        <p>
          Anyone can perform the keeper’s public calls. The protocol pays no fee
          or reimbursement, and the keeper has only run locally. Without someone
          acting, a loan or redemption can remain pending.
        </p>
        <ul>
          <li>
            Sync orphaned NOTE on open and settled loans. Retry blocked
            transfers after reauthorization. A sync with zero backing can
            proceed without transferring GATED.
          </li>
          <li>
            Settle during a live auction, at maturity, or when the loan has no
            debt left, and cover any required top-up. Delete stale auctions at
            500 ledgers and restart a new 100% auction where configured.
          </li>
          <li>
            Complete ready redemptions for holders. The keeper defers them for
            the cycle if a sync or settlement fails, is skipped or remains
            incomplete. An independent caller can still complete a ready request
            before all losses reach the pool.
          </li>
        </ul>
      </section>
      <section id="limits">
        <h2>Known limits</h2>
        <h3>Direct destruction of NOTE</h3>
        <p>
          The low-severity C02 disclosure concerns <code>burn_from</code> in the
          NOTE build deployed on testnet (<code>7ced86fc</code>). In that build
          a holder or approved spender can destroy that holder’s NOTE outside
          the cover’s redemption process. The holder loses the burned value,
          the matching GATED stays in the cover and other holders’ shares
          remain unchanged. Current source also requires the cover’s minter
          signature, so <code>burn_from</code> is refused unless both the
          minter and the spender authorize it. The tests are{" "}
          <code>burn_from_requires_minter_and_spender</code>{" "}
          (<code>contracts/note/src/props.rs</code>) and{" "}
          <code>note_burn_from_needs_minter_and_cannot_strand_backing</code>{" "}
          (<code>gates/src/attacks.rs</code>).
        </p>
        <p>
          The immutable testnet NOTE predates stricter amount checks. It rejects
          negatives but accepts zero amounts. Current source rejects both for
          transfers, burns and minting. A zero approval still revokes an
          allowance. NOTE’s standard token event stream is not yet complete, so
          downstream indexers must not assume full SEP-41 event compliance.
        </p>
        <h3>Collateral and governance</h3>
        <p>
          A liquidator can borrow other assets against seized NOTE until
          redemption. Its collateral factor starts at 0.90. The governor can
          raise it, change the supply cap, enable or disable NOTE and adjust
          emissions, but it can only keep or lower the backstop take rate. It
          can only set pool status to active and can only lower minimum
          collateral or raise the maximum position count.
        </p>
        <h3>Backstop and frozen auctions</h3>
        <p>
          Anyone can move the pool on ice or freeze it if backing falls below
          100% of the backstop threshold or queued withdrawals reach 50%. For
          ordinary exits in those states, the cover fills the whole bid through
          block 200. Blocks 201–499 return <code>AuctionDecaying</code>. From
          block 500 the escrow deletes the stale auction and exits at full debt.
          Qualifying bad-debt fills can have a zero bid from block 400.
          Perihelion does not insure the backstop.
        </p>
        <p>
          On ice or frozen, repayment must wait one ledger after auction
          creation. For a partial auction, separate rounding of the debt and bid
          can require one stroop above the displayed debt. An active pool uses
          the ordinary auction deletion path.
        </p>
        <h3>Title mode</h3>
        <p>
          An open sell offer on Stellar’s exchange can lock shares even while
          the balance looks sufficient. The desk trusts its admin to open
          escrows and deliver. It excludes the asset issuer and current asset
          contract admin from underwriting. The recorded testnet run predates
          these checks and used the historical title-escrow artifact{" "}
          <code>c4e8da4c</code> (fixture at <code>1d751e1</code>); the current
          fixture is <code>5d5b2b23</code>.
        </p>
        <p>
          Failed deliveries can exceed simulation estimates. The testnet run
          added 4,096 write bytes and 1,000,000 stroops of resource fee per
          delivery. No loan flow uses the title escrow’s payment method.
        </p>
      </section>
      <section id="mocks">
        <h2>What is mocked</h2>
        <p>
          The team controls issuer keys, oracle prices, lenders, buyers,
          borrowers and auction bidders. Test tokens have no real value. Testnet
          backstop funding combined 26 faucet claims across accounts, outside
          the intended use of Blend’s faucet.
        </p>
        <p>
          Most local calls use simulated authorization. Targeted tests for
          settlement, repayment, redemption requests and pooling check the
          authorization tree with only the caller’s signature mocked. Redemption
          completion runs without authorization entries.
        </p>
      </section>
    </>
  );
}
