import { useMemo } from "react";
import { LogoMark } from "./components/icons";
import {
  absoluteAmount,
  factAmount,
  formatDuration,
  formatFixedAmount,
  headlineFor,
  isNegativeAmount,
  isZeroAmount,
  lendersRepaidInFull,
  netOf,
  plainStepLabel,
  short,
  timeBetween,
  KEY_STEP,
} from "./lib/loan-evidence-view";
import { embeddedRunLoans, type DebtRepayment, type RunLoans } from "./lib/run-loans";
import {
  ENDING_LABELS,
  LOAN_ENDINGS,
  embeddedLoanEvidence,
  explorerUrlFor,
  horizonUrlFor,
  parseLoanEvidence,
  type FailedAttemptReason,
  type LoanEnding,
  type LoanEvidenceFile,
  type LoanEvidenceRecord,
  type NetLine,
  type PartyKey,
  type QuoteLoanCloser,
  type TokenUnit,
} from "./lib/loan-evidence";
import { sandboxAvailable } from "./lib/site-features";

const TAB_ORDER: readonly LoanEnding[] = [
  "frozen",
  "repaid",
  "liquidated",
  "clawback",
];

/**
 * Nobody bid on the paid loan of this kind: it was closed while the auction was
 * open. The parser refuses the file unless the buyer paid the whole debt and got
 * every share, which a bid would have changed.
 */
const PAID_ENDING_LABELS: Record<LoanEnding, string> = {
  ...ENDING_LABELS,
  liquidated: "Closed during an auction",
};

const WHY_IT_MATTERS: Record<LoanEnding, string> = {
  repaid:
    "This is one of the two ordinary endings. The borrower repaid the loan and took back the shares.",
  liquidated:
    "The price falls and Blend opens an auction. A bidder takes over debt and the loan receipt. The shares stay out of Blend, and the bidder needs the issuer's approval to receive them.",
  frozen:
    "The shares could not move, so nobody could sell them to repay the loan. It closed anyway, because the buyer's cash was locked before the loan started.",
  clawback:
    "The shares were gone, so there was nothing to sell. It closed anyway, because the buyer's cash was locked before the loan started. Another loan was open at the time, and the take-back did not touch it.",
};

const EMPTY_ENDINGS: Record<LoanEnding, string> = {
  repaid:
    "The borrower repays the loan, the lenders are repaid, and the borrower gets the shares back.",
  liquidated:
    "The price falls and Blend opens an auction. A bidder takes over debt and the loan receipt. The shares stay out of Blend, and the bidder needs the issuer's approval to receive them. Debt that is left moves to Blend's backstop, the pool's safety fund.",
  frozen:
    "The issuer freezes the shares. They cannot move, so the loan closes from the cash the buyer locked before it started, and the lenders are repaid.",
  clawback:
    "The issuer takes the shares back. There are no shares left to sell, so the loan closes from the cash the buyer locked before it started, and the lenders are repaid.",
};

const CLOSER_LABELS: Record<QuoteLoanCloser, string> = {
  borrower: "Borrower",
  stranger: "Separate test account",
  outsider: "Account outside the run",
};

const FAILED_ATTEMPTS: Record<FailedAttemptReason, string> = {
  quote_never_made: "the quote was never made.",
  quote_expired: "the quote ran out before the borrower used it, so the buyer cancelled it.",
  closed_by_somebody_else: "another account closed the loan before the borrower repaid it.",
  repay_window_missed: "the borrower missed the time to repay early.",
  freeze_window_missed: "the issuer missed the time to freeze the shares, so the loan was closed.",
  take_back_window_missed:
    "the issuer missed the time to take the shares back, so the loan was closed.",
  liquidation_window_missed:
    "the run missed the time to close the loan during an auction, so the loan was closed later.",
};

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

type LoanTab = LoanEnding | "paid";

