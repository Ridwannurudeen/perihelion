import { embeddedEvidence, parseEvidence } from "../lib/evidence";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import { coveredLoanCount } from "../lib/loan-count";

const outcomes = [
  ["Cancel before opening", "1,000", "0"],
  ["Borrower repays in full", "1,000", "0"],
  ["Borrower settles at 850 USDC debt", "150", "1,000"],
  ["Stranger settles at 850 USDC debt", "150", "1,000"],
  ["Borrower settles at 1,040 USDC debt", "0", "1,000"],
  ["Full liquidation leaves escrow debt at zero", "1,000", "0"],
];

export default function Economics() {
  const publicLoans = coveredLoanCount(
    parseLoanEvidence(embeddedLoanEvidence()),
    parseEvidence(embeddedEvidence()),
  ).publicLoans;
  return (
    <>
      <section id="outcomes">
        <h2>Where the reserve goes</h2>
        <p>
          A buyer locks 1,000 USDC. The borrower deposits 1,000 GATED and
          borrows 850 USDC against 1,000 NOTE on Blend. Here’s what the buyer
          gets back in each scenario, assuming no issuer clawback.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Exit</th>
              <th scope="col">USDC back</th>
              <th scope="col">GATED received</th>
            </tr>
          </thead>
          <tbody>
            {outcomes.map(([exit, cash, gated]) => (
              <tr key={exit}>
                <th scope="row">{exit}</th>
                <td>{cash}</td>
                <td>{gated}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          At the mock price of 0.90 USDC, 1,000 GATED is valued at 900 USDC.
          Spending 850 USDC leaves a <strong>50 USDC paper gain</strong>{" "}
          before risk, expenses and the borrower’s choice to repay. Spending
          the full reserve instead leaves a 100 USDC paper loss. Both examples
          exclude the cost of tying up capital, and the actual sale price could
          differ. A stranger who settles the 850 USDC debt spends nothing; the
          buyer’s reserve pays the 850 USDC.
        </p>
      </section>
      <section id="interest">
        <h2>Who pays the interest?</h2>
        <p>
          Interest goes to Blend’s USDC suppliers. The buyer’s reserve stays
          idle in a separate escrow. Each loan needs its own reserve at least as
          large as the principal. Perihelion’s covered-loan contracts charge no
          fee and pay the buyer no yield; the experimental quote contract below
          adds a premium paid by the borrower.
        </p>
        <p>
          On repayment, the borrower pays the debt including interest. On
          ordinary settlement without a liquidation, the reserve pays up to its
          full balance. The person closing the loan pays any shortfall and has
          no legal right to be reimbursed. In the 1,040 USDC example, that
          person contributes 40 USDC.
        </p>
        <p>
          On the ordinary settlement path, with no discounted cover purchase,
          the buyer’s share after a partial liquidation is capped at the lower
          of the reserve and the reserve multiplied by the share of collateral
          kept. With a 1,000 USDC reserve, 600 USDC debt and half the collateral
          remaining, the buyer’s reserve pays at most 500 USDC and the caller
          must provide the other 100 USDC. When a qualifying discounted purchase
          runs, the caller’s shortfall is calculated against the cover’s actual
          auction bid instead: a 425 USDC bid against a 500 USDC buyer share
          needs no top-up. The auction must be at least 200 ledgers old and its
          lot must be all the remaining NOTE. The caller signs a maximum
          top-up; the contract checks the expected shortfall against it, pulls
          the whole max top-up once and refunds the unused part after the call.
          If the shortfall exceeds that maximum, settlement fails. Only the
          buyer can cancel before the borrower draws funds. After that, anyone
          can settle once a liquidation auction is live, the loan matures, or
          the loan has no debt left. After a debt-free settlement, leftover
          GATED above orphaned NOTE backing is reserved for the borrower, not
          the buyer. The reserve can stay locked until someone covers the
          difference or the borrower repays.
        </p>
      </section>
      <section id="quoted-reserve">
        <h2>Quoted reserve (experimental)</h2>
        <p>
          A separate contract, the quoted reserve, is an experimental
          local-only contract in this checkout and is not part of the planned
          testnet loans. It has no testnet or mainnet deployment. It holds a
          reserve provider’s USDC and lets a quoted borrower draw it in one
          atomic call that opens the covered loan and then pays a stated
          premium from the borrower to the provider. The premium is paid only
          if the draw succeeds, and the whole reserve stays in the loan’s
          escrow.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Measured local gate terms</th>
              <th scope="col">USDC</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Reserve committed</th>
              <td>1,000</td>
            </tr>
            <tr>
              <th scope="row">Loan drawn</th>
              <td>850</td>
            </tr>
            <tr>
              <th scope="row">Premium (2.00% of loan, 1.70% of reserve)</th>
              <td>17</td>
            </tr>
            <tr>
              <th scope="row">Net proceeds to borrower on draw</th>
              <td>833</td>
            </tr>
            <tr>
              <th scope="row">Provider cash after repayment and release</th>
              <td>1,017</td>
            </tr>
          </tbody>
        </table>
        <p>
          Local tests prove this with mocked signatures. No testnet or mainnet
          transactions were sent. On settlement, the release call claims only
          what the frozen escrow entitles its buyer to and forwards the quote’s
          cash and GATED to the provider. The 1.70% is the gross return on
          committed reserve for the tested repayment outcome, an immediate
          repayment with no elapsed time; it is not an annual or 30-day yield.
          A 30-day opportunity cost of 4.1095890 USDC at 5% annual is
          illustrative arithmetic, and the 17 USDC premium covers it 4.14×.
        </p>
      </section>
      <section id="liquidation">
        <h2>After a partial liquidation</h2>
        <p>
          The liquidator takes a NOTE position and matching debt. The GATED
          backing those receipts goes to a shared redemption pool held by the
          cover. The buyer’s spending limit falls in proportion to the NOTE
          collateral left in escrow. A liquidation fill does not eliminate
          debt: it moves matching debt to the bidder, and residual debt can move
          to Blend’s backstop.
        </p>
        <p>
          In one test, a buyer reserves 850 USDC against 1,000 GATED. A
          liquidator takes 1% of the collateral at elapsed auction ledger 200.
          The remaining debt exceeds the buyer’s share, and the auction covers
          all the remaining collateral.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Settlement calculation</th>
              <th scope="col">USDC</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Remaining debt</th>
              <td>850.5785685</td>
            </tr>
            <tr>
              <th scope="row">Buyer pays 99% of 850</th>
              <td>841.5</td>
            </tr>
            <tr>
              <th scope="row">Caller pays the difference</th>
              <td>9.0785685</td>
            </tr>
            <tr>
              <th scope="row">Caller’s starting balance</th>
              <td>10</td>
            </tr>
            <tr>
              <th scope="row">Caller’s balance left</th>
              <td>0.9214315</td>
            </tr>
            <tr>
              <th scope="row">Cash returned to buyer</th>
              <td>8.5</td>
            </tr>
          </tbody>
        </table>
        <p>
          The buyer also receives 990 GATED. When the auction bid decays, the
          cover can fill the remaining lot for less than the outstanding debt.
          Blend’s backstop carries the residual debt as debt accounting units,
          not as a realised cash loss. In a separate test with a 1,000 USDC
          reserve and 99% already filled at 299 elapsed auction ledgers (300
          ledgers after creation), the buyer pays 4.2925022 USDC for 10 GATED;
          the backstop carries 4,207,500,000 debt units, about 420.7502 USDC
          equivalent at the test’s conversion. From elapsed ledger 400 the bid
          reaches zero.
        </p>
      </section>
      <section id="measured">
        <h2>Measured local experiments</h2>
        <p>
          These are local test results against Blend’s fixed contract code, not
          testnet results. In a matched issuer freeze, the borrower could still
          repay the covered loan after the issuer revoked the escrow’s share
          approval. In our version of a direct loan (our own escrow, not a
          plain Blend position), an outsider could not close it while the
          freeze lasted: the close failed and the debt stayed open with 1,000
          GATED in Blend. The covered loan closed to zero debt using the buyer’s
          cash while the issuer’s revocation kept the 1,000 GATED shares
          reserved in the escrow, and the buyer recovered 149.9995728 USDC.
          Once approval was restored, both loans paid out 149.9995728 USDC and
          1,000 GATED to the buyer.
        </p>
        <p>
          In the liquidity timing tests, a prompt or delayed close with no
          auction fill left no new backstop liability. Debt was 850.0000015 and
          about 850.0004 USDC, with buyers receiving 149.9999985 and
          149.9995728 USDC plus 1,000 GATED. After a 99% outside fill, a delayed
          close carried 429.2502158 USDC debt; the buyer spent 4.2500022 USDC
          and received 995.7499978 USDC plus 10 GATED, the bidder owed
          420.7502115 USDC after settlement, repaid it in full, then redeemed
          990 GATED, and the backstop liability rose by 4,250,000,000 debt
          units. On the full-reserve loan, zero and 4,271-stroop top-ups failed
          against the 4,272-stroop (0.0004272 USDC) shortfall, while 4,272
          stroops succeeded with the buyer spending 850.0000000 USDC and
          receiving 1,000 GATED. On an on-ice or frozen pool, age 300 failed and
          age 500 succeeded with the buyer spending 850.0007111 USDC and no
          backstop change. A debt-free loan can settle before maturity, leftover
          GATED is reserved for the borrower, and a new full auction after a
          stale settlement settles once it decays.
        </p>
        <p>
          The pool is never approved to hold GATED and holds 0 raw GATED at
          every checked stage, with 1,000 GATED moving from borrower to escrow,
          escrow to cover and cover to bidder. In a matched auction test, both
          bidders held 1,000 tokens each (GATED direct, NOTE covered) with
          425.0002136 USDC debt and an extra 100 USDC borrow. After both repaid
          all debt, including the extra 100 USDC, restricted withdrawal failed
          before approval in both. Covered registration failed before issuer
          approval; direct delivery needed only issuer approval, and covered
          delivery also needed registration, withdrawal, a request, the
          17,280-ledger delay and completion. Final bidder GATED was 1,000 in
          both. The direct loan settles at exact maturity and fails one second
          earlier. A mixed-fill test checked that zero and one-stroop-short
          top-ups fail, exact funding succeeds, USDC nets to 0 and GATED is
          conserved at 1,000. A 14-decimal price feed allowed a new 100% auction
          after a stale auction was deleted.{" "}
          {publicLoans > 0
            ? "The four covered loans have run on public testnet."
            : "The public testnet four-loan lifecycle stays pending."}
        </p>
      </section>
      <section id="issuer-risk">
        <h2>Who bears a clawback?</h2>
        <p>
          If the issuer takes all the GATED from one escrow before the buyer
          claims it, the buyer gets only the unused cash. Other loans keep their
          own reserves. There is no insurance fund.
        </p>
        <p>
          Holders of NOTE seized in liquidations share losses on pooled backing.
          If two liquidations put 2,000 NOTE against 2,000 GATED and the issuer
          takes back 1,000 GATED, each 1,000 NOTE claim pays 500 GATED. The
          contract calculates the rate at completion, so a loss recorded during
          the redemption delay can reduce the payout. A loss from an
          unsynchronised escrow enters the shared rate only after that loan’s
          orphaned receipts are synced; a loss from shares already in the
          cover’s pooled GATED lowers the rate immediately. A payout estimate is
          not a guarantee: the final payment depends on synchronised backing,
          the available GATED balance and the holder’s minimum.
        </p>
        <p>
          Revoking approval has a different effect. A buyer can still collect
          unused USDC and retry the share claim once the issuer restores
          approval. A failed USDC refund on repayment also stays in escrow for a
          later claim. See the{" "}
          <a href="/security">contract guarantees and limits</a>.
        </p>
      </section>
    </>
  );
}
