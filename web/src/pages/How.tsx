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
          <code>escrow.open</code> and deposits GATED. The buyer must also sign
          the exact collateral and draw amounts, and a loan at or past maturity
          cannot be opened. The escrow checks again that NOTE’s borrowing
          factor is zero. The cover mints one NOTE per GATED deposited.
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
          after setting aside backing for NOTE taken in a liquidation. That full
          return of shares assumes there has been no earlier partial liquidation
          and the issuer allows the transfer. If either transfer fails, the loan
          still closes. The buyer can retry with <code>claim</code> and the
          borrower with <code>withdraw_gated</code>.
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
          time while the loan is open. Anyone else can call it once a
          liquidation auction is live, the loan matures, or the loan has no debt
          left. The caller signs a constant <code>max_topup</code>. The
          contract checks the expected shortfall against it first, pulls the
          whole max top-up once, and refunds the unused part after the call; the
          caller has no on-chain right to reimbursement.
        </p>
        <p>
          Normally, the escrow uses the buyer’s reserve and any top-up to clear
          the debt, closes the auction and burns the NOTE it recovers. After a
          partial fill, the buyer’s cash is capped at{" "}
          <code>min(reserve, reserve × kept ÷ collateral)</code>; if the
          remaining auction covers all remaining collateral, the debt exceeds
          that share and the auction is at least 200 ledgers old, the cover can
          fill the discounted bid. Blend moves residual debt to its backstop. A
          liquidation fill does not eliminate the debt: matching debt moves to
          the bidder and residual debt can move to the backstop. After a
          debt-free settlement, any GATED left above orphaned NOTE backing is
          reserved for the borrower, not paid to the buyer.
        </p>
        <p>
          For ordinary exits on an on-ice or frozen pool with a live auction, the
          cover can fill at the whole bid up to block 200; elapsed ledgers
          201–499 wait with <code>AuctionDecaying</code>; from 500 the escrow
          deletes the stale auction and exits at the full debt. On an active
          pool the normal auction deletion path applies. A qualifying bad-debt
          fill needs the auction to be at least 200 ledgers old and can have a
          zero bid from elapsed ledger 400.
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
        <h2>What a local test showed</h2>
        <p>
          In local tests we froze the shares behind two loans during a
          liquidation. In our own direct-loan contract (not a plain Blend
          position), an outsider could not close the loan while the freeze
          lasted. In the covered loan, an outsider could, using the buyer&apos;s
          cash. A separate test shows the covered borrower can still repay
          during a freeze.{" "}
          <a href="/security#measured">See the test</a>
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