/** The loan an address names, or null when there is none of that name. */
function parseTab(value: string | null | undefined, hasPaid: boolean): LoanTab | null {
  if (value === "paid" && hasPaid) return "paid";
  if (value && (LOAN_ENDINGS as readonly string[]).includes(value)) {
    return value as LoanEnding;
  }
  return null;
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 10)}…${hash.slice(-8)}`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const day = date.getUTCDate();
  const month = MONTHS[date.getUTCMonth()] ?? "Dec";
  const year = date.getUTCFullYear();
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  return `${day} ${month} ${year}, ${hours}:${minutes}:${seconds} UTC`;
}

function loanOpenDuration(loan: LoanEvidenceRecord): string | null {
  const borrow = loan.steps.find((step) => step.kind === "borrow");
  const close =
    loan.steps.find((step) => step.kind === "repay") ??
    loan.steps.find((step) => step.kind === "settle");
  if (!borrow || !close) return null;
  const ms = Date.parse(close.time) - Date.parse(borrow.time);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return formatDuration(ms);
}

/** Cash with two decimals; shares and receipts whole unless they are not. */
function shortPlaces(amount: string, unit: TokenUnit): number {
  return unit === "USDC" || !/^-?\d+(?:\.0+)?$/.test(amount) ? 2 : 0;
}

function formatMovement(amount: string, unit: TokenUnit, decimals: number): string {
  if (/^-?0+(?:\.0+)?$/.test(amount)) return "0";
  const negative = amount.startsWith("-");
  const body = formatFixedAmount(negative ? amount.slice(1) : amount, decimals);
  if (/^0+(?:\.0+)?$/.test(body)) {
    return `${negative ? "paid " : ""}under 0.01 ${unit}`;
  }
  return `${negative ? "-" : "+"}${body} ${unit}`;
}

function formatNetLine(
  entry: NetLine | undefined,
  units: readonly TokenUnit[],
  exact: boolean,
): string {
  if (!entry) return "0";
  const parts: string[] = [];
  for (const unit of units) {
    const value = entry.amounts[unit];
    if (value === undefined || /^-?0+(?:\.0+)?$/.test(value)) continue;
    parts.push(formatMovement(value, unit, exact ? 7 : shortPlaces(value, unit)));
  }
  return parts.length > 0 ? parts.join(", ") : "0";
}

/** The records call the account that closes the loan the stranger. It is one of ours. */
function plainRecordLabel(label: string): string {
  return label
    .replace(/\bStranger\b/g, "Separate test account")
    .replace(/\bstranger\b/g, "separate test account");
}

function partyLabel(party: PartyKey): string {
  switch (party) {
    case "borrower":
      return "Borrower";
    case "buyer":
      return "Buyer";
    case "lenders":
      return "Lenders";
    case "issuer":
      return "Issuer";
    case "stranger":
      return "Separate test account";
    case "bidder":
      return "Bidder";
    case "cover":
      return "Redemption pool";
  }
}

function roleLabel(role: string): string {
  if (role === "stranger") return partyLabel(role);
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function resultLine(loan: LoanEvidenceRecord): string {
  if (loan.ending === "liquidated") {
    return "The loan closed through the liquidation auction.";
  }
  return lendersRepaidInFull(loan)
    ? "The lenders were repaid in full."
    : "The lenders were not repaid in full.";
}

function costLine(loan: LoanEvidenceRecord): string {
  const reserve = short(factAmount(loan, "reserve"));
  const borrowed = short(factAmount(loan, "borrowed"));
  const collateral = short(factAmount(loan, "collateral"));
  const buyerReturned = short(factAmount(loan, "buyerReturned"));
  const buyerShares = short(factAmount(loan, "buyerShares"));
  const lendersNet = factAmount(loan, "lendersNet");
  const backstopAbsorbed = factAmount(loan, "backstopAbsorbed");
  const sharesTakenBack = short(factAmount(loan, "sharesTakenBack"));
  const buyerUsdc = netOf(loan, "buyer", "USDC");
  const buyerNet = short(buyerUsdc);
  const buyerPaid = isNegativeAmount(buyerUsdc) ? "paid" : "received";
  const strangerNet = netOf(loan, "stranger", "USDC");
  const duration = loanOpenDuration(loan);
  const lasted = duration ? ` for a loan that lasted ${duration}` : "";
  const openFor = duration ? ` The loan was open for ${duration}.` : "";
  switch (loan.ending) {
    case "repaid": {
      const interest = netOf(loan, "borrower", "USDC");
      const paid = isZeroAmount(absoluteAmount(interest))
        ? `The borrower repaid the principal and got the ${collateral} shares back.`
        : `The borrower paid ${short(interest)} USDC in interest${lasted} and got the ${collateral} shares back.`;
      return `${paid} The pool interest is far below a real market.`;
    }
    case "liquidated": {
      const moved = short(backstopAbsorbed);
      const debt = isZeroAmount(backstopAbsorbed)
        ? ""
        : ` The locked cash repaid only its part of the debt, ${buyerNet} USDC. The ${moved} USDC still owed moved to Blend's backstop, the pool's safety fund, which took on the debt but did not pay it in this loan. After the closing the backstop owed the lenders' pool that ${moved} USDC. If a backstop cannot pay, the lenders lose it.`;
      return `The buyer paid ${reserve} USDC and got back ${buyerReturned} USDC and ${buyerShares} shares. The borrower gave up ${collateral} shares and kept ${borrowed} USDC.${openFor}${debt}`;
    }
    case "frozen": {
      const lenders = isNegativeAmount(lendersNet) ? "lost" : "earned";
      return `The buyer ${buyerPaid} ${buyerNet} USDC and received ${buyerShares} shares after the issuer lifted the freeze. The borrower kept ${borrowed} USDC and gave up ${collateral} shares. The lenders ${lenders} ${short(lendersNet)} USDC${duration ? ` in ${duration}` : ""}.`;
    }
    case "clawback": {
      const closing = isNegativeAmount(strangerNet)
        ? ` A separate test account paid ${short(strangerNet)} USDC to close the loan. That is the interest${lasted}.`
        : openFor;
      return `The buyer ${buyerPaid === "paid" ? "lost" : "received"} ${buyerNet} USDC and got no shares. The issuer took back ${sharesTakenBack} shares. The borrower gave up ${collateral} shares and kept ${borrowed} USDC.${closing}`;
    }
  }
}

