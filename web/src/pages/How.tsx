export default function How() {
  return (
    <>
      <section id="flow">
        <h2>Three states of a loan</h2>
        <svg
          className="lifecycle"
          role="img"
          aria-label="The buyer can cancel a funded loan before it opens. An open loan ends in repayment or settlement. All three exits are final."
          viewBox="0 0 400 156"
          width="100%"
          fill="#201e1b"
          textAnchor="middle"
          fontSize="16"
        >
          <g stroke="#be3516" strokeWidth="1.5" fill="none">
            <g id="paths">
              <path id="draw" pathLength="1" d="M56 77H186l-7-5 7 5-7 5" />
              <path id="close" pathLength="1" d="M214 77H344l-7-5 7 5-7 5" />
              <path id="cancel-start" pathLength="1" d="M42 63Q60 18 164 18" />
              <path
                id="cancel"
                pathLength="1"
                d="M236 18Q340 18 358 63l-8-4 8 4 3-9"
              />
            </g>
            <g className="legs">
              <use href="#draw" />
              <use href="#close" />
              <use href="#cancel-start" />
              <use href="#cancel" />
            </g>
          </g>
          <circle
            cx="42"
            cy="77"
            r="10"
            stroke="#be3516"
            strokeWidth="2"
            fill="none"
          />
          <circle cx="200" cy="77" r="10" fill="#be3516" />
          <ellipse
            cx="200"
            cy="77"
            rx="19"
            ry="6"
            transform="rotate(-35 200 77)"
            fill="none"
            stroke="#201e1b"
          />
          <circle cx="358" cy="77" r="10" />
          <g fill="#96270e">
            <text x="200" y="23">
              Cancel
            </text>
            <text x="121" y="65">
              Borrow
            </text>
            <text x="279" y="65">
              Repay or settle
            </text>
          </g>
          <g fontSize="19" fontWeight="550">
            <text x="42" y="118">
              Funded
            </text>
            <text x="200" y="118">
              Open
            </text>
            <text x="358" y="118">
              Settled
            </text>
          </g>
        </svg>
        <p>
          Each loan has its own escrow. It holds the buyer’s USDC reserve and
          the borrower’s restricted asset, GATED. Blend takes a receipt called
          NOTE as collateral. GATED stays outside the lending pool.
        </p>
      </section>
      <section id="fund">
        <h2>Fund the reserve</h2>
        <p>
          The buyer and borrower both sign <code>cover.open_loan</code> with a
          reserve and maturity date. The cover contract checks that the issuer
          has approved it to hold GATED, that the pool governor guards the
          correct NOTE and cash assets, and that nobody can borrow NOTE.
        </p>
        <p>
          The cover creates a new escrow and registers it to hold NOTE. The
          escrow pulls the reserve from the buyer. While the loan is{" "}
          <strong>Funded</strong>, only the buyer can call <code>cancel</code>.
          That returns the reserve and permanently closes the loan.
        </p>
      </section>
      <section id="borrow">
        <h2>Borrow USDC</h2>
        <p>
          Once the issuer authorizes this escrow, the borrower calls{" "}
          <code>escrow.open</code> and deposits GATED. The escrow checks again
          that NOTE’s borrowing factor is zero. The cover mints one NOTE per
          GATED deposited.
        </p>
        <p>
          In one transaction the escrow supplies NOTE to Blend and borrows USDC
          for the borrower, up to the reserve. The loan is now{" "}
          <strong>Open</strong>.
        </p>
      </section>
      <section id="repay">
        <h2>Repay the debt</h2>
        <p>
          Only the borrower can call <code>repay(max_amount)</code>. The amount
          must cover the current Blend debt. The escrow refunds any excess,
          clears the auction if needed and burns only the NOTE it withdraws.
        </p>
        <p>
          The buyer gets the full reserve back. The borrower gets the GATED left
          after setting aside backing for NOTE taken in a liquidation. If either
          transfer fails, the loan still closes. The buyer can retry with{" "}
          <code>claim</code> and the borrower with <code>withdraw_gated</code>.
        </p>
      </section>
      <section id="liquidation">
        <h2>Fill a liquidation auction</h2>
        <p>
          If the position becomes unhealthy, anyone can fill a Blend liquidation
          auction after its delay. The liquidator takes on debt and receives a
          collateral position in Blend. This requires no issuer approval.
          Withdrawing the underlying NOTE requires registration.
        </p>
        <p>
          A fill can leave the loan open. The NOTE that moved to the
          liquidator’s position still has a claim on GATED in the escrow. The
          contracts call this orphaned NOTE.
        </p>
      </section>
      <section id="settle">
        <h2>Settle and claim</h2>
        <p>
          The borrower can call <code>settle(caller, max_topup)</code> at any
          time while the loan is open. Anyone else can do so only at maturity or
          later, or during a live liquidation auction. The caller signs and pays
          any shortfall up to the limit they set, with no on-chain right to
          reimbursement.
        </p>
        <p>
          Normally, the escrow uses the buyer’s reserve and any top-up to clear
          the debt, closes the auction and burns the NOTE it recovers. After a
          partial fill, the buyer’s cash is capped at{" "}
          <code>min(reserve, reserve × kept ÷ collateral)</code>; if the
          remaining auction covers all remaining collateral and debt exceeds
          that share, the cover can fill the discounted bid. Blend moves
          residual debt to its backstop. A liquidation fill does not eliminate
          the debt: matching debt moves to the bidder and residual debt can move
          to the backstop.
        </p>
        <p>
          For ordinary exits on an on-ice or frozen pool with a live auction, the
          cover can fill at the whole bid up to block 200; elapsed ledgers
          201–499 wait with <code>AuctionDecaying</code>; from 500 the escrow
          deletes the stale auction and exits at the full debt. On an active
          pool the normal auction deletion path applies. A qualifying bad-debt
          fill executes before ordinary auction clearing and can have a zero bid
          from elapsed ledger 400.
        </p>
        <p>
          Once the loan is <strong>Settled</strong>, only the buyer can call{" "}
          <code>claim</code> for unused USDC and the GATED left after borrower
          and orphan reservations. The buyer can retry blocked transfers later.
          See the <a href="/economics">worked examples</a>.
        </p>
      </section>
      <section id="sync">
        <h2>Sync orphaned NOTE</h2>
        <p>
          Anyone can call <code>sync_orphans</code> while a loan is Open or
          Settled. The escrow compares outstanding NOTE with the collateral
          still in Blend. It adds the difference and its available GATED backing
          to the cover’s shared redemption pool. It sets aside any GATED owed to
          the borrower first.
        </p>
        <p>
          Repayment and settlement also attempt this step. If issuer
          restrictions block a transfer, the escrow keeps the backing reserved
          and explicit sync returns <code>SyncBlocked</code>. Anyone can retry
          once the issuer restores approval. A clawback loss from an
          unsynchronized escrow enters the shared rate only after that loan’s
          orphans are synced; a loss from the cover’s pooled GATED lowers the
          rate immediately. The cover holds pooled GATED in one market-wide
          custody balance, not per-loan buckets.
        </p>
      </section>
      <section id="redeem">
        <h2>Redeem NOTE for GATED</h2>
        <h3>Register and withdraw</h3>
        <p>
          The issuer authorizes the liquidator to hold GATED. The liquidator
          signs <code>register_redeemer</code> and can withdraw NOTE once the
          position meets Blend’s requirements.
        </p>
        <h3>Request a payout</h3>
        <p>
          Only the holder can sign <code>request_redeem</code>. This burns their
          NOTE immediately and reserves the same amount against pooled NOTE. The
          holder sets a minimum payout and can have one request pending.
        </p>
        <h3>Complete or cancel</h3>
        <p>
          After 17,280 ledgers anyone can call <code>complete_redeem</code>. The
          authorized holder receives their share of available pooled GATED at
          completion, rounded down. A zero payout or one below the minimum
          leaves the request pending.
        </p>
        <p>
          Only the holder can call <code>cancel_redeem</code> to recover the
          burned NOTE and free the reservation. A new request restarts the
          delay.
        </p>
      </section>
      <section id="measured">
        <h2>What local tests measured</h2>
        <p>
          These are local gate tests against Blend v2’s pinned wasm, not
          testnet results. In the matched issuer-freeze experiment{" "}
          <code>experiment_a_normal_settlement_matched_direct_and_covered</code>{" "}
          and <code>experiment_a_frozen_escrow_settlement_and_recovery</code>{" "}
          (<code>gates/src/audit.rs</code>), both markets normally settle by a
          third party to zero debt, with the buyer recovering 149.9995728 USDC
          and 1,000 GATED. With the escrow deauthorized on GATED, a third party
          cannot settle the directly collateralized loan: 850.0004272 USDC debt
          stays <code>Open</code> with 1,000 raw GATED in Blend. The covered
          loan settles to zero debt while the issuer’s revocation keeps the
          1,000 GATED shares reserved in the escrow, and the buyer recovers
          149.9995728 USDC; after escrow authorization is restored, the direct
          settle and claim and the covered buyer claim succeed, ending with
          149.9995728 USDC and 1,000 GATED for the buyer in both.
        </p>
        <p>
          The liquidation timing controls{" "}
          <code>experiment_b_liquidation_timing_controls</code>,{" "}
          <code>experiment_b_insufficient_funding_and_zero_contribution</code>{" "}
          and <code>experiment_b_inactive_pool_waiting_periods</code>{" "}
          (<code>gates/src/audit.rs</code>) measure prompt and delayed no-fill
          settles at 850.0000015 and 850.0004272 USDC escrow debt with
          backstop liability change 0, and buyers receiving 149.9999985 and
          149.9995728 USDC plus 1,000 GATED. After a 99% outside fill, delayed
          settlement carries 429.2502158 USDC debt; the buyer spends 4.2500022
          USDC and receives 995.7499978 USDC plus 10 GATED, the bidder owed
          420.7502115 USDC after settlement, repaid it in full, then redeemed
          990 GATED, and backstop liability changes by +4,250,000,000 dTokens
          (debt accounting units). On the
          full-reserve loan the 0.0004272 USDC shortfall is 4,272 stroops;
          zero and 4,271-stroop top-ups fail <code>TopupTooLow</code> with no
          state change, and 4,272 stroops succeeds with the buyer spending
          850.0000000 USDC and receiving 1,000 GATED. On an on-ice or frozen
          pool, settle fails <code>AuctionDecaying</code> at age 300 and
          succeeds at age 500 with the buyer spending 850.0007111 USDC and
          backstop liability change 0.
        </p>
        <p>
          The pool is never authorized for GATED and holds 0 raw GATED at every
          checked stage in{" "}
          <code>experiment_c_pool_never_authorized_for_gated</code>{" "}
          (<code>gates/src/audit.rs</code>), on a two-reserve USDC and NOTE
          deployment; 1,000 GATED moves borrower to escrow, escrow to cover and
          cover to bidder. Matched full fills in{" "}
          <code>experiment_d_matched_auction_positions_and_approval_paths</code>{" "}
          (<code>gates/src/audit.rs</code>) give each unapproved bidder a
          1,000-token position (GATED direct, NOTE covered) with 425.0002136
          USDC debt, and each can borrow 100 USDC against it. After both
          bidders repay their entire debt, including the additional 100 USDC
          borrow, restricted withdrawal fails before approval in both; covered
          registration before issuer approval fails{" "}
          <code>CoverError::NotAuthorized</code>. Direct
          delivery needs only issuer authorization; covered delivery also needs{" "}
          <code>register_redeemer</code> and, after withdrawal and{" "}
          <code>request_redeem</code>, the 17,280-ledger delay and{" "}
          <code>complete_redeem</code>. Final bidder GATED is 1,000 in both.
          The direct maturity boundary in{" "}
          <code>stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both</code>{" "}
          (<code>gates/src/gate_cd.rs</code>) settles at exact maturity but
          fails <code>NotSettleable</code> one second earlier. The funded
          mixed-fill regression{" "}
          <code>funded_mixed_fill_settles_and_reconciles_cash</code>{" "}
          (<code>gates/src/pool_status.rs</code>) asserts zero and{" "}
          <code>shortfall - 1</code> top-ups fail <code>TopupTooLow</code>,
          exact caller funding succeeds, USDC nets to 0 across participants and
          GATED is conserved at 1,000. The public testnet two-loan lifecycle
          stays pending.
        </p>
      </section>
      <section id="issuer">
        <h2>What the issuer controls</h2>
        <p>
          The issuer approves the cover once, each new escrow and each redeemer.
          Only the issuer can revoke GATED approval or claw back GATED. A
          clawback can reduce the payout for every holder in the shared pool
          once the loss reaches the pool. The issuer cannot move the loan’s USDC
          or rewrite its terms. Delivery can remain pending until the issuer
          authorizes the recipient and backing conditions permit it; no exit
          price, return or payout is guaranteed. We demonstrate an
          issuer-controlled test asset and publish integration assessments, not
          a regulated issuer integration. See{" "}
          <a href="/security">security guarantees and limits</a>.
        </p>
      </section>
    </>
  );
}
