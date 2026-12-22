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
          a 425 USDC bid against a 500 USDC buyer share needs no top-up. The
          auction must be at least 200 ledgers old and its lot must be all the
          remaining NOTE. The caller signs a constant <code>max_topup</code>;
          the contract checks the expected shortfall against it, pulls the whole
          max_topup once and refunds the unused part after the call. If the
          shortfall exceeds <code>max_topup</code>, settlement fails. Only the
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
          A separate contract, <code>reserve-quote</code>, is an experimental
          local-only contract in this checkout and is not part of the 26
          December testnet deployment. It has no testnet or mainnet deployment.
          It holds a reserve provider’s USDC and lets a quoted borrower draw it
          in one atomic call that opens the covered loan and then pays a stated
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
          Local gate tests in <code>gates/src/quotes.rs</code> prove this: 17
          tests with mocked authorization trees, including{" "}
          <code>draw_pays_premium_only_on_success_and_preserves_reserve</code>.{" "}
          Another is{" "}
          <code>settle_release_claims_leftover_cash_and_collateral_for_the_provider</code>.
          No testnet or mainnet transactions were sent. On settlement,{" "}
          <code>release</code> claims only what the frozen escrow entitles its
          buyer to and forwards the quote’s cash and GATED to the provider. The
          1.70% is the gross return on committed reserve for the tested
          repayment outcome, an immediate repayment with no elapsed time; it is
          not an annual or 30-day yield. A 30-day opportunity cost of 4.1095890
          USDC at 5% annual is illustrative arithmetic, and the 17 USDC premium
          covers it 4.14×.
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
      <section id="measured">
        <h2>Measured local gate experiments</h2>
        <p>
          These are local gate tests against Blend v2’s pinned wasm, not
          testnet results. In the matched issuer freeze{" "}
          <code>experiment_a_normal_settlement_matched_direct_and_covered</code>{" "}
          and <code>experiment_a_frozen_escrow_settlement_and_recovery</code>{" "}
          (<code>gates/src/audit.rs</code>), the borrower could still repay the
          covered loan with the escrow deauthorized on GATED. In our version of
          a direct loan (the team’s own escrow, not a plain Blend position), an
          outsider could not close it while the freeze lasted: the settle failed
          and debt stayed <code>Open</code> with 1,000 raw GATED in Blend. The
          covered loan settled to zero debt using the buyer’s cash while the
          issuer’s revocation kept the 1,000 GATED shares reserved in the
          escrow, and the buyer recovered 149.9995728 USDC; once authorization
          is restored, the direct settle and claim and the covered buyer claim
          succeed, ending with 149.9995728 USDC and 1,000 GATED for the buyer
          in both.
        </p>
        <p>
          Repayment while the escrow is deauthorized on GATED is shown
          separately by <code>repay_succeeds_with_escrow_deauthorized</code>{" "}
          (<code>gates/src/covered.rs</code>).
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
          990 GATED, and backstop liability changes by +4,250,000,000 dTokens
          (debt accounting units). On the
          full-reserve loan, zero and 4,271-stroop top-ups fail{" "}
          <code>TopupTooLow</code> against the 4,272-stroop (0.0004272 USDC)
          shortfall, while 4,272 stroops succeeds with the buyer spending
          850.0000000 USDC and receiving 1,000 GATED; settle pulls the whole
          signed <code>max_topup</code> once and refunds the unused part. On ice
          or frozen, age 300 fails <code>AuctionDecaying</code> and age 500
          succeeds with the buyer spending 850.0007111 USDC and backstop change
          0.{" "}
          <code>stranger_settles_zero_debt_with_collateral_left_before_maturity</code>{" "}
          and{" "}
          <code>debt_free_leftover_gated_belongs_to_borrower_after_maturity</code>{" "}
          show the debt-free trigger and the borrower leftover, and{" "}
          <code>fourteen_decimal_oracle_lets_dust_auction_restart_and_settle</code>{" "}
          shows a new 100% auction after a stale delete settling once decayed.
        </p>
        <p>
          The pool is never authorized for GATED and holds 0 raw GATED at every
          checked stage in{" "}
          <code>experiment_c_pool_never_authorized_for_gated</code>{" "}
          (<code>gates/src/audit.rs</code>), with 1,000 GATED moving borrower to
          escrow, escrow to cover and cover to bidder. Matched positions in{" "}
          <code>experiment_d_matched_auction_positions_and_approval_paths</code>{" "}
          (<code>gates/src/audit.rs</code>) are 1,000 tokens each with
          425.0002136 USDC debt and a 100 USDC extra borrow; after both bidders
          repay their entire debt, including the additional 100 USDC borrow,
          direct delivery needs issuer authorization only, covered delivery also needs{" "}
          <code>register_redeemer</code> and, after withdrawal and{" "}
          <code>request_redeem</code>, the 17,280-ledger delay and{" "}
          <code>complete_redeem</code>. Final bidder GATED is 1,000 in both.
          The direct maturity boundary{" "}
          <code>stranger_settles_intact_direct_escrow_at_exact_maturity_and_buyer_claims_both</code>{" "}
          (<code>gates/src/gate_cd.rs</code>) settles at exact maturity and
          fails <code>NotSettleable</code> one second earlier. The funded
          mixed-fill regression{" "}
          <code>funded_mixed_fill_settles_and_reconciles_cash</code>{" "}
          (<code>gates/src/pool_status.rs</code>) asserts zero and{" "}
          <code>shortfall - 1</code> top-ups fail <code>TopupTooLow</code>,
          exact caller funding succeeds, USDC nets to 0 across buyer, caller,
          borrower, escrow, pool, cover and liquidator, and GATED is conserved
          at 1,000 across buyer, cover and escrow. The public testnet four-loan
          lifecycle stays pending.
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
