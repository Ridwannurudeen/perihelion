import { useLayoutEffect } from "react";
import { embeddedEvidence, parseEvidence } from "../lib/evidence";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import { embeddedPricePanel } from "../lib/price-panel";
import { coveredLoanCount } from "../lib/loan-count";
import { PricePanel } from "../components/PricePanel";
import { PriceReference } from "../feed/PriceReference";
import { embeddedMarketFile, type MarketFile } from "../lib/market-file";
import { drillHere, practiceAppHere } from "../lib/practice-app";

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
        "A revoked cover cannot block settlement. Backing for left-over NOTE stays reserved until a later sync.",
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
      [
        "stranger_closes_taken_back_loan_when_due_and_other_open_loan_is_untouched",
        "After a clawback from one escrow, a stranger closes that loan from the buyer's cash once it is due. Another open loan is unchanged and repays normally.",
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
      ["dust_note_borrow_fails", "Even a loan of 0.0000001 NOTE fails."],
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
        "The escrow collects a required top-up before filling a bid above its cash. A limit 0.0000001 USDC too low leaves the loan open.",
      ],
    ],
  },
  {
    id: "pooling",
    title: "Shared backing",
    tests: [
      [
        "orphaned_note_redeems_from_shared_pool",
        "An approved, registered holder can redeem left-over NOTE at the shared pool rate.",
      ],
      [
        "redeem_cannot_drain_unsettled_backing",
        "A request cannot draw on backing that has yet to reach the shared pool.",
      ],
      [
        "open_loan_orphans_join_pool_before_settlement",
        "An open loan can pool its left-over NOTE before settlement. After sync, both tested holders share the loss in either redemption order.",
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
        "Anyone may trigger a sync, but only a registered escrow can authorize pooling its left-over NOTE.",
      ],
      [
        "pool_orphans_cap_boundaries_authorized",
        "One unit of left-over NOTE above the escrow’s count is rejected without moving accounting. The exact count is accepted, and an impaired escrow pools its left-over NOTE with zero GATED backing.",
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

const results = [
  [
    "The issuer freezes the shares",
    "The covered loan closed from the buyer's cash. The same call failed on our own direct loan, because it also withdraws the shares. Repaying alone would clear that debt too. But that loan keeps its shares in Blend, so the issuer must approve the pool, and a take-back can fall on another borrower.",
  ],
  [
    "The issuer takes the shares back",
    "The lenders were repaid. The buyer lost the cash used.",
  ],
  ["One loan goes bad", "Other loans kept their own cash and shares."],
  [
    "Shares of a covered loan inside Blend",
    "None, at every step we checked.",
  ],
  ["Late auction", "Unpaid debt can move to Blend's safety fund."],
  [
    "A stranger defaults on purpose in the pool",
    "Blend's safety fund was emptied and the lenders lost money. Covered loans that were already open still closed.",
  ],
] as const;

/** Opens the folded list that holds the test or group named in the address. */
function useOpenLinkedFold(): void {
  useLayoutEffect(() => {
    const open = () => {
      if (!location.hash) return;
      document
        .getElementById(location.hash.slice(1))
        ?.closest("details")
        ?.setAttribute("open", "");
    };
    open();
    window.addEventListener("hashchange", open);
    return () => window.removeEventListener("hashchange", open);
  }, []);
}

export default function Security({
  marketFile = embeddedMarketFile(),
  loanEvidence = embeddedLoanEvidence(),
  app = practiceAppHere,
  drill = drillHere,
}: {
  marketFile?: MarketFile;
  loanEvidence?: unknown;
  app?: boolean;
  drill?: boolean;
}) {
  useOpenLinkedFold();
  const { publicLoans } = coveredLoanCount(
    parseLoanEvidence(loanEvidence),
    parseEvidence(embeddedEvidence()),
  );
  const controllerState =
    marketFile === "fresh.json"
      ? `The current build runs on our testnet market and has approved the real cover.${publicLoans > 0 ? "" : " No covered loan has used it there yet."}`
      : "Its testnet run used a stand-in cover; the real cover was tested locally.";
  return (
    <>
      <section id="measured">
        <h2>What we tested</h2>
        <table>
          <thead>
            <tr>
              <th scope="col">What we tested</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            {results.map(([tested, result]) => (
              <tr key={tested}>
                <th scope="row">{tested}</th>
                <td>{result}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          Local tests against Blend&apos;s own, unchanged contract code: 403 of
          them. Our direct loan is our own contract, not a plain Blend position.
          The borrower of a frozen covered loan can still repay.
        </p>
        {app ? (
          <p>
            You can try these on testnet:{" "}
            <a href="/app?tab=issuer">freeze or take back a loan&apos;s shares</a>
            {drill ? (
              <>
                , or <a href="/app?tab=drill">cut or stop their price</a>
              </>
            ) : null}
            , then close the loan.
          </p>
        ) : null}
        <p className="page-caveats">
          Test assets, a mock price, and our own accounts. No outside audit; AI
          agents reviewed earlier code. <a href="/how-it-works">How the loan works</a>
        </p>
        <details className="fold">
          <summary>Exact amounts and test names</summary>
          <div className="trace-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Local test</th>
                  <th scope="col">Measured result</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Issuer freezes the shares</th>
                  <td>
                    In{" "}
                    <code>experiment_a_normal_settlement_matched_direct_and_covered</code>{" "}
                    and{" "}
                    <code>experiment_a_frozen_escrow_settlement_and_recovery</code>{" "}
                    (<code>gates/src/audit.rs</code>), both markets settle to zero
                    debt and the buyer recovers 149.9995728 USDC and 1,000 GATED.
                    With the escrow deauthorized on GATED, the borrower could
                    still repay the covered loan after the issuer revoked the
                    escrow&apos;s share approval (
                    <code>repay_succeeds_with_escrow_deauthorized</code>). In our
                    direct-loan version (our own escrow, not a plain Blend
                    position), an outsider could not close it while the freeze
                    lasted: the close failed and debt stayed <code>Open</code>{" "}
                    with 1,000 raw GATED in Blend. The covered loan closed from
                    the buyer&apos;s cash while the issuer kept the 1,000 GATED in
                    escrow; after approval was restored, both paid the buyer
                    149.9995728 USDC and 1,000 GATED.
                  </td>
                </tr>
                <tr>
                  <th scope="row">Liquidation timing</th>
                  <td>
                    Prompt or delayed no-fill closes leave backstop liability
                    unchanged. After a 99% outside fill, a delayed settlement
                    carries 429.2502158 USDC debt; the buyer spends 4.2500022 USDC
                    and receives 995.7499978 USDC plus 10 GATED, the bidder owes
                    420.7502115 USDC, repays it and redeems 990 GATED, and
                    backstop liability changes by +4,250,000,000 debt units. On
                    the full-reserve loan, top-ups of 0 and 0.0004271 USDC fail{" "}
                    <code>TopupTooLow</code> against the 0.0004272
                    USDC shortfall, while 0.0004272 USDC succeeds. On a stopped (on-ice) or
                    frozen pool, age 300 fails <code>AuctionDecaying</code> and
                    age 500 succeeds with the buyer spending 850.0007111 USDC and
                    no backstop change.
                  </td>
                </tr>
                <tr>
                  <th scope="row">Shares stay out of Blend</th>
                  <td>
                    The pool is never authorized for GATED and holds 0 raw GATED
                    at every checked stage (
                    <code>experiment_c_pool_never_authorized_for_gated</code>). In{" "}
                    <code>experiment_d_matched_auction_positions_and_approval_paths</code>
                    , both bidders hold 1,000 tokens each, with 425.0002136 USDC
                    debt and an extra 100 USDC borrow. After both repay, restricted
                    withdrawal fails before approval; covered registration fails
                    before issuer approval (<code>CoverError::NotAuthorized</code>
                    ); direct delivery needs only issuer approval, and covered
                    delivery needs registration, withdrawal, a request, the
                    17,280-ledger delay and completion. Final bidder GATED is
                    1,000 in both.
                  </td>
                </tr>
                <tr>
                  <th scope="row">Maturity and leftovers</th>
                  <td>
                    The direct loan settles at exact maturity and fails{" "}
                    <code>NotSettleable</code> one second earlier (
                    <code>stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both</code>
                    ). A debt-free loan can settle before maturity and leftover
                    GATED is reserved for the borrower (
                    <code>stranger_settles_zero_debt_with_collateral_left_before_maturity</code>
                    ,{" "}
                    <code>debt_free_leftover_gated_belongs_to_borrower_after_maturity</code>
                    ).
                  </td>
                </tr>
                <tr>
                  <th scope="row">Mixed fill and funding</th>
                  <td>
                    <code>funded_mixed_fill_settles_and_reconciles_cash</code> (
                    <code>gates/src/pool_status.rs</code>) shows zero and{" "}
                    <code>shortfall - 1</code> top-ups fail{" "}
                    <code>TopupTooLow</code>, exact funding succeeds, USDC nets to
                    0 and GATED is conserved at 1,000.
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </details>
      </section>
      <section id="price">
        <h2>When the price stops</h2>
        <PricePanel data={embeddedPricePanel()} />
        <details className="fold">
          <summary>A live reference price our loans do not use</summary>
          <PriceReference />
        </details>
      </section>
      <section id="limits">
        <h2>Known limits</h2>
        <h3>A planned default in the shared pool</h3>
        <p>
          A stranger can borrow USDC against their own USDC deposit, let
          interest make the position liquidatable and, if nobody else bids in
          time, take the deposit back without the debt. In a local test, 2,000
          USDC was enough to empty the backstop and take 18% of the lenders&apos;
          money. Covered loans that were already open still closed, and the
          buyer paid only its own loan&apos;s debt, but new covered loans
          stopped, and Blend refused a new deposit into the emptied backstop. A
          bid at auction ledger 200 prevented the default; our keeper does not
          make such bids. The tests are in{" "}
          <code>gates/src/pool_default.rs</code>.
        </p>
        <h3>Backstop and frozen auctions</h3>
        <p>
          Anyone can stop new loans on the pool or freeze it if backing falls below
          100% of the backstop threshold or queued withdrawals reach 50%. A late
          auction fill can leave a loss with Blend&apos;s backstop. Perihelion
          does not insure the backstop. In either state, repayment must wait one
          ledger after auction creation; separate rounding of the debt and bid
          can require 0.0000001 USDC above the displayed debt.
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
      </section>
      <section id="issuer">
        <h2>Issuer powers</h2>
        <p>
          Holders need issuer approval to receive GATED. The issuer can revoke
          approval or claw shares back. It approves the cover, each escrow and
          each redeemer. Those powers do not extend to USDC or the loan terms.
          A buyer may wait indefinitely for approval to receive GATED. If the
          issuer takes the shares back, the buyer loses the cash used to repay
          the lender, not all it locked, and gets the rest back. The fee is paid
          for taking the risk and does not cover the loss. The
          optional issuer controller lets anyone
          trigger approval for a new registered escrow once after the issuer
          delegates administration.
          After an issuer freeze, only the issuer can lift it, and the loan can
          still be settled. {controllerState} We have no regulated issuer integration,
          approval or partnership; WisdomTree and Spiko assessments are written
          material, not an integration.
        </p>
        <p>
          A clawback from an escrow can reduce the buyer&apos;s recovery. Its
          effect on the shared redemption rate appears when left-over NOTE joins
          the pool. A clawback from the cover affects the rate immediately. The
          contracts cannot restore confiscated backing.
        </p>
      </section>
      <section id="keeper">
        <h2>Keeper responsibilities</h2>
        <p>
          Anyone can perform the keeper&apos;s public calls. Anyone can settle
          once a liquidation auction is live, the loan matures, or the loan has
          no debt left. The protocol pays no fee or reimbursement. Without someone acting, a loan or
          redemption can remain pending. The keeper only looks at covered loans,
          so it does not protect the pool&apos;s lenders from a{" "}
          <a href="#limits">planned default</a>.
        </p>
        <p>
          Our keeper has run locally and closed one public loan on testnet,
          35 seconds after its due time (
          <a href="https://stellar.expert/explorer/testnet/tx/10d5d8ef91d4a123d50b98b2c4ff0a639302d08ec619a9162d6c94f68dd80bc9">transaction</a>,{" "}
          <a href="https://stellar.expert/explorer/testnet/account/GBCT6OSSXM26ZDO7WYF7D5FHUDLZRDGAYL52YWY6LS5P53Q47KHC7PGB">account</a>
          ). The chain proves which key signed, not that nobody pressed anything.
        </p>
        <p>
          Anyone can also complete a ready redemption before all losses reach
          the shared pool. <a href="/docs#keeper">What our keeper does</a>
        </p>
      </section>
      <section id="tests">
        <h2>Every attack test by name</h2>
        {guarantees.map(({ id, title, tests }) => (
          <details className="fold" key={id} id={id}>
            <summary>
              {title}: {tests.length} tests
            </summary>
            {tests.map(([name, claim]) => (
              <p key={name} id={name}>
                {claim}
                <br />
                <code>{name}</code>
              </p>
            ))}
          </details>
        ))}
      </section>
      <section id="mocks">
        <h2>What is mocked</h2>
        <p>
          In our tests and recorded loans the team controls issuer keys, oracle
          prices, lenders, buyers, borrowers and auction bidders. Most local calls use simulated
          authorization. Targeted tests for settlement, repayment, redemption
          requests and pooling check the authorization tree with only the
          caller&apos;s signature mocked. Redemption completion runs without
          authorization entries.
        </p>
        {app ? (
          <p>
            In the app the money, the shares and the price are ours too, and our
            program plays whoever is missing. Either side of a loan may give the
            issuer&apos;s order on it.
            {drill
              ? " A lowered or stopped price holds only inside that loan's own transactions."
              : null}{" "}
            The accounts that made the test assets can still sign.
          </p>
        ) : null}
      </section>
    </>
  );
}
