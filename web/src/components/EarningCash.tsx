import {
  embeddedEarnLoans,
  parseEarnLoans,
  type EarnLoans,
  type EarnStep,
  type RepaidLoan,
  type TakenBackLoan,
} from "../lib/earn-loans";
import { formatTimestamp, formatUnits } from "../lib/format";

interface Row {
  step: string;
  tx: EarnStep;
  amount: string;
}

function LocalTestLink() {
  const base = typeof __SITE_REPO_URL__ === "string" ? __SITE_REPO_URL__.trim() : "";
  return base ? (
    <a href={`${base}/blob/HEAD/docs/yield-cash.md`}>local test</a>
  ) : (
    <>local test (docs/yield-cash.md in the repository)</>
  );
}

function StepTable({ labelledBy, rows }: { labelledBy: string; rows: Row[] }) {
  return (
    <table aria-labelledby={labelledBy}>
      <thead>
        <tr>
          <th scope="col">Step, with its transaction</th>
          <th scope="col">Amount</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ step, tx, amount }) => (
          <tr key={tx.hash}>
            <th scope="row">
              <a href={`https://stellar.expert/explorer/testnet/tx/${tx.hash}`}>{step}</a>
              <br />
              <time dateTime={tx.time}>{formatTimestamp(Date.parse(tx.time) / 1000)}</time>
            </th>
            <td>{amount}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const plain = (units: bigint) => `${formatUnits(units)} plain test dollars`;

function TakenBack({ loan, code }: { loan: TakenBackLoan; code: string }) {
  const { steps } = loan;
  const cash = (units: bigint) => `${formatUnits(units)} ${code}`;
  return (
    <>
      <h3 id="earning-taken-back">The loan whose shares were taken back</h3>
      <p>
        While the loan was open, our practice desk, standing in for the
        shares&apos; issuer, took back all the shares. Once it was due, a third
        account closed it: {cash(loan.debtPaid)} of the locked cash paid the
        lenders. They had lent the same token, so nothing had to be exchanged
        first. The buyer lost that part and got no shares for it, only a fee
        of {cash(loan.fee)}. It exchanged the rest for plain test dollars at
        our window.
      </p>
      <StepTable
        labelledBy="earning-taken-back"
        rows={[
          { step: "The buyer locks its cash", tx: steps.back, amount: cash(loan.locked) },
          { step: "The borrower takes the loan", tx: steps.draw, amount: cash(loan.borrowed) },
          { step: "All the shares are taken back", tx: steps.take_back, amount: `${formatUnits(loan.shares)} shares` },
          { step: "A third account closes the loan", tx: steps.settle, amount: cash(loan.debtPaid) },
          { step: "The buyer collects the rest", tx: steps.collect, amount: cash(loan.collected) },
          { step: "Our window exchanges it", tx: steps.exchange, amount: plain(loan.plainPaid) },
        ]}
      />
    </>
  );
}

function Repaid({ loan, code }: { loan: RepaidLoan; code: string }) {
  const { steps } = loan;
  const cash = (units: bigint) => `${formatUnits(units)} ${code}`;
  return (
    <>
      <h3 id="earning-repaid">The loan that was repaid</h3>
      <p>
        The buyer got the same {cash(loan.collected)} back. They were worth{" "}
        {plain(loan.worthAtOpen)} when the loan opened, and our window paid{" "}
        {formatUnits(loan.plainPaid)} for them after it closed:{" "}
        {formatUnits(loan.plainPaid - loan.worthAtOpen)} more, on top of a fee
        of {cash(loan.fee)}. The feed&apos;s price of one {code} went from
        about {loan.openPrice.slice(0, 9)} to {loan.closePrice.slice(0, 9)} between opening and repayment.
      </p>
      <StepTable
        labelledBy="earning-repaid"
        rows={[
          { step: "The buyer locks its cash", tx: steps.back, amount: cash(loan.locked) },
          { step: "The borrower takes the loan", tx: steps.draw, amount: cash(loan.borrowed) },
          { step: "The borrower repays the lenders", tx: steps.repay, amount: "The whole debt" },
          { step: "The buyer collects its cash", tx: steps.collect, amount: cash(loan.collected) },
          { step: "Our window exchanges it", tx: steps.exchange, amount: plain(loan.plainPaid) },
        ]}
      />
    </>
  );
}

function Loans({ record: { cashCode: code, takenBack, repaid } }: { record: EarnLoans }) {
  const behindEach = formatUnits(
    ((takenBack.borrowed + takenBack.locked) * 10_000_000n) / takenBack.borrowed,
    { maxFractionDigits: 2 },
  );
  return (
    <>
      <p>
        It can, but it does not make the cash needed any smaller. On Stellar
        testnet we opened two loans in a market of their own. There the
        lenders lend, the borrower owes and the buyer locks the same test
        dollar, {code}, whose price rises 4% a year.
      </p>
      {repaid ? null : (
        <p>
          One of the two has closed. The other was still open on{" "}
          {formatTimestamp(Date.parse(takenBack.steps.exchange.time) / 1000)}, so
          its result is not shown yet.
        </p>
      )}
      <TakenBack loan={takenBack} code={code} />
      {repaid ? <Repaid loan={repaid} code={code} /> : null}
      <h3>What we set ourselves</h3>
      <ul>
        <li>
          The 4% a year is a rate we chose. Our price feed raises it with the
          clock. No investment stands behind it.
        </li>
        <li>
          {code} is our own test dollar. Our own window exchanges it for plain
          test dollars at the feed&apos;s price, and it makes the ones it pays.
        </li>
        <li>
          The borrower, the buyer and the third account are ours. The borrower
          asked for the take-back, and our practice desk, which stands in for
          the issuer, carried it out.
        </li>
      </ul>
      <h3>What it does not solve</h3>
      <ul>
        <li>
          About two dollars still stand behind each dollar borrowed: the
          lenders&apos; and the buyer&apos;s. In the taken-back loan it was{" "}
          {behindEach}, because the buyer locked{" "}
          {formatUnits(takenBack.locked)} for a loan of{" "}
          {formatUnits(takenBack.borrowed)}.
        </li>
        <li>
          The debt grows with the token&apos;s price too, because the borrower
          owes the token. If the shares do not rise as well, the loan moves
          towards an auction.
        </li>
        <li>
          A real yield token adds risks of its own: its issuer may freeze it or
          take it back, it can lose value, and the loan depends on its price
          feed. We have not run a loan in one.
        </li>
      </ul>
      <h3>Who had it before</h3>
      <p>
        Standby capital that earns is not our idea.{" "}
        <a href="https://docs.cork.tech/core-concepts/collateral-asset.md">Cork</a>,{" "}
        <a href="https://resources.symbiotic.fi/closing-the-liquidation-gap-in-onchain-rwa-lending-with-redstone">
          Symbiotic with RedStone
        </a>
        , <a href="https://docs.liquity.org/v2-faq/bold-and-earn">Liquity V2</a>{" "}
        and <a href="https://github.com/noutbook2000/ratchet">Ratchet</a> did or
        described it earlier. A <LocalTestLink /> covers more cases, among them a freeze of
        the cash token itself.
      </p>
    </>
  );
}

/** Two public loans whose locked cash gains value, or one line until their record exists. */
export function EarningCash({ record: raw = embeddedEarnLoans() }: { record?: unknown }) {
  const { record } = parseEarnLoans(raw);
  return (
    <section id="earning-cash">
      <h2>Can the locked cash earn while it waits?</h2>
      {record ? (
        <Loans record={record} />
      ) : (
        <p>
          We have tried it only in a <LocalTestLink />: the locked cash was a
          token that gains value, and after a take-back it still paid the
          lenders.
        </p>
      )}
    </section>
  );
}
