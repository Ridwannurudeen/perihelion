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
          Each loan has its own escrow, a separate account that holds the
          buyer’s USDC reserve and the borrower’s restricted shares. Blend
          accepts a receipt for those shares as collateral. The shares
          themselves stay outside the lending pool.
        </p>
      </section>
      <section id="fund">
        <h2>Fund the reserve</h2>
        <p>
          The buyer and borrower both approve opening the loan, with a reserve
          amount and a maturity date. The cover contract checks that the issuer
          allows it to hold the shares, that the pool governor protects the
          right receipt and cash assets, and that nobody can borrow the receipt
          token.
        </p>
        <p>
          The cover creates a new escrow and registers it to hold the receipt
          token. The escrow takes the reserve from the buyer. While the loan is{" "}
          <strong>Funded</strong>, only the buyer can cancel it. Cancelling
          returns the reserve and permanently closes the loan.
        </p>
      </section>
      <section id="borrow">
        <h2>Borrow USDC</h2>
        <p>
          Once the issuer authorises this escrow, the borrower deposits the
          shares and opens the loan. The buyer must also sign the exact
          collateral and draw amounts, and a loan at or past maturity cannot be
          opened. The escrow checks again that the receipt token cannot be
          borrowed. The cover issues one receipt for each share deposited.
        </p>
        <p>
          In one transaction the escrow supplies the receipt to Blend and
          borrows USDC for the borrower, up to the reserve. The loan is now{" "}
          <strong>Open</strong>.
        </p>
      </section>
      <section id="repay">
        <h2>Repay the debt</h2>
        <p>
          Only the borrower can repay, and the amount must cover the current
          Blend debt. The escrow refunds any excess, clears an auction if needed
          and destroys only the receipt it withdraws.
        </p>
        <p>
          The buyer gets the full reserve back. The borrower gets the shares
          left after setting aside backing for receipts taken in a liquidation.
          That full return of shares assumes there has been no earlier partial
          liquidation and the issuer allows the transfer. If either transfer
          fails, the loan still closes. The buyer can retry the cash claim and
          the borrower can retry the share withdrawal.
        </p>
      </section>
      <section id="liquidation">
        <h2>Fill a liquidation auction</h2>
        <p>
          If the loan becomes unhealthy, anyone can fill a Blend liquidation
          auction after its delay. The liquidator takes on debt and receives a
          collateral position in Blend. This requires no issuer approval.
          Withdrawing the underlying receipt requires registration with the
          issuer.
        </p>
        <p>
          A fill can leave the loan open. The receipt that moved to the
          liquidator still has a claim on shares in the escrow. The contracts
          call this an orphaned receipt.
        </p>
      </section>
      <section id="settle">
        <h2>Settle and claim</h2>
        <p>
          The borrower can close the loan at any time while it is open. Anyone
          else can close it once a liquidation auction is live, the loan
          matures, or the loan has no debt left. The caller signs a maximum
          top-up. The contract checks the expected shortfall against that limit
          first, pulls the whole max top-up once, and refunds the unused part
          after the call. The caller has no legal right to be reimbursed.
        </p>
        <p>
          Normally, the escrow uses the buyer’s reserve and any top-up to clear
          the debt, closes the auction and destroys the receipt it recovers.
          After a partial liquidation, the buyer’s cash is capped at the lower
          of the reserve and the reserve multiplied by the share of collateral
          kept. If the remaining auction covers all remaining collateral, the
          debt exceeds that share and the auction is at least 200 ledgers old,
          the cover can fill the discounted bid. Blend moves residual debt to
          its backstop. A liquidation fill does not eliminate the debt: matching
          debt moves to the bidder and residual debt can move to the backstop.
          After a debt-free close, any shares left above orphaned receipt
          backing are reserved for the borrower, not paid to the buyer.
        </p>
        <p>
          For ordinary exits on an on-ice or frozen pool with a live auction,
          the cover can fill at the whole bid up to ledger 200. From ledger 201
          to 499 the exit waits while the auction is decaying. From ledger 500
          the escrow deletes the stale auction and exits at the full debt. On an
          active pool the normal auction deletion path applies. A qualifying
          bad-debt fill needs the auction to be at least 200 ledgers old and
          can have a zero bid from elapsed ledger 400.
        </p>
        <p>
          Once the loan is <strong>Settled</strong>, only the buyer can claim
          unused USDC and the shares left after borrower and orphan
          reservations. The buyer can retry blocked transfers later. See the{" "}
          <a href="/economics">worked examples</a>.
        </p>
      </section>
      <section id="sync">
        <h2>Sync orphaned receipts</h2>
        <p>
          Anyone can synchronise orphaned receipts while a loan is Open or
          Settled. The escrow compares receipts still outstanding with the
          collateral still in Blend. It adds the difference and its available
          share backing to the cover’s shared redemption pool. It sets aside any
          shares owed to the borrower first.
        </p>
        <p>
          Repayment and settlement also try this step. If issuer restrictions
          block a transfer, the escrow keeps the backing reserved and reports
          that the sync is blocked. Anyone can retry once the issuer restores
          approval. A loss from a clawback on an unsynchronised escrow enters
          the shared rate only after that loan’s orphaned receipts are synced. A
          loss from shares already in the cover’s pool lowers the rate
          immediately. The cover holds pooled shares in one market-wide custody
          balance, not in separate buckets for each loan.
        </p>
      </section>
      <section id="redeem">
        <h2>Redeem a receipt for shares</h2>
        <h3>Register and withdraw</h3>
        <p>
          The issuer authorises the liquidator to hold shares. The liquidator
          registers as a redeemer and can withdraw receipts once the position
          meets Blend’s requirements.
        </p>
        <h3>Request a payout</h3>
        <p>
          Only the holder can request a payout. This destroys their receipts
          immediately and reserves the same amount against pooled receipts. The
          holder sets a minimum payout and can have one request pending.
        </p>
        <h3>Complete or cancel</h3>
        <p>
          After 17,280 ledgers, about 24 hours, anyone can complete a request.
          The authorised holder receives their share of available pooled shares
          at completion, rounded down. A zero payout or one below the minimum
          leaves the request pending.
        </p>
        <p>
          Only the holder can cancel a request to recover the destroyed
          receipts and free the reservation. A new request restarts the delay.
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
          Only the issuer can revoke share approval or take shares back. A
          take-back can reduce the payout for every holder in the shared pool
          once the loss reaches the pool. The issuer cannot move the loan’s USDC
          or rewrite its terms. Delivery can remain pending until the issuer
          authorises the recipient and backing conditions permit it; no exit
          price, return or payout is guaranteed. We demonstrate an
          issuer-controlled test asset and publish integration assessments, not
          a regulated issuer integration. See{" "}
          <a href="/security">security guarantees and limits</a>.
        </p>
      </section>
    </>
  );
}