/** Who paid the debt the closing left, from the run records, with each transaction. */
function DebtPayment({
  evidence,
  repayment,
}: {
  evidence: LoanEvidenceFile;
  repayment: DebtRepayment;
}) {
  const debt = short(repayment.debt);
  const steps = [
    {
      text: `The loan closes ${debt} USDC short, and that debt moves to Blend's safety fund`,
      time: repayment.closedAt,
      txHash: repayment.closeTx,
    },
    {
      text: "An auction starts: whoever pays the debt gets a part of the fund's own deposit",
      ...repayment.auction,
    },
    {
      text: `Our own account pays ${short(repayment.paid)} USDC and gets ${repayment.fundTokens} of the fund's deposit tokens. The fund owes nothing after this.`,
      ...repayment.payment,
    },
  ];
  return (
    <section className="loan-section" id="loan-debt" aria-labelledby="loan-debt-title">
      <div className="loan-section-head">
        <h2 id="loan-debt-title">The missing {debt} USDC, and who paid it</h2>
        <p>
          Anyone may take that auction; here our own account did. In general the
          safety fund carries such a debt with its own deposits. The amounts by party below do not include this payment.
        </p>
      </div>
      <ol className="loan-steps">
        {steps.map((step, index) => (
          <li key={step.txHash} className="loan-step">
            <span className="loan-step-number" aria-hidden="true">
              {index + 1}
            </span>
            <div className="loan-step-body">
              <h3>{step.text}</h3>
              <p className="loan-step-meta">
                <time dateTime={step.time}>{formatTime(step.time)}</time>
                <span aria-hidden="true"> · </span>
                <code title={step.txHash}>{shortHash(step.txHash)}</code>
                <span aria-hidden="true"> · </span>
                <a
                  className="loan-tx-link"
                  href={explorerUrlFor(evidence, step.txHash) ?? undefined}
                  target="_blank"
                  rel="noreferrer"
                  title={`Open transaction ${step.txHash} on Stellar Expert`}
                  aria-label={`View transaction ${shortHash(step.txHash)} on Stellar Expert (opens in a new tab)`}
                >
                  View transaction
                  <span aria-hidden="true"> ↗</span>
                </a>
              </p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function LoanPanel({
  evidence,
  ending,
  debtRepayment,
}: {
  evidence: LoanEvidenceFile;
  ending: LoanEnding;
  debtRepayment: DebtRepayment | null;
}) {
  const loan = evidence.loans[ending];
  const repayment =
    debtRepayment && loan.steps.some((step) => step.txHash === debtRepayment.closeTx)
      ? debtRepayment
      : null;
  const units = (Object.keys(loan.totals) as TokenUnit[]).filter((unit) =>
    ["USDC", "GATED", "NOTE"].includes(unit),
  );
  const netParties = Object.keys(loan.net) as PartyKey[];
  const orderedParties: PartyKey[] = [
    "borrower",
    "buyer",
    "lenders",
    "issuer",
    ...netParties.filter(
      (party) =>
        !["borrower", "buyer", "lenders", "issuer"].includes(party),
    ),
  ];
  const shownFacts = loan.facts.filter(
    (fact) =>
      fact.amount !== "0" ||
      ["reserve", "borrowed", "collateral", "lendersNet"].includes(fact.id),
  );
  const isLocal = evidence.network === "local";
  const keyKind = KEY_STEP[ending];
  const keyIndex = loan.steps.findIndex((step) => step.kind === keyKind);
  return (
    <article className="loan-panel" aria-labelledby="loan-headline">
      <div className="loan-intro">
        <h1 id="loan-headline">{headlineFor(loan)}</h1>
        <p className="loan-why">{WHY_IT_MATTERS[ending]}</p>
      </div>
      {loan.redemption?.status === "pending" ? (
        <section
          className="loan-section loan-redemption-pending"
          aria-labelledby="loan-redemption-title"
        >
          <div className="loan-section-head">
            <h2 id="loan-redemption-title">Redemption pending</h2>
            <p>
              The shares are held in the redemption pool until the request is
              complete.
            </p>
          </div>
          <p className="loan-redemption-request">
            Request transaction{" "}
            <code title={loan.redemption.requestTx}>
              {shortHash(loan.redemption.requestTx)}
            </code>
            {(() => {
              const url = explorerUrlFor(evidence, loan.redemption.requestTx);
              return url ? (
                <>
                  {" "}
                  <a
                    className="loan-tx-link"
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    title={`Open transaction ${loan.redemption.requestTx} on Stellar Expert`}
                    aria-label={`View request transaction ${shortHash(loan.redemption.requestTx)} on Stellar Expert (opens in a new tab)`}
                  >
                    View transaction
                    <span aria-hidden="true"> ↗</span>
                  </a>
                </>
              ) : null;
            })()}
          </p>
          <p className="loan-redemption-time">
            Earliest completion: about{" "}
            <time dateTime={loan.redemption.earliestCompletionTime}>
              {formatTime(loan.redemption.earliestCompletionTime)}
            </time>
            , worked out from the usual ledger speed. It can complete from ledger{" "}
            {loan.redemption.readyLedger}.
          </p>
          <p className="loan-redemption-time">
            The request was still waiting when this file was exported on{" "}
            <time dateTime={evidence.exportedAt}>
              {formatTime(evidence.exportedAt)}
            </time>
            .
          </p>
        </section>
      ) : null}
      <section className="loan-outcome-card" aria-label="Result">
        <p>{resultLine(loan)}</p>
        <p>{costLine(loan)}</p>
        {repayment ? (
          <p>
            Our own account then paid that debt,{" "}
            {timeBetween(repayment.closedAt, repayment.payment.time)} after the
            closing. <a href="#loan-debt">See the transactions</a>
          </p>
        ) : null}
      </section>
      <p className="loan-outcome-note">
        Positive means received and negative means paid. Every amount comes
        from the receipts listed below.{" "}
        {isZeroAmount(factAmount(loan, "backstopAbsorbed"))
          ? null
          : "The debt that moved to the backstop comes from the pool's bad-debt record in the closing receipt, converted to USDC at the pool's debt rate in the same receipt. "}
        The shares are test shares (GATED)
        {isLocal ? "" : ", shown as TGATE on Stellar Expert"}. No real issuer, buyer or lender took
        part. No outside audit was done. Exported{" "}
        <time dateTime={evidence.exportedAt}>
          {formatTime(evidence.exportedAt)}
        </time>
        .
      </p>

      <section className="loan-section" aria-labelledby="loan-steps-title">
        <div className="loan-section-head">
          <h2 id="loan-steps-title">The steps, in order</h2>
          <p>
            {isLocal
              ? "Local test run. These hashes have no public explorer."
              : "Each transaction opens on Stellar Expert and on Horizon, Stellar's own record of it."}
          </p>
        </div>
        <ol className="loan-steps">
          {loan.steps.map((step, index) => {
            const url = explorerUrlFor(evidence, step.txHash);
            const horizon = horizonUrlFor(evidence, step.txHash);
            const isKey = index === keyIndex;
            const short = shortHash(step.txHash);
            return (
              <li
                key={`${step.txHash}-${index}`}
                id={`loan-step-${index + 1}`}
                className={`loan-step ${isKey ? "loan-step-key" : ""}`}
              >
                <span className="loan-step-number" aria-hidden="true">
                  {index + 1}
                </span>
                <div className="loan-step-body">
                  <div className="loan-step-head">
                    <h3>{plainStepLabel(loan, step)}</h3>
                    {isKey ? (
                      <span className="loan-step-key-badge">Key step</span>
                    ) : null}
                  </div>
                  <p className="loan-step-meta">
                    <span className="loan-step-technical">
                      {plainRecordLabel(step.label)}
                    </span>
                    <span aria-hidden="true"> · </span>
                    <time dateTime={step.time}>{formatTime(step.time)}</time>
                    <span aria-hidden="true"> · </span>
                    <span>Ledger {step.ledger}</span>
                    <span aria-hidden="true"> · </span>
                    <code title={step.txHash}>{short}</code>
                    {url ? (
                      <>
                        <span aria-hidden="true"> · </span>
                        <a
                          className="loan-tx-link"
                          href={url}
                          target="_blank"
                          rel="noreferrer"
                          title={`Open transaction ${step.txHash} on Stellar Expert`}
                          aria-label={`View transaction ${short} on Stellar Expert (opens in a new tab)`}
                        >
                          View transaction
                          <span aria-hidden="true"> ↗</span>
                        </a>
                      </>
                    ) : null}
                    {horizon ? (
                      <>
                        <span aria-hidden="true"> · </span>
                        <a
                          className="loan-tx-link"
                          href={horizon}
                          target="_blank"
                          rel="noreferrer"
                          title={`Open transaction ${step.txHash} on Horizon`}
                          aria-label={`View transaction ${short} on Horizon (opens in a new tab)`}
                        >
                          Horizon
                          <span aria-hidden="true"> ↗</span>
                        </a>
                      </>
                    ) : null}
                  </p>
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {repayment ? <DebtPayment evidence={evidence} repayment={repayment} /> : null}

      <section className="loan-section" aria-labelledby="loan-net-title">
        <div className="loan-section-head">
          <h2 id="loan-net-title">Who paid and who received</h2>
          <p>Net result of the steps above for each party, in each unit.</p>
        </div>
        <div className="loan-table-scroll">
          <table className="loan-table">
            <thead>
              <tr>
                <th scope="col">Party</th>
                {units.map((unit) => (
                  <th scope="col" key={unit}>
                    {unit}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {orderedParties.map((party) => {
                const line = loan.net[party];
                const label =
                  party === "lenders" && ending === "liquidated"
                    ? "Lending pool"
                    : party === "stranger"
                      ? partyLabel(party)
                      : line?.label ?? partyLabel(party);
                return (
                  <tr key={party}>
                    <th scope="row">{label}</th>
                    {units.map((unit) => {
                      const value = line?.amounts[unit] ?? "0";
                      const numeric = !isZeroAmount(absoluteAmount(value));
                      return (
                        <td
                          key={unit}
                          className={
                            numeric
                              ? value.startsWith("-")
                                ? "loan-net-paid"
                                : "loan-net-received"
                              : "loan-net-zero"
                          }
                        >
                          {formatMovement(value, unit, shortPlaces(value, unit))}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <details className="loan-paid-details">
          <summary>Exact amounts, seven decimals</summary>
          <ul className="loan-paid-net">
            {orderedParties.map((party) => (
              <li key={party}>
                <strong>{partyLabel(party)}:</strong>{" "}
                {formatNetLine(loan.net[party], units, true)}
              </li>
            ))}
          </ul>
        </details>
      </section>

      <div className="loan-detail-grid">
        <section className="loan-section" aria-labelledby="loan-facts-title">
          <div className="loan-section-head">
            <h2 id="loan-facts-title">Plain facts</h2>
            <p>Amounts with units, worked out from the receipts.</p>
          </div>
          <dl className="loan-facts">
            {shownFacts.map((fact) => (
              <div key={fact.id} className="loan-fact">
                <dt>{fact.label}</dt>
                <dd>
                  {isNegativeAmount(fact.amount) ? "-" : ""}
                  {short(fact.amount)} {fact.unit}
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <details className="loan-section loan-accounts">
          <summary>Accounts</summary>
          <p className="loan-accounts-note">
            Every account below is run by our team.
          </p>
          <ul className="loan-roles">
            {loan.roles.map((role) => (
              <li key={role.role}>
                <span className="loan-role-name">{roleLabel(role.role)}</span>
                <code title={role.address}>{role.address}</code>
                {role.note ? (
                  <span className="loan-role-note">
                    {plainRecordLabel(role.note)}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      </div>
    </article>
  );
}

function PaidTransaction({
  evidence,
  txHash,
  what,
}: {
  evidence: LoanEvidenceFile;
  txHash: string;
  what: string;
}) {
  const url = explorerUrlFor(evidence, txHash);
  return (
    <>
      <code title={txHash}>{shortHash(txHash)}</code>
      {url ? (
        <>
          {" "}
          <a
            className="loan-tx-link"
            href={url}
            target="_blank"
            rel="noreferrer"
            aria-label={`View ${what} transaction ${shortHash(txHash)} on Stellar Expert (opens in a new tab)`}
          >
            View transaction
            <span aria-hidden="true"> ↗</span>
          </a>
        </>
      ) : null}
    </>
  );
}

function PaidBuyerTable({ evidence }: { evidence: LoanEvidenceFile }) {
  const quoteLoans = evidence.quoteLoans;
  if (!quoteLoans) return null;
  const parties: PartyKey[] = ["borrower", "buyer", "lenders", "issuer"];
  const orderedUnits: TokenUnit[] = ["USDC", "GATED"];
  const auctionShares = short(netOf(quoteLoans.loans.liquidated, "buyer", "GATED"));
  const clawbackNet = netOf(quoteLoans.loans.clawback, "buyer", "USDC");
  const clawbackFee = quoteLoans.loans.clawback.fee.amount;
  const terms = quoteLoans.terms;
  const sharePrice = Number(terms.sharePrice);
  const takeoverPrice = Number(terms.takeoverPrice);
  const fallPercent =
    sharePrice > 0 ? (1 - takeoverPrice / sharePrice) * 100 : 0;
  const fallLabel =
    fallPercent >= 0.1 ? fallPercent.toFixed(1) : fallPercent.toFixed(2);
  const { fee, daysQuoted } = quoteLoans.loans.repaid;
  const sameFee = LOAN_ENDINGS.every(
    (ending) =>
      quoteLoans.loans[ending].fee.amount === fee.amount &&
      quoteLoans.loans[ending].daysQuoted === daysQuoted,
  );
  const paidSentence = `A buyer locked ${short(terms.reserve.amount)} test USDC in each loan. ${
    sameFee
      ? `The borrower paid ${formatFixedAmount(fee.amount, 2)} USDC for ${daysQuoted === 1 ? "one day" : `${daysQuoted} days`} each time.`
      : "The borrower paid the fees in the table."
  }`;
  const failedAttempts = LOAN_ENDINGS.flatMap((ending) =>
    quoteLoans.loans[ending].failedAttempts.map((failed) => ({ ending, ...failed })),
  );
  const { untilUnfreeze } = quoteLoans.loans.frozen;
  const closedOutside = LOAN_ENDINGS.filter(
    (ending) => quoteLoans.loans[ending].closed.by === "outsider",
  );
  const position = (amount: string) =>
    `${isNegativeAmount(amount) ? "down" : "ahead"} by about ${formatFixedAmount(absoluteAmount(amount), 0)} USDC`;
  return (
    <article className="loan-panel loan-paid" aria-labelledby="loan-headline">
      <div className="loan-intro">
        <h1 id="loan-headline">The fee a paid buyer earned, and the cash it lost when the shares were taken back.</h1>
        <p className="loan-why">
          One buyer locked the reserve for each loan and was paid a fee. The fee
          is paid in full when the loan opens and is not refunded if the borrower
          repays early.
        </p>
        <p className="loan-why">
          The share price is a mock that our team sets.
        </p>
      </div>
      <section className="loan-outcome-card" aria-label="Result">
        <p>The lenders were repaid in full.</p>
        <p>{paidSentence}</p>
        <p>
          The buyer was paid {formatFixedAmount(clawbackFee, 2)} USDC and still
          ended {formatFixedAmount(absoluteAmount(clawbackNet), 2)} USDC{" "}
          {isNegativeAmount(clawbackNet) ? "down" : "ahead"} on the taken-back
          loan. The fee is paid for taking the risk and does not cover the loss.
          A real buyer would need a legal claim on the borrower or limits on the
          issuer.
        </p>
        {untilUnfreeze ? (
          <p>
            On the frozen loan, the buyer was{" "}
            {formatFixedAmount(absoluteAmount(untilUnfreeze.USDC), 2)} USDC down
            with {short(untilUnfreeze.frozenShares)} shares still frozen, until
            the issuer lifted the freeze.
          </p>
        ) : null}
        <p>
          If the share price falls about {fallLabel}% (to {terms.takeoverPrice} or
          lower), anyone can start an auction and then close the loan. Unless a
          bidder takes them first, the buyer gets all the shares for the debt.
        </p>
      </section>
      <div className="loan-table-scroll">
        <table className="loan-table loan-paid-table">
          <thead>
            <tr>
              <th scope="col">Ending</th>
              <th scope="col">Fee</th>
              <th scope="col">Loan open for</th>
              <th scope="col">Cash locked for</th>
              <th scope="col">Closed by</th>
              {parties.map((party) => (
                <th scope="col" key={party}>
                  {partyLabel(party)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {LOAN_ENDINGS.map((ending) => {
              const loan = quoteLoans.loans[ending];
              return (
                <tr key={ending}>
                  <th scope="row">{PAID_ENDING_LABELS[ending]}</th>
                  <td data-label="Fee">
                    {formatFixedAmount(loan.fee.amount, 2)} {loan.fee.unit} for{" "}
                    {formatDuration(loan.daysQuoted * 86_400_000)}
                  </td>
                  <td data-label="Loan open for">
                    {formatDuration(loan.heldSeconds * 1000)}
                  </td>
                  <td data-label="Cash locked for">
                    {formatDuration(loan.lockedSeconds * 1000)}
                  </td>
                  <td data-label="Closed by">{CLOSER_LABELS[loan.closed.by]}</td>
                  {parties.map((party) => (
                    <td key={party} data-label={partyLabel(party)}>
                      {formatNetLine(loan.net[party], orderedUnits, false)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="loan-paid-summary">
        The buyer's cash is locked from the quote until the first payout, so for
        longer than the loan is open.{" "}
        {quoteLoans.loans.liquidated.valuations.length > 0
          ? `On the loan closed during an auction, nobody bid, so the buyer got all ${auctionShares} shares. On paper, at the mock price, it is ${quoteLoans.loans.liquidated.valuations
              .map(
                ({ sharePrice: price, values }) =>
                  `${position(values.buyer ?? "0")} with shares at ${price}`,
              )
              .join(" and ")}. No share was sold. `
          : null}
        After a take-back, the buyer is {position(clawbackNet)}.
      </p>
      {closedOutside.length > 0 ? (
        <p className="loan-paid-summary">
          An account outside the run closed{" "}
          {closedOutside.length === 1 ? "this loan" : "these loans"}:{" "}
          {closedOutside.map((ending) => PAID_ENDING_LABELS[ending]).join(", ")}. The
          file does not say whose account it is. It may be our own keeper.
        </p>
      ) : null}
      {failedAttempts.length > 0 ? (
        <section className="loan-section" aria-labelledby="loan-failed-title">
          <div className="loan-section-head">
            <h2 id="loan-failed-title">Failed attempts</h2>
            <p>These were run again. The table shows only the try that counted.</p>
          </div>
          <ul className="loan-paid-failed">
            {failedAttempts.map(({ ending, attempt, reason, txHash }) => (
              <li key={`${ending}-${attempt}`}>
                <strong>
                  {PAID_ENDING_LABELS[ending]}, attempt {attempt}:
                </strong>{" "}
                {FAILED_ATTEMPTS[reason]}
                {txHash !== null ? (
                  <>
                    {" "}
                    <PaidTransaction evidence={evidence} txHash={txHash} what="failed attempt" />
                  </>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <details className="loan-paid-details">
        <summary>Full paid figures, seven decimals</summary>
        {LOAN_ENDINGS.map((ending) => {
          const loan = quoteLoans.loans[ending];
          return (
            <section key={ending} className="loan-paid-detail">
              <h3>{PAID_ENDING_LABELS[ending]}</h3>
              <p>
                Fee {formatFixedAmount(loan.fee.amount, 7)} USDC. Quoted for{" "}
                {loan.daysQuoted} day{loan.daysQuoted === 1 ? "" : "s"}. The loan
                opened and the fee was paid{" "}
                <time dateTime={loan.feePaid.at}>{formatTime(loan.feePaid.at)}</time>{" "}
                in <PaidTransaction evidence={evidence} txHash={loan.feePaid.txHash} what="fee" />.
              </p>
              <p>
                Closed{" "}
                <time dateTime={loan.closed.at}>{formatTime(loan.closed.at)}</time>{" "}
                in <PaidTransaction evidence={evidence} txHash={loan.closed.txHash} what="closing" />.
              </p>
              <ul className="loan-paid-net">
                {parties.map((party) => (
                  <li key={party}>
                    <strong>{partyLabel(party)}:</strong>{" "}
                    {formatNetLine(loan.net[party], orderedUnits, true)}
                  </li>
                ))}
              </ul>
              {loan.valuations.map((valuation) => (
                <p key={`${ending}-${valuation.sharePrice}`}>
                  On paper, at a mock share price of {valuation.sharePrice} ({valuation.when}, set in{" "}
                  <PaidTransaction evidence={evidence} txHash={valuation.priceTx} what="price" />):{" "}
                  {parties
                    .map(
                      (party) =>
                        `${partyLabel(party)} ${formatFixedAmount(
                          valuation.values[party] ?? "0",
                          7,
                        )} USDC`,
                    )
                    .join(", ")}
                  .
                </p>
              ))}
            </section>
          );
        })}
      </details>
    </article>
  );
}

function SourceDetails({ evidence }: { evidence: LoanEvidenceFile }) {
  const contracts = Object.entries(evidence.contracts);
  const hashes = Object.entries(evidence.wasmHashes);
  return (
    <details className="loan-source">
      <summary>File details</summary>
      {evidence.fixtureNote ? (
        <p className="loan-source-note">{evidence.fixtureNote}</p>
      ) : null}
      <dl>
        <div>
          <dt>Network</dt>
          <dd>{evidence.network}</dd>
        </div>
        <div>
          <dt>Runs last updated</dt>
          <dd>
            <time dateTime={evidence.generatedAt}>
              {formatTime(evidence.generatedAt)}
            </time>
          </dd>
        </div>
        <div>
          <dt>Exported</dt>
          <dd>
            <time dateTime={evidence.exportedAt}>
              {formatTime(evidence.exportedAt)}
            </time>
          </dd>
        </div>
        <div>
          <dt>Source revision</dt>
          <dd>
            <code>{evidence.sourceRevision}</code>
          </dd>
        </div>
        <div>
          <dt>Demo verifier</dt>
          <dd>
            {evidence.verifier.demo.result}, {evidence.verifier.demo.checks.passed}{" "}
            of {evidence.verifier.demo.checks.total} checks
            {evidence.verifier.demo.pending
              ? ` passed, waiting for ${evidence.verifier.demo.pending.join(", ")}`
              : ""}
            , run <code>{evidence.verifier.demo.run}</code>
          </dd>
        </div>
        <div>
          <dt>Issuer verifier</dt>
          <dd>
            {evidence.verifier.issuer.result},{" "}
            {evidence.verifier.issuer.checks.passed} of{" "}
            {evidence.verifier.issuer.checks.total} checks, run{" "}
            <code>{evidence.verifier.issuer.run}</code>
          </dd>
        </div>
        {evidence.verifier.quote ? (
          <div>
            <dt>Quote verifier</dt>
            <dd>
              {evidence.verifier.quote.result},{" "}
              {evidence.verifier.quote.checks.passed} of{" "}
              {evidence.verifier.quote.checks.total} checks, run{" "}
              <code>{evidence.verifier.quote.run}</code>
            </dd>
          </div>
        ) : null}
        {contracts.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>
              <code>{value}</code>
            </dd>
          </div>
        ))}
        {hashes.map(([name, value]) => (
          <div key={name}>
            <dt>wasm {name}</dt>
            <dd>
              <code>{value}</code>
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export interface LoanEvidencePageProps {
  rawEvidence?: unknown;
  initialLoan?: string | null;
  runLoans?: RunLoans;
}

export default function LoanEvidencePage({
  rawEvidence,
  initialLoan,
  runLoans = embeddedRunLoans(),
}: LoanEvidencePageProps) {
  const raw = rawEvidence === undefined ? embeddedLoanEvidence() : rawEvidence;
  const view = useMemo(() => parseLoanEvidence(raw), [raw]);
  const search =
    initialLoan !== undefined
      ? null
      : typeof window === "undefined"
        ? null
        : window.location.search;
  const asked =
    initialLoan !== undefined
      ? initialLoan
      : search
        ? new URLSearchParams(search).get("loan")
        : null;
  const known = parseTab(asked, view.evidence?.quoteLoans != null);
  const selected = known ?? "frozen";
  const header = (
    <header className="site-header loan-evidence-header">
      <div className="header-inner">
        <a className="brand" href="/" aria-label="Perihelion home">
          <LogoMark />
          <div className="brand-copy">
            <div className="brand-name">Perihelion</div>
            <div className="brand-sub">Covered loans on Stellar</div>
          </div>
        </a>
        <div className="header-status">
          <a className="header-evidence" href="/security">
            Security
          </a>
          <a className="header-evidence" href="/docs">
            Docs
          </a>
          <a className="btn btn-small btn-header" href="/app">
            {sandboxAvailable() ? "Open app" : "Loan console"}
          </a>
        </div>
      </div>
    </header>
  );
  if (view.status === "missing") {
    return (
      <div className="loan-evidence-shell">
        <a className="skip-link" href="#loan-evidence-main">
          Skip to content
        </a>
        {header}
        <main
          className="loan-evidence loan-evidence-empty"
          id="loan-evidence-main"
          tabIndex={-1}
        >
          <div className="loan-disclosure" role="note">
            Stellar testnet. Test assets, a mock price, accounts run by our
            team.
          </div>
          <div className="loan-intro">
            <h1>The loans have not run yet.</h1>
            <p className="loan-why">
              No verified loan evidence file is loaded. Once the four runs pass
              verification, this page will show each ending with its steps,
              transactions and net result for every party.
            </p>
          </div>
          <section
            className="loan-section"
            aria-labelledby="loan-empty-endings-title"
          >
            <div className="loan-section-head">
              <h2 id="loan-empty-endings-title">
                What the four loans will show
              </h2>
              <p>No result is shown until the runs pass verification.</p>
            </div>
            <ul className="loan-empty-endings">
              {TAB_ORDER.map((ending) => (
                <li key={ending} className="loan-empty-ending">
                  <h3>{ENDING_LABELS[ending]}</h3>
                  <p>{EMPTY_ENDINGS[ending]}</p>
                </li>
              ))}
            </ul>
            <p className="loan-outcome-note">
              Each ending will show the result in plain words, every step with
              its transaction link, who paid and who received, plain facts and
              the accounts.
            </p>
          </section>
          <section
            className="loan-section"
            aria-labelledby="loan-empty-proven-title"
          >
            <div className="loan-section-head">
              <h2 id="loan-empty-proven-title">What is proven today</h2>
              <p>Read-only pages with the evidence that exists now.</p>
            </div>
            <ul className="loan-empty-links">
              <li>
                <a href="/status">Testnet status and recorded transactions</a>
                <span>
                  What has run on Stellar testnet so far, with links to the
                  public transactions, and what is still pending.
                </span>
              </li>
              <li>
                <a href="/security">
                  What the contracts enforce and the tests that prove it
                </a>
                <span>
                  Local tests against pinned Blend contracts, including frozen
                  and taken-back shares.
                </span>
              </li>
              <li>
                <a href="/how-it-works">How a covered loan works</a>
                <span>
                  The steps from locked cash to repayment or a close.
                </span>
              </li>
            </ul>
          </section>
        </main>
      </div>
    );
  }
  if (view.status === "invalid" || !view.evidence) {
    return (
      <div className="loan-evidence-shell">
        <a className="skip-link" href="#loan-evidence-main">
          Skip to content
        </a>
        {header}
        <main className="loan-evidence" id="loan-evidence-main" tabIndex={-1}>
          <div className="panel loan-missing">
            <h1>Evidence is not available.</h1>
            <p>
              The loan evidence file did not pass its checks, so no result is
              shown.
            </p>
          </div>
        </main>
      </div>
    );
  }
  const evidence = view.evidence;
  const tabs: ReadonlyArray<readonly [LoanTab, string]> = [
    ...TAB_ORDER.map((ending) => [ending, ENDING_LABELS[ending]] as const),
    ...(evidence.quoteLoans ? ([["paid", "Paid buyer"]] as const) : []),
  ];
  const networkNote = `${
    evidence.network === "testnet"
      ? "Stellar testnet."
      : "Local test data, not Stellar testnet."
  } Test assets, a mock price, ${
    selected === "paid"
      ? "and our team runs every account in the run."
      : "accounts run by our team."
  }`;
  return (
    <div className="loan-evidence-shell">
      <a className="skip-link" href="#loan-evidence-main">
        Skip to content
      </a>
      {header}
      <main className="loan-evidence" id="loan-evidence-main" tabIndex={-1}>
        <div className="loan-disclosure" role="note">
          {networkNote}
        </div>
        {asked && !known ? (
          <p className="loan-outcome-note" role="status">
            We have no loan of that name. This is the frozen one.
          </p>
        ) : null}
        <nav className="loan-tabs" aria-label="Loan endings">
          {tabs.map(([tab, label]) => (
            <a
              key={tab}
              href={`/app?loan=${tab}`}
              className={`loan-tab ${selected === tab ? "active" : ""}`}
              aria-current={selected === tab ? "page" : undefined}
            >
              {label}
            </a>
          ))}
        </nav>
        {selected === "paid" ? (
          <PaidBuyerTable evidence={evidence} />
        ) : (
          <LoanPanel
            evidence={evidence}
            ending={selected}
            debtRepayment={runLoans.debtRepayment}
          />
        )}
        <SourceDetails evidence={evidence} />
      </main>
    </div>
  );
}
