import { FlowPicture } from "../components/FlowPicture";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import { drillHere, practiceAppHere } from "../lib/practice-app";

export default function How({
  loanEvidence = embeddedLoanEvidence(),
  app = practiceAppHere,
  drill = drillHere,
}: {
  loanEvidence?: unknown;
  app?: boolean;
  drill?: boolean;
}) {
  const frozenLoanIsPublic =
    parseLoanEvidence(loanEvidence).evidence?.network === "testnet";
  return (
    <>
      <section id="flow">
        <h2>The five parties</h2>
        <FlowPicture />
        <p>
          Each loan has its own escrow. It holds the buyer&apos;s USDC reserve
          and the borrower&apos;s restricted shares. Blend accepts a receipt for
          those shares as collateral, and the shares stay outside the lending
          pool.
        </p>
      </section>
      <section id="steps">
        <h2>Six steps</h2>
        <ol>
          <li>
            <strong>The buyer locks cash.</strong> One escrow per loan. Until the
            borrower draws, only the buyer can cancel.
          </li>
          <li>
            <strong>The borrower draws.</strong> The shares go into the escrow,
            Blend gets a receipt and lends USDC.
          </li>
          <li>
            <strong>The borrower repays.</strong> The buyer gets the cash back
            and the borrower gets the shares.
          </li>
          <li>
            <strong>Or someone closes it.</strong> When the loan is due or in
            liquidation, anyone can close it from the locked cash. A freeze alone
            does not close it.
          </li>
          <li>
            <strong>The buyer collects.</strong> The unused cash and the shares,
            once the issuer allows the transfer.
          </li>
          <li>
            <strong>If a bidder won the auction,</strong> the bidder needs the
            issuer&apos;s approval and waits about a day for the shares.
          </li>
        </ol>
        <p className="steps-note">
          {frozenLoanIsPublic ? (
            <>
              On Stellar testnet the issuer froze the shares of one loan, and it
              still closed. <a href="/app?loan=frozen">See every step</a>
            </>
          ) : (
            <>
              In a local test the issuer froze the shares of one loan, and it
              still closed. <a href="/security#measured">See the test</a>
            </>
          )}
        </p>
      </section>
      {app ? (
        <section id="yourself">
          <h2>Do it yourself</h2>
          <p>
            On Stellar testnet, with free test money. Our program plays whoever
            is missing.
          </p>
          <ul>
            <li>
              <a href="/app">Borrow</a>, freeze the shares and let the locked
              cash pay, or repay and get the shares back.
            </li>
            <li>
              <a href="/app?tab=back">Be the buyer</a>: lock cash, cancel before
              the loan opens, or collect after it ends. Loans past due are there
              too, for anyone to close.
            </li>
            <li>
              <a href="/app?tab=issuer">Play the issuer</a>: freeze a
              loan&apos;s shares, lift the freeze or take them back.
            </li>
            {drill ? (
              <li>
                <a href="/app?tab=drill">Cut or stop the price</a> of a test
                loan&apos;s shares, start Blend&apos;s auction and close the loan.
              </li>
            ) : null}
            <li>
              <a href="/app?tab=lend">Lend</a> to the pool and take the money
              out.
            </li>
          </ul>
          <p>
            Bidding in an auction and exchanging a won receipt for shares, step
            six, are not in the app. Both ran on testnet:{" "}
            <a href="/app?loan=liquidated">the bid</a> and{" "}
            <a href="/status">the exchange</a>.
          </p>
        </section>
      ) : null}
      <section id="lifecycle">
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
      </section>
      <section id="issuer">
        <h2>What the issuer controls</h2>
        <p>
          The issuer approves the cover once, each new escrow and each redeemer.
          Only the issuer can revoke share approval or take shares back. If the
          issuer takes the shares back, the buyer loses the cash used to repay
          the lender, not all it locked, and gets the rest back. The fee is paid
          for taking the risk and does not cover the loss. A take-back can
          reduce the payout for every holder in the shared pool
          once the loss reaches the pool. The issuer cannot move the
          loan&apos;s USDC or rewrite its terms. We use a test asset whose issuer
          we control. No real issuer has joined.
          {app
            ? " In the app either side of a loan may give the issuer's order on it. A real issuer decides alone."
            : null}{" "}
          The core loan pays no fee; the paid buyer uses a separate contract. See{" "}
          <a href="/security">security guarantees and limits</a>.
        </p>
      </section>
      <section id="rules">
        <h2>Exact rules</h2>
        <details className="fold">
          <summary>Ledgers, top-ups and left-over receipts</summary>
          <h3 id="fund">Fund the reserve</h3>
          <p>
            The buyer and borrower both approve opening the loan, with a reserve
            amount and a maturity date. The cover checks that the issuer allows
            it to hold the shares, that the pool governor protects the right
            receipt and cash assets, and that nobody can borrow the receipt token.
          </p>
          <p>
            The cover creates an escrow and registers it for the receipt token.
            The escrow takes the reserve from the buyer. While the loan is{" "}
            <strong>Funded</strong>, only the buyer can cancel it. Cancelling
            returns the reserve and permanently closes the loan.
          </p>
          <h3 id="borrow">Borrow USDC</h3>
          <p>
            Once the issuer authorises this escrow, the borrower deposits the
            shares and opens the loan. The buyer must also sign the exact
            collateral and draw amounts, and a loan at or past maturity cannot be
            opened. The cover issues one receipt for each share deposited. In one
            transaction the escrow supplies the receipt to Blend and borrows USDC
            for the borrower, up to the reserve.
          </p>
          <h3 id="repay">Repay the debt</h3>
          <p>
            Only the borrower can repay, and the amount must cover the current
            Blend debt. The escrow refunds any excess, clears an auction if
            needed and destroys only the receipt it withdraws. The buyer gets the
            full reserve back. The borrower gets the shares left after setting
            aside backing for receipts taken in a liquidation. That full return
            of shares assumes there has been no earlier partial liquidation and
            the issuer allows the transfer. If either transfer fails, the loan
            still closes and the buyer or borrower can retry the claim.
          </p>
          <h3 id="liquidation">Fill a liquidation auction</h3>
          <p>
            If the loan becomes unhealthy, anyone can fill a Blend liquidation
            auction after its delay. The liquidator takes on debt and receives a
            collateral position in Blend. This requires no issuer approval.
            Withdrawing the underlying receipt requires registration with the
            issuer. A fill can leave the loan open; the receipt that moved to the
            liquidator still has a claim on shares in the escrow, called a
            left-over receipt. A late auction fill can leave a loss with
            Blend&apos;s backstop.
          </p>
          <h3 id="settle">Settle and claim</h3>
          <p>
            The borrower can close the loan at any time while it is open. Anyone
            else can close it once a liquidation auction is live, the loan
            matures, or the loan has no debt left. The loan closes from the cash
            when it is due or in liquidation, not at the moment of the freeze.
            The caller signs a maximum top-up. The contract checks the expected
            shortfall against that limit first, pulls the whole max top-up once,
            and refunds the unused part after the call. The caller has no legal
            right to be reimbursed.
          </p>
          <p>
            Normally the escrow uses the buyer&apos;s reserve and any top-up to
            clear the debt, closes the auction and destroys the receipt it
            recovers. After a partial liquidation, the buyer&apos;s cash is capped
            at the lower of the reserve and the reserve multiplied by the share
            of collateral kept. If the remaining auction covers all remaining
            collateral, the debt exceeds that share and the auction is at least
            200 ledgers old, the cover can fill the discounted bid. Matching debt
            moves to the bidder and residual debt can move to Blend&apos;s
            backstop. After a debt-free close, any shares left above left-over
            receipt backing are reserved for the borrower, not paid to the buyer.
          </p>
          <p>
            For ordinary exits with a live auction, on a pool that has stopped new
            loans or is frozen,
            the cover can fill at the whole bid up to ledger 200. From ledger 201
            to 499 the exit waits while the auction is decaying. From ledger 500
            the escrow deletes the stale auction and exits at the full debt. A
            qualifying bad-debt fill needs the auction to be at least 200 ledgers
            old and can have a zero bid from elapsed ledger 400. Once the loan is{" "}
            <strong>Settled</strong>, only the buyer can claim unused USDC and the
            shares left after borrower and receipt reservations. See the{" "}
            <a href="/economics">worked examples</a>.
          </p>
          <h3 id="sync">Sync left-over receipts</h3>
          <p>
            Anyone can synchronise left-over receipts while a loan is Open or
            Settled. The escrow compares receipts still outstanding with the
            collateral still in Blend. It adds the difference and its available
            share backing to the cover&apos;s shared redemption pool, after
            setting aside any shares owed to the borrower. Repayment and
            settlement also try this step. If issuer restrictions block a
            transfer, the escrow keeps the backing reserved and anyone can retry
            once the issuer restores approval. A loss from a clawback on an
            unsynchronised escrow enters the shared rate only after that
            loan&apos;s left-over receipts are synced; a loss from shares already
            in the cover&apos;s pool lowers the rate immediately.
          </p>
          <h3 id="redeem">Redeem a receipt for shares</h3>
          <p>
            The issuer authorises the liquidator to hold shares. The liquidator
            registers as a redeemer and can withdraw receipts once the position
            meets Blend&apos;s requirements. Only the holder can request a payout:
            this destroys their receipts immediately and reserves the same amount
            against pooled receipts. The holder sets a minimum payout and can
            have one request pending. After 17,280 ledgers, about 24 hours, anyone
            can complete a request and the authorised holder receives their share
            of available pooled shares at completion, rounded down. A zero payout
            or one below the minimum leaves the request pending. Only the holder
            can cancel a request to recover the destroyed receipts and free the
            reservation.
          </p>
        </details>
      </section>
    </>
  );
}
