import { FlowPicture } from "../components/FlowPicture";

const outcomes = [
  ["Cancel before opening", "1,000", "0"],
  ["Borrower repays in full", "1,000", "0"],
  ["Borrower settles at 850 USDC debt", "150", "1,000"],
  ["Stranger settles at 850 USDC debt", "150", "1,000"],
  ["Borrower settles at 1,040 USDC debt", "0", "1,000"],
  ["Full liquidation leaves escrow debt at zero", "1,000", "0"],
];

const QUOTE_TERMS = {
  date: "23 December 2026",
  loan: 850,
  reserve: 860,
  rate: 0.06,
};
const yearlyFee = QUOTE_TERMS.reserve * QUOTE_TERMS.rate;
const yearlyPercent = (yearlyFee / QUOTE_TERMS.loan) * 100;

export default function Economics() {
  return (
    <>
      <section id="flow">
        <h2>The five parties</h2>
        <FlowPicture />
        <p className="page-caveats">
          This is a test: test assets, a mock price, and every account is ours.
          No outside audit has been done; two reviews were run by AI agents. No
          real issuer, buyer or lender has joined.
        </p>
      </section>
      <section id="outcomes">
        <h2>Where the reserve goes</h2>
        <p>
          A buyer locks 1,000 USDC. The borrower deposits 1,000 GATED and
          borrows 850 USDC against 1,000 NOTE on Blend. Here is what the buyer
          gets back in each scenario, assuming no issuer clawback. In these
          tests a stranger is a separate test account of ours.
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
          before risk, expenses and the borrower&apos;s choice to repay.
          Spending the full reserve instead leaves a 100 USDC paper loss. Both
          examples exclude the cost of tying up capital, and the actual sale
          price could differ. The loan closes from the cash when it is due or
          in liquidation, not at the moment of the freeze.
        </p>
      </section>
      <section id="interest">
        <h2>Who pays what</h2>
        <table>
          <thead>
            <tr>
              <th scope="col">Party or step</th>
              <th scope="col">What happens</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Blend USDC suppliers</th>
              <td>Receive the interest on the loan.</td>
            </tr>
            <tr>
              <th scope="row">Buyer reserve</th>
              <td>
                Stays idle in the loan&apos;s own escrow and earns nothing. Each
                loan needs its own reserve at least as large as the principal.
              </td>
            </tr>
            <tr>
              <th scope="row">Borrower repays</th>
              <td>
                Pays the debt including interest. The buyer gets the full
                reserve back.
              </td>
            </tr>
            <tr>
              <th scope="row">Ordinary settlement without liquidation</th>
              <td>
                The reserve pays up to its full balance. The person closing the
                loan signs a maximum top-up; the contract checks the expected
                shortfall against it, pulls the whole max top-up once and
                refunds the unused part, and the caller has no legal right to
                be reimbursed. In the 1,040 USDC example, that person
                contributes 40 USDC.
              </td>
            </tr>
            <tr>
              <th scope="row">Partial liquidation</th>
              <td>
                The buyer&apos;s share is capped at the lower of the reserve
                and the reserve multiplied by the share of collateral kept.
                With a 1,000 USDC reserve, 600 USDC debt and half the
                collateral left, the buyer&apos;s reserve pays at most 500 USDC
                and the caller provides the other 100 USDC. When a qualifying
                discounted purchase runs, the caller&apos;s shortfall uses the
                cover&apos;s actual auction bid instead: a 425 USDC bid against
                a 500 USDC buyer share needs no top-up. The auction must be at
                least 200 ledgers old and its lot must be all the remaining
                NOTE.
              </td>
            </tr>
            <tr>
              <th scope="row">Debt-free close</th>
              <td>
                Leftover GATED above orphaned NOTE backing is reserved for the
                borrower, not paid to the buyer.
              </td>
            </tr>
          </tbody>
        </table>
        <p>
          Only the buyer can cancel before the borrower draws funds. After
          that, anyone can settle once a liquidation auction is live, the loan
          matures, or the loan has no debt left. The reserve can stay locked
          until someone covers the difference or the borrower repays. The core
          covered-loan contracts charge no fee and pay the buyer no yield.
        </p>
      </section>
      <section id="quoted-reserve">
        <h2>Quoted reserve (experimental)</h2>
        <p>
          The paid buyer uses a separate contract from the core loan. This
          quoted reserve is an experimental local-only contract and is not part
          of the planned testnet loans. It holds a reserve provider&apos;s USDC
          and lets a quoted borrower draw it in one atomic call that opens the
          covered loan and then pays a stated premium from the borrower to the
          provider. The premium is paid only if the draw succeeds, and the
          whole reserve stays in the loan&apos;s escrow.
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
          what the frozen escrow entitles its buyer to and forwards the
          quote&apos;s cash and GATED to the provider. The 1.70% is the gross
          return on committed reserve for the tested repayment outcome, an
          immediate repayment with no elapsed time; it is not an annual or
          30-day yield. A 30-day opportunity cost of 4.1095890 USDC at 5% annual
          is illustrative arithmetic, and the 17 USDC premium covers it 4.14×.
        </p>
        <p id="borrower-yearly-cost">
          <strong>The borrower&apos;s full yearly cost:</strong> on{" "}
          {QUOTE_TERMS.date}, with an {QUOTE_TERMS.loan} USDC loan behind an{" "}
          {QUOTE_TERMS.reserve} USDC reserve, the 6.00% a year quote fee on the
          reserve is {yearlyFee.toFixed(2)} USDC a year, which is about{" "}
          {yearlyPercent.toFixed(1)}% a year of the loan. Add Blend&apos;s
          interest: the test pool&apos;s own interest is far below a real one.
        </p>
      </section>
      <section id="liquidation">
        <h2>After a partial liquidation</h2>
        <p>
          A liquidator takes a NOTE position and matching debt. The GATED
          backing those receipts goes to the shared redemption pool held by the
          cover. The buyer&apos;s spending limit falls in proportion to the NOTE
          collateral left in escrow. A fill does not eliminate debt: it moves
          matching debt to the bidder, and residual debt can move to Blend&apos;s
          backstop.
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
              <th scope="row">Caller&apos;s starting balance</th>
              <td>10</td>
            </tr>
            <tr>
              <th scope="row">Caller&apos;s balance left</th>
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
          In a separate test with a 1,000 USDC reserve and 99% already filled,
          the buyer pays 4.2925022 USDC for 10 GATED; Blend&apos;s backstop
          carries the residual debt. From elapsed ledger 400 the bid reaches
          zero. A late auction fill can leave a loss with Blend&apos;s
          backstop.
        </p>
      </section>
      <section id="measured">
        <h2>Measured local experiments</h2>
        <p>
          These are local tests against Blend&apos;s pinned contract code, not
          testnet results.
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Local test</th>
              <th scope="col">Result</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Matched issuer freeze</th>
              <td>
                In a matched issuer freeze, the borrower could still repay the
                covered loan after the issuer revoked the escrow’s share
                approval. In our own direct-loan escrow (not a plain Blend
                position), an outsider could not close it while the freeze
                lasted: debt stayed open with 1,000 GATED in Blend. The covered
                loan closed to zero debt from the buyer&apos;s cash while the
                issuer kept the 1,000 GATED in escrow; once approval was
                restored, both loans paid the buyer 149.9995728 USDC and 1,000
                GATED.
              </td>
            </tr>
            <tr>
              <th scope="row">Prompt or delayed close, no fill</th>
              <td>
                No new backstop liability. Buyers received 149.9999985 and
                149.9995728 USDC plus 1,000 GATED.
              </td>
            </tr>
            <tr>
              <th scope="row">99% outside fill, then delayed close</th>
              <td>
                Debt was 429.2502158 USDC; the buyer spent 4.2500022 USDC and
                received 995.7499978 USDC plus 10 GATED. The bidder owed
                420.7502115 USDC after settlement, repaid it and redeemed 990
                GATED; the backstop liability rose by 4,250,000,000 debt units.
              </td>
            </tr>
            <tr>
              <th scope="row">Top-up and frozen pool</th>
              <td>
                Zero and 4,271-stroop top-ups failed against the 4,272-stroop
                (0.0004272 USDC) shortfall; 4,272 stroops succeeded with the
                buyer spending 850.0000000 USDC. On an on-ice or frozen pool,
                age 300 failed and age 500 succeeded with the buyer spending
                850.0007111 USDC and no backstop change. The pool never held
                GATED at any checked stage; 1,000 GATED moved borrower to
                escrow, escrow to cover and cover to bidder.
              </td>
            </tr>
          </tbody>
        </table>
      </section>
      <section id="issuer-risk">
        <h2>Who bears a clawback?</h2>
        <p>
          If the issuer takes the shares back, the buyer loses the cash used,
          and the fee does not cover it. If the issuer takes all the GATED from
          one escrow before the buyer claims it, the buyer gets only the unused
          cash. Other loans keep their own reserves. There is no insurance
          fund.
        </p>
        <p>
          Holders of NOTE seized in liquidations share losses on pooled
          backing. If two liquidations put 2,000 NOTE against 2,000 GATED and
          the issuer takes back 1,000 GATED, each 1,000 NOTE claim pays 500
          GATED. A loss from an unsynchronised escrow enters the shared rate
          only after that loan&apos;s orphaned receipts are synced; a loss from
          shares already in the cover&apos;s pooled GATED lowers the rate
          immediately.
        </p>
        <p>
          Revoking approval has a different effect. A buyer can still collect
          unused USDC and retry the share claim once the issuer restores
          approval. A failed USDC refund on repayment also stays in escrow for
          a later claim. See the{" "}
          <a href="/security">contract guarantees and limits</a>.
        </p>
      </section>
    </>
  );
}
