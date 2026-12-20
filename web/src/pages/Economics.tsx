const outcomes = [
  ["Cancel before opening", "1,000", "0"],
  ["Borrower repays in full", "1,000", "0"],
  ["Settle at 850 USDC debt", "150", "1,000"],
  ["Settle at 1,040 USDC debt", "0", "1,000"],
  ["Full liquidation clears debt", "1,000", "0"],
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
          At the mock price of 0.90 USDC, 1,000 GATED is worth 900 USDC.
          Spending 850 USDC leaves a <strong>50 USDC gain on paper</strong>.
          Spending the full reserve instead leaves a 100 USDC loss. Both
          examples exclude the cost of tying up capital. The actual sale price
          could differ.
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
          shortfall. In the 1,040 USDC example, that person contributes 40 USDC
          and has no on-chain right to reimbursement.
        </p>
        <p>
          Only the buyer can cancel before the borrower draws funds. After that,
          the buyer can call for settlement during a live auction or after
          maturity. If the shortfall exceeds the caller’s <code>max_topup</code>
          , settlement fails. The reserve can stay locked until someone covers
          the difference or the borrower repays.
        </p>
      </section>
      <section id="liquidation">
        <h2>After a partial liquidation</h2>
        <p>
          The liquidator takes a NOTE position and matching debt. The GATED
          backing those receipts goes to a shared redemption pool. The buyer’s
          spending limit falls in proportion to the NOTE collateral left in
          escrow.
        </p>
        <p>
          In one test, a buyer reserves 850 USDC against 1,000 GATED. A
          liquidator takes 1% of the collateral at auction block 200. The
          remaining debt exceeds the buyer’s share, and the auction covers all
          the remaining collateral.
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
              <th scope="row">Cash returned to buyer</th>
              <td>8.5</td>
            </tr>
          </tbody>
        </table>
        <p>
          The buyer also receives 990 GATED. When the auction bid decays, the
          cover can fill the remaining lot for less than the outstanding debt.
          Blend’s backstop takes the residual debt. In a separate test with a
          1,000 USDC reserve and 99% already filled, the buyer pays 4.2925022
          USDC for 10 GATED at block 300. At block 400 the bid reaches zero.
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
          the redemption delay can reduce the payout.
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
