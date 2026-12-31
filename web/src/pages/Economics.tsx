import { EarningCash } from "../components/EarningCash";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import { exampleFee, PAID_EXAMPLE } from "../lib/paid-example";
import { practiceAppHere } from "../lib/practice-app";

const YEARLY_FEE = exampleFee(365);
const YEARLY_PERCENT = ((Number(YEARLY_FEE) / PAID_EXAMPLE.loan) * 100).toFixed(1);

const outcomes = [
  ["Repaid", "860", "0", "Keeps the fee"],
  [
    "Closed during an auction, or frozen",
    "about 10",
    "1,000",
    "On paper, at the mock price: about 150 ahead with shares at 1.00, 50 ahead at 0.90",
  ],
  ["Taken back", "about 10", "0", "About 850 down"],
] as const;

export default function Economics({
  loanEvidence = embeddedLoanEvidence(),
  earnLoans,
  app = practiceAppHere,
}: {
  loanEvidence?: unknown;
  earnLoans?: unknown;
  app?: boolean;
}) {
  const { evidence } = parseLoanEvidence(loanEvidence);
  const paidLoansArePublic =
    evidence?.network === "testnet" && evidence.quoteLoans !== null;
  return (
    <>
      <section id="paid-loan">
        <h2>One paid loan</h2>
        <p>
          The buyer locks {PAID_EXAMPLE.reserve} USDC behind an{" "}
          {PAID_EXAMPLE.loan} USDC loan against{" "}
          {PAID_EXAMPLE.shares.toLocaleString("en-US")} shares. The borrower pays{" "}
          {PAID_EXAMPLE.rate} a year on the {PAID_EXAMPLE.reserve}, in full when
          the loan opens: {exampleFee(1)} USDC for one day, {exampleFee(30)} USDC
          for 30 days. It is not refunded for early repayment. The core contracts
          pay no fee; this uses a separate contract.
        </p>
        <p>
          {paidLoansArePublic ? (
            <>
              Four paid loans have run on Stellar testnet.{" "}
              <a href="/app?loan=paid">See their results</a>
            </>
          ) : (
            "The paid version has run on a local network. Four paid loans were opened on Stellar testnet on 24 December 2026. We show their results only once all four are finished and checked."
          )}
          {app ? (
            <>
              {" "}
              <a href="/app?tab=back">Be the buyer yourself</a> with test money.
              Our program pays the same 6% a year, for at least one day; a person
              offers a fee of their own.
            </>
          ) : null}
        </p>
        <table>
          <thead>
            <tr>
              <th scope="col">Ending</th>
              <th scope="col">Buyer&apos;s cash back, USDC</th>
              <th scope="col">Shares to buyer</th>
              <th scope="col">Buyer&apos;s result, USDC</th>
            </tr>
          </thead>
          <tbody>
            {outcomes.map(([ending, cash, shares, result]) => (
              <tr key={ending}>
                <th scope="row">{ending}</th>
                <td>{cash}</td>
                <td>{shares}</td>
                <td>{result}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          If a bidder takes part in the auction, the buyer gets fewer shares or
          none. Frozen shares arrive only after the issuer lifts the freeze. No
          share was sold, and a real sale price could differ. The results leave
          out the cost of tying up the cash.
        </p>
        <p id="borrower-yearly-cost">
          For the borrower, a fee of {PAID_EXAMPLE.rate} on {PAID_EXAMPLE.reserve}{" "}
          is {YEARLY_FEE} USDC a year, about {YEARLY_PERCENT}% of the loan, plus
          Blend&apos;s interest. The test pool&apos;s own interest is far below a
          real one. If the share price falls about 0.6%, anyone can start an
          auction and then close the loan, and the borrower loses the shares.
        </p>
        <p className="page-caveats">
          Test assets, a mock price, and our own accounts. No outside audit; AI
          agents reviewed earlier code. No real issuer, buyer or lender yet.{" "}
          <a href="/how-it-works">How the loan works</a>
        </p>
      </section>
      <section id="issuer-risk">
        <h2>Who bears a clawback?</h2>
        <p>
          If the issuer takes the shares back, the buyer loses the cash used to
          repay the lender, not all it locked, and gets the rest back. The fee
          is paid for taking the risk and does not cover the loss. If the issuer
          takes all the shares from one escrow before the buyer claims it, the
          buyer gets only the unused cash. Other loans keep their own reserves.
          There is no insurance fund.
        </p>
        <p>
          Holders of NOTE seized in liquidations share losses on pooled
          backing. If two liquidations put 2,000 NOTE against 2,000 shares and
          the issuer takes back 1,000 shares, each 1,000 NOTE claim pays 500
          shares. A loss from an unsynchronised escrow enters the shared rate
          only after that loan&apos;s left-over receipts are synced; a loss from
          shares already in the cover&apos;s pooled shares lowers the rate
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
                In the main market, stays idle in the loan&apos;s own escrow and
                earns nothing. Two optional test markets let it earn:{" "}
                <a href="/app?market=working">working cash</a>, deposited in the
                pool, and <a href="#earning-cash">yield cash</a>, a token that
                gains value. Each loan needs its own reserve at least as large
                as the principal.{" "}
                <a href="#earning-cash">Can it earn while it waits?</a>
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
                be reimbursed. If the debt has grown to 1,040 USDC and the
                reserve is {PAID_EXAMPLE.reserve}, that person adds 180 USDC.
              </td>
            </tr>
            <tr>
              <th scope="row">Partial liquidation</th>
              <td>
                The buyer&apos;s share is capped at the lower of the reserve
                and the reserve multiplied by the share of collateral kept.
                With an {PAID_EXAMPLE.reserve} USDC reserve, 600 USDC debt and
                half the collateral left, the buyer&apos;s reserve pays at most
                430 USDC and the caller provides the other 170 USDC. When a qualifying
                discounted purchase runs, the caller&apos;s shortfall uses the
                cover&apos;s actual auction bid instead: a 425 USDC bid against
                a 430 USDC buyer share needs no top-up. The auction must be at
                least 200 ledgers old and its lot must be all the remaining
                NOTE.
              </td>
            </tr>
            <tr>
              <th scope="row">Debt-free close</th>
              <td>
                Leftover shares not needed to back receipts are reserved for the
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
      <EarningCash record={earnLoans} />
      <section id="liquidation">
        <h2>After a partial liquidation</h2>
        <details className="fold">
          <summary>A worked example</summary>
          <p>
            This local test locks 850 USDC behind an 850 USDC loan, not the{" "}
            {PAID_EXAMPLE.reserve} USDC of the example above.
          </p>
          <p>
            A liquidator takes a NOTE position and matching debt. The shares
            backing those receipts go to the shared redemption pool held by the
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
            The buyer also receives 990 shares. When the auction bid decays, the
            cover can fill the remaining lot for less than the outstanding debt.
            In a separate test with 99% already filled, the buyer pays 4.2925022 USDC for 10 shares; Blend&apos;s backstop
            carries the residual debt. From elapsed ledger 400 the bid reaches
            zero. A late auction fill can leave a loss with Blend&apos;s
            backstop.
          </p>
        </details>
      </section>
      <section id="measured">
        <h2>Measured local experiments</h2>
        <details className="fold">
          <summary>Results of the local experiments</summary>
          <p>
            These are local tests against Blend&apos;s pinned contract code, not
            testnet results. They lock 1,000 USDC, and the top-up test locks
            850, not the {PAID_EXAMPLE.reserve} USDC of the example above.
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
                <th scope="row">Same freeze on both loans</th>
                <td>
                  With both loans frozen the same way, the borrower could still repay the
                  covered loan after the issuer revoked the escrow’s share
                  approval. In our own direct-loan escrow (not a plain Blend
                  position), an outsider could not close it while the freeze
                  lasted: its call also withdraws the shares, so debt stayed open
                  with 1,000 shares in Blend. Repaying alone would clear that debt
                  too, but its shares stay in Blend, where the issuer must
                  approve the pool and a take-back can fall on another
                  borrower. The covered
                  loan closed to zero debt from the buyer&apos;s cash while the
                  issuer kept the 1,000 shares in escrow; once approval was
                  restored, both loans paid the buyer 149.9995728 USDC and 1,000
                  shares.
                </td>
              </tr>
              <tr>
                <th scope="row">Prompt or delayed close, no fill</th>
                <td>
                  No new backstop liability. Buyers received 149.9999985 and
                  149.9995728 USDC plus 1,000 shares.
                </td>
              </tr>
              <tr>
                <th scope="row">99% outside fill, then delayed close</th>
                <td>
                  Debt was 429.2502158 USDC; the buyer spent 4.2500022 USDC and
                  received 995.7499978 USDC plus 10 shares. The bidder owed
                  420.7502115 USDC after settlement, repaid it and redeemed 990
                  shares; some unpaid debt moved to Blend&apos;s safety fund.
                </td>
              </tr>
              <tr>
                <th scope="row">Top-up and frozen pool</th>
                <td>
                  Top-ups of zero and 0.0004271 USDC failed against the 0.0004272
                  USDC shortfall; the exact amount succeeded with the buyer spending 850.0000000 USDC. On a pool that has stopped new loans or is frozen,
                  age 300 failed and age 500 succeeded with the buyer spending
                  850.0007111 USDC and no backstop change. The pool never held
                  shares at any checked stage; 1,000 shares moved borrower to
                  escrow, escrow to cover and cover to bidder.
                </td>
              </tr>
            </tbody>
          </table>
        </details>
      </section>
    </>
  );
}
