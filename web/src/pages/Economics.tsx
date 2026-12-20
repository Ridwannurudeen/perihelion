const outcomes = [
  ["Cancel before opening", "1,000", "0"],
  ["Borrower repays in full", "1,000", "0"],
  ["Borrower settles at 850 USDC debt", "150", "1,000"],
  ["Stranger settles at 850 USDC debt", "150", "1,000"],
  ["Borrower settles at 1,040 USDC debt", "0", "1,000"],
  ["Full liquidation leaves escrow debt at zero", "1,000", "0"],
];

export default function Economics() {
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
          Spending 850 USDC leaves a <strong>50 USDC paper valuation</strong>{" "}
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
          large as the principal. Perihelion charges no fee and pays the buyer
          no yield.
        </p>
        <p>
          On repayment, the borrower pays the debt including interest. On
          ordinary settlement without a liquidation, the reserve pays up to its
          full balance. The person calling <code>settle</code> pays any
          shortfall and has no on-chain right to reimbursement. In the 1,040
          USDC example, that person contributes 40 USDC.
        </p>
        <p>
          On the ordinary settlement path, with no qualifying cover fill, the
          buyer’s share after a partial liquidation is capped at{" "}
          <code>min(reserve, reserve × kept ÷ collateral)</code>. With a 1,000
          USDC reserve, 600 USDC debt and half the collateral remaining, the
          buyer’s reserve pays at most 500 USDC and the caller must provide the
          other 100 USDC. When a qualifying cover fill runs, the caller’s
          shortfall is calculated against the cover’s actual auction bid instead:
          a 425 USDC bid against a 500 USDC buyer share needs no top-up. Only the
          buyer can cancel before the borrower draws funds. After that, the buyer can call for settlement during a live
          auction or after maturity. If the shortfall exceeds the caller’s{" "}
          <code>max_topup</code>, settlement fails. The reserve can stay locked
          until someone covers the difference or the borrower repays.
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
          not as a realized cash loss. In a separate test with a 1,000 USDC
          reserve and 99% already filled at 299 elapsed auction ledgers (300
          ledgers after creation), the buyer pays 4.2925022 USDC for 10 GATED;
          the backstop carries 4,207,500,000 dTokens, about 420.7502 USDC
          equivalent at the test’s conversion. From elapsed ledger 400 the bid
          reaches zero.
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
          unsynchronized escrow enters the shared rate only after that loan’s
          orphans are synced; a loss from the cover’s pooled GATED lowers the
          rate immediately. A payout estimate is not a guarantee: the final
          payment depends on synchronized backing, the available GATED balance
          and the holder’s minimum.
        </p>
        <p>
          Revoking approval has a different effect. A buyer can still collect
          unused USDC and retry <code>claim</code> for held GATED once the
          issuer restores approval. A failed USDC refund on repayment also stays
          in escrow for a later claim. See the{" "}
          <a href="/security">contract guarantees and limits</a>.
        </p>
      </section>
    </>
  );
}
