import { useMemo } from "react";
import { LogoMark } from "./components/icons";
import {
  absoluteAmount,
  factAmount,
  headlineFor,
  isNegativeAmount,
  lendersRepaidInFull,
} from "./lib/loan-evidence-view";
import {
  ENDING_LABELS,
  LOAN_ENDINGS,
  embeddedLoanEvidence,
  explorerUrlFor,
  parseLoanEvidence,
  type LoanEnding,
  type LoanEvidenceFile,
  type LoanEvidenceRecord,
  type LoanFact,
  type LoanStep,
  type NetLine,
  type PartyKey,
  type StepKind,
  type TokenUnit,
} from "./lib/loan-evidence";

const TAB_ORDER: readonly LoanEnding[] = [
  "frozen",
  "repaid",
  "liquidated",
  "clawback",
];

const WHY_IT_MATTERS: Record<LoanEnding, string> = {
  repaid:
    "This is one of the two ordinary endings. The borrower repaid the loan and took back the shares.",
  liquidated:
    "The price falls and Blend opens an auction. A bidder takes over debt and the loan receipt. The shares stay out of Blend, and the bidder needs the issuer's approval to receive them.",
  frozen:
    "The shares could not move, so nobody could sell them to repay the loan. It closed anyway, because the buyer's cash was locked before the loan started.",
  clawback:
    "The shares were gone, so there was nothing to sell. It closed anyway, because the buyer's cash was locked before the loan started.",
};

const KEY_STEP: Record<LoanEnding, StepKind> = {
  repaid: "repay",
  liquidated: "liquidation",
  frozen: "freeze",
  clawback: "clawback",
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

function parseEnding(value: string | null | undefined): LoanEnding {
  if (value && (LOAN_ENDINGS as readonly string[]).includes(value)) {
    return value as LoanEnding;
  }
  return "frozen";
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

function formatSigned(amount: string): string {
  if (amount === "0" || amount === "-0") return "0";
  return amount.startsWith("-") ? amount : `+${amount}`;
}

function isZeroAmount(amount: string): boolean {
  return /^0+(?:\.0+)?$/.test(amount);
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds} second${totalSeconds === 1 ? "" : "s"}`;
  }
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} day${days === 1 ? "" : "s"}`);
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  if (seconds > 0 && days === 0) {
    parts.push(`${seconds} second${seconds === 1 ? "" : "s"}`);
  }
  return parts.slice(0, 2).join(" ") || "0 seconds";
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

function plainStepLabel(loan: LoanEvidenceRecord, step: LoanStep): string {
  const reserve = factAmount(loan, "reserve");
  const borrowed = factAmount(loan, "borrowed");
  const collateral = factAmount(loan, "collateral");
  const buyerReturned = factAmount(loan, "buyerReturned");
  const buyerShares = factAmount(loan, "buyerShares");
  const sharesTakenBack = factAmount(loan, "sharesTakenBack");
  switch (step.kind) {
    case "open":
      return `The buyer locks ${reserve} USDC for this loan`;
    case "authorize":
      return step.label.toLowerCase().includes("bidder")
        ? "The issuer approves the bidder to hold the shares"
        : "The issuer approves this loan's account to hold the shares";
    case "borrow":
      return `The borrower puts in ${collateral} shares and receives ${borrowed} USDC`;
    case "repay":
      return `The borrower repays the loan and takes back the ${collateral} shares`;
    case "price":
      return "The mock price of the shares drops";
    case "auction":
      return "A liquidation auction starts for the shares";
    case "bidder_supply": {
      const supply = loan.flows.find(
        (flow) => flow.step === "bidder_supply" && flow.unit === "USDC",
      )?.amount;
      return supply
        ? `The bidder puts up ${supply} USDC for the auction`
        : "The bidder puts up USDC for the auction";
    }
    case "liquidation":
      return "The bidder buys at the auction and takes over part of the debt";
    case "settle": {
      if (loan.ending !== "liquidated") {
        return "A stranger closes the loan. The locked cash repays the lenders.";
      }
      const paid = absoluteAmount(netOf(loan, "buyer", "USDC"));
      const moved = factAmount(loan, "backstopAbsorbed");
      return isZeroAmount(moved)
        ? `A stranger closes the loan. The locked cash repays the ${paid} USDC still owed.`
        : `A stranger closes the loan. The locked cash repays ${paid} USDC of the debt, and Blend's backstop takes on the ${moved} USDC still owed.`;
    }
    case "claim":
      return `The buyer takes back ${buyerReturned} USDC and receives ${buyerShares} shares`;
    case "claim_cash":
      return `The buyer takes back the unused ${buyerReturned} USDC`;
    case "claim_shares":
      return `The buyer receives the ${buyerShares} shares`;
    case "freeze":
      return "The issuer freezes the shares";
    case "reauthorize":
      return "The issuer lifts the freeze";
    case "clawback":
      return `The issuer takes back the ${sharesTakenBack} shares`;
    case "fund_stranger":
      return "A holder funds the stranger's account";
    case "register":
      return "The redeemer registers for the receipt payout";
    case "bidder_withdraw":
      return "The bidder repays the debt it took over and withdraws the receipt";
    case "redeem_request":
      return "The bidder asks to redeem the receipt for shares";
    case "redeem_complete": {
      const bidderShares = netOf(loan, "bidder", "GATED");
      return bidderShares !== "0" && bidderShares !== "-0"
        ? `The bidder receives ${bidderShares} shares from the redemption`
        : "The redemption completes";
    }
    default:
      return step.label;
  }
}

function netOf(
  loan: { net: Partial<Record<PartyKey, NetLine>> },
  party: PartyKey,
  unit: TokenUnit,
): string {
  return loan.net[party]?.amounts[unit] ?? "0";
}

function formatFixedAmount(amount: string, decimals: number): string {
  const isZero = /^-?0+(?:\.0+)?$/.test(amount);
  if (isZero) {
    return decimals > 0 ? `0.${"0".repeat(decimals)}` : "0";
  }
  const negative = amount.startsWith("-");
  const body = negative ? amount.slice(1) : amount;
  const [whole = "0", fraction = ""] = body.split(".");
  const padded = (fraction + "0".repeat(decimals + 1)).slice(0, decimals + 1);
  const kept = padded.slice(0, decimals);
  const roundUp = Number(padded[decimals] ?? "0") >= 5;
  let units = BigInt((whole || "0") + kept);
  if (roundUp) units += 1n;
  if (units === 0n) {
    return decimals > 0 ? `0.${"0".repeat(decimals)}` : "0";
  }
  const digits = units.toString().padStart(decimals + 1, "0");
  const wholePart = decimals ? digits.slice(0, -decimals) : digits;
  const fractionPart = decimals ? digits.slice(-decimals) : "";
  const grouped = wholePart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${decimals ? `.${fractionPart}` : ""}`;
}

function formatMovement(amount: string, unit: TokenUnit, decimals: number): string {
  if (/^-?0+(?:\.0+)?$/.test(amount)) return "0";
  const negative = amount.startsWith("-");
  const body = formatFixedAmount(negative ? amount.slice(1) : amount, decimals);
  return `${negative ? "-" : "+"}${body} ${unit}`;
}

function formatNetLine(
  entry: NetLine | undefined,
  units: readonly TokenUnit[],
  decimals = 7,
): string {
  if (!entry) return "0";
  const parts: string[] = [];
  for (const unit of units) {
    const value = entry.amounts[unit];
    if (value === undefined || /^-?0+(?:\.0+)?$/.test(value)) continue;
    const places = unit === "USDC" ? decimals : decimals === 7 ? 7 : 0;
    parts.push(formatMovement(value, unit, places));
  }
  return parts.length > 0 ? parts.join(", ") : "0";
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
      return "Stranger";
    case "bidder":
      return "Bidder";
    case "cover":
      return "Redemption pool";
  }
}

function roleLabel(role: string): string {
  if (role === "lenders") return "Lenders";
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function GoodNews({ loan }: { loan: LoanEvidenceRecord }) {
  if (loan.ending === "liquidated") {
    return <p>The loan closed through the liquidation auction.</p>;
  }
  if (lendersRepaidInFull(loan)) {
    return <p>The lenders were repaid in full.</p>;
  }
  return <p>The lenders were not repaid in full.</p>;
}

function Limits({ loan }: { loan: LoanEvidenceRecord }) {
  const reserve = factAmount(loan, "reserve");
  const borrowed = factAmount(loan, "borrowed");
  const collateral = factAmount(loan, "collateral");
  const buyerReturned = factAmount(loan, "buyerReturned");
  const buyerShares = factAmount(loan, "buyerShares");
  const lendersNet = factAmount(loan, "lendersNet");
  const backstopAbsorbed = factAmount(loan, "backstopAbsorbed");
  const sharesTakenBack = factAmount(loan, "sharesTakenBack");
  const buyerNet = absoluteAmount(netOf(loan, "buyer", "USDC"));
  const strangerNet = absoluteAmount(netOf(loan, "stranger", "USDC"));
  const hasStrangerCost = strangerNet !== "0" && strangerNet !== "0.0000000";
  const duration = loanOpenDuration(loan);
  const lasted = duration ? ` for a loan that lasted ${duration}` : "";
  const openFor = duration ? ` The loan was open for ${duration}.` : "";
  switch (loan.ending) {
    case "repaid": {
      const interest = absoluteAmount(netOf(loan, "borrower", "USDC"));
      return (
        <p>
          {interest === "0"
            ? `The borrower repaid the principal and got the ${collateral} shares back.`
            : `The borrower paid ${interest} USDC in interest${lasted} and got the ${collateral} shares back.`}{" "}
          The pool interest is far below a real market.
        </p>
      );
    }
    case "liquidated":
      return (
        <p>
          The buyer paid {reserve} USDC and got back {buyerReturned} USDC and{" "}
          {buyerShares} shares. The borrower gave up {collateral} shares and kept{" "}
          {borrowed} USDC.
          {openFor}
          {isZeroAmount(backstopAbsorbed)
            ? null
            : ` The locked cash repaid only its part of the debt, ${buyerNet} USDC. The ${backstopAbsorbed} USDC still owed moved to Blend's backstop, the pool's safety fund, which took on the debt but did not pay it in this loan. For the lenders, this means the backstop now owes their pool that ${backstopAbsorbed} USDC, and they lose it if the backstop cannot pay.`}
        </p>
      );
    case "frozen":
      return (
        <p>
          The buyer paid {buyerNet} USDC and received {buyerShares} shares only
          after the issuer lifted the freeze. The borrower gave up {collateral}{" "}
          shares and kept {borrowed} USDC. The lenders received {lendersNet}{" "}
          USDC in interest{lasted}.
        </p>
      );
    case "clawback":
      return (
        <p>
          The buyer lost {buyerNet} USDC and got nothing back. The issuer took
          back {sharesTakenBack} shares. The borrower gave up {collateral}{" "}
          shares and kept {borrowed} USDC.
          {hasStrangerCost
            ? ` The stranger paid ${strangerNet} USDC to close the loan. That is the interest${lasted}.`
            : openFor}
        </p>
      );
  }
}

function LoanPanel({
  evidence,
  ending,
}: {
  evidence: LoanEvidenceFile;
  ending: LoanEnding;
}) {
  const loan = evidence.loans[ending];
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
  const keyStep = keyIndex >= 0 ? loan.steps[keyIndex] : null;
  return (
    <article className="loan-panel" aria-labelledby="loan-headline">
      <div className="loan-intro">
        <h1 id="loan-headline">{headlineFor(loan)}</h1>
        <p className="loan-why">{WHY_IT_MATTERS[ending]}</p>
        {keyStep ? (
          <p className="loan-key-step">
            <span className="loan-key-step-tag">Key step</span>
            <span>{plainStepLabel(loan, keyStep)}</span>
            <a href={`#loan-step-${keyIndex + 1}`}>See step {keyIndex + 1}</a>
          </p>
        ) : null}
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
      <div className="loan-outcomes">
        <section className="loan-outcome-card" aria-label="What worked">
          <div className="loan-outcome-kicker">What worked</div>
          <GoodNews loan={loan} />
        </section>
        <section className="loan-outcome-card" aria-label="What it cost">
          <div className="loan-outcome-kicker">What it cost</div>
          <Limits loan={loan} />
        </section>
      </div>
      <p className="loan-outcome-note">
        Positive means received and negative means paid. Every amount comes
        from the receipts listed below.{" "}
        {isZeroAmount(factAmount(loan, "backstopAbsorbed"))
          ? null
          : "The debt that moved to the backstop comes from the pool's bad-debt record in the closing receipt, converted to USDC at the pool's debt rate in the same receipt. "}
        The shares are test shares (GATED). No real issuer, buyer or lender took
        part. No outside audit was done. A stranger is a separate test account of
        ours. Exported{" "}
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
              : "Each transaction opens on Stellar Expert."}
          </p>
        </div>
        <ol className="loan-steps">
          {loan.steps.map((step, index) => {
            const url = explorerUrlFor(evidence, step.txHash);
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
                    <span className="loan-step-technical">{step.label}</span>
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
                  </p>
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      <section className="loan-section" aria-labelledby="loan-net-title">
        <div className="loan-section-head">
          <h2 id="loan-net-title">Who paid and who received</h2>
          <p>Net result for each party, in each unit.</p>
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
                    : line?.label ?? partyLabel(party);
                return (
                  <tr key={party}>
                    <th scope="row">{label}</th>
                    {units.map((unit) => {
                      const value = line?.amounts[unit] ?? "0";
                      const numeric = value !== "0" && value !== "-0";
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
                          {formatSigned(value)} {numeric ? unit : ""}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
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
                  {fact.amount} {fact.unit}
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
                  <span className="loan-role-note">{role.note}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      </div>
    </article>
  );
}

function PaidBuyerTable({ evidence }: { evidence: LoanEvidenceFile }) {
  const quoteLoans = evidence.quoteLoans;
  if (!quoteLoans) return null;
  const partyKeys = new Set<PartyKey>();
  const units = new Set<TokenUnit>();
  for (const ending of LOAN_ENDINGS) {
    const loan = quoteLoans.loans[ending];
    for (const party of Object.keys(loan.net) as PartyKey[]) partyKeys.add(party);
    for (const unit of Object.keys(loan.totals) as TokenUnit[]) units.add(unit);
  }
  const parties: PartyKey[] = [
    ...(["borrower", "buyer", "lenders", "issuer"] as PartyKey[]),
    ...([...partyKeys].filter(
      (party) =>
        !["borrower", "buyer", "lenders", "issuer"].includes(party),
    )),
  ];
  const orderedUnits: TokenUnit[] = ["USDC", "GATED", "NOTE"].filter((unit) =>
    units.has(unit as TokenUnit),
  ) as TokenUnit[];
  const clawbackBuyer = quoteLoans.loans.clawback.net.buyer?.amounts.USDC;
  const loss = clawbackBuyer !== undefined ? absoluteAmount(clawbackBuyer) : null;
  const clawbackFee = quoteLoans.loans.clawback.fee.amount;
  const terms = quoteLoans.terms;
  const sharePrice = Number(terms.sharePrice);
  const takeoverPrice = Number(terms.takeoverPrice);
  const fallPercent =
    sharePrice > 0 ? (1 - takeoverPrice / sharePrice) * 100 : 0;
  const fallLabel =
    fallPercent >= 0.1 ? fallPercent.toFixed(1) : fallPercent.toFixed(2);
  const paidSentence = `A buyer locked ${terms.reserve.amount} test USDC in each loan and was paid ${LOAN_ENDINGS.map(
    (ending) =>
      `${formatFixedAmount(quoteLoans.loans[ending].fee.amount, 2)} USDC for a ${quoteLoans.loans[ending].daysQuoted}-day loan`,
  ).join(", ")}.`;
  const repaidInFull = LOAN_ENDINGS.filter((ending) =>
    !isNegativeAmount(quoteLoans.loans[ending].net.lenders?.amounts.USDC),
  );
  const notRepaid = LOAN_ENDINGS.filter(
    (ending) => !repaidInFull.includes(ending),
  );
  const endingPhrase = (endings: readonly LoanEnding[]) =>
    endings
      .map((ending) => ENDING_LABELS[ending].toLowerCase())
      .join(", ")
      .replace(/, ([^,]*)$/, " and $1");
  const liquidatedValuations = quoteLoans.loans.liquidated.valuations;
  const valuationAt = (price: string) =>
    liquidatedValuations.find(
      (valuation) => Number(valuation.sharePrice) === Number(price),
    ) ?? null;
  const at90 = valuationAt("0.90");
  const at100 = valuationAt("1.00");
  const buyer90 = at90?.values.buyer;
  const buyer100 = at100?.values.buyer;
  const lossRounded = loss !== null ? Math.round(Number(loss)) : null;
  return (
    <section className="loan-section loan-paid" aria-labelledby="loan-paid-title">
      <div className="loan-section-head">
        <h2 id="loan-paid-title">Paid buyer</h2>
        <p>
          One buyer locked the reserve for each loan and was paid a fee. These
          are the quoted and held times and the net result for every party.
          The fee is paid in full when the loan opens and is not refunded if
          the borrower repays early.
        </p>
        <p>
          Our first integration target is WisdomTree&apos;s WTGX, because its
          rules match what we built and most funded accounts can sign for
          themselves. It can be sold or redeemed quickly, so the need there is
          narrow: an empty dealer inventory, a large position, or a holder who
          does not want to sell. The larger need is shares that take days or
          weeks to redeem. No issuer has joined yet.
        </p>
      </div>
      <div className="loan-outcomes">
        <section className="loan-outcome-card" aria-label="Lenders in the paid loans">
          <div className="loan-outcome-kicker">What worked</div>
          {repaidInFull.length === LOAN_ENDINGS.length ? (
            <>
              <p>The lenders were repaid in full.</p>
              <p>{paidSentence}</p>
            </>
          ) : repaidInFull.length === 0 ? (
            <>
              <p>The lenders were not repaid in full on any paid loan.</p>
              <p>{paidSentence}</p>
            </>
          ) : (
            <>
              <p>
                The lenders were repaid in full on the {endingPhrase(repaidInFull)}{" "}
                paid loans.
              </p>
              <p>{paidSentence}</p>
              {notRepaid.map((ending) => (
                <p key={ending}>
                  On the {ENDING_LABELS[ending].toLowerCase()} paid loan, the
                  lending pool was{" "}
                  {quoteLoans.loans[ending].net.lenders?.amounts.USDC ?? "0"}{" "}
                  USDC.
                </p>
              ))}
            </>
          )}
        </section>
        <section className="loan-outcome-card" aria-label="Buyer loss on take back">
          <div className="loan-outcome-kicker">What it cost</div>
          <p>
            {loss
              ? `The buyer was paid ${formatFixedAmount(clawbackFee, 2)} USDC and lost ${formatFixedAmount(loss, 2)} USDC on the taken-back loan. The fee does not price that risk. A real buyer would need a legal claim on the borrower or limits on the issuer.`
              : "The buyer lost the reserve on the taken-back loan and was paid no fee for it."}
          </p>
          <p>
            If the share price falls about {fallLabel}% (to{" "}
            {terms.takeoverPrice} or lower), anyone can close the loan and the
            buyer gets all the shares for the debt.
          </p>
        </section>
      </div>
      <div className="loan-table-scroll">
        <table className="loan-table loan-paid-table">
          <thead>
            <tr>
              <th scope="col">Ending</th>
              <th scope="col">Fee</th>
              <th scope="col">Days quoted</th>
              <th scope="col">Days held</th>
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
                  <th scope="row">{ENDING_LABELS[ending]}</th>
                  <td data-label="Fee">
                    {formatFixedAmount(loan.fee.amount, 2)} {loan.fee.unit}
                  </td>
                  <td data-label="Days quoted">{loan.daysQuoted}</td>
                  <td data-label="Days held">{loan.daysHeld}</td>
                  {parties.map((party) => (
                    <td key={party} data-label={partyLabel(party)}>
                      {formatNetLine(loan.net[party], orderedUnits, 2)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {at90 && at100 && buyer90 !== undefined && buyer100 !== undefined && lossRounded !== null ? (
        <p className="loan-paid-summary">
          With shares at {at90.sharePrice}, the buyer is ahead by about{" "}
          {Math.round(Math.abs(Number(buyer90)))} USDC. With shares at{" "}
          {at100.sharePrice}, by about {Math.round(Math.abs(Number(buyer100)))}{" "}
          USDC. After a take-back, the buyer is down by about {lossRounded} USDC.
        </p>
      ) : null}
      <details className="loan-paid-details">
        <summary>Full paid figures, seven decimals</summary>
        {LOAN_ENDINGS.map((ending) => {
          const loan = quoteLoans.loans[ending];
          return (
            <section key={ending} className="loan-paid-detail">
              <h3>{ENDING_LABELS[ending]}</h3>
              <p>
                Fee {formatFixedAmount(loan.fee.amount, 7)} USDC. Quoted for{" "}
                {loan.daysQuoted} day{loan.daysQuoted === 1 ? "" : "s"}, held for{" "}
                {formatDuration(loan.heldSeconds * 1000)} ({loan.daysHeld} day
                {loan.daysHeld === 1 ? "" : "s"} counted). Fee paid{" "}
                <time dateTime={loan.feePaid.at}>{formatTime(loan.feePaid.at)}</time>{" "}
                in transaction{" "}
                <code title={loan.feePaid.txHash}>{shortHash(loan.feePaid.txHash)}</code>
                .
              </p>
              <ul className="loan-paid-net">
                {parties.map((party) => (
                  <li key={party}>
                    <strong>{partyLabel(party)}:</strong>{" "}
                    {formatNetLine(loan.net[party], orderedUnits, 7)}
                  </li>
                ))}
              </ul>
              {loan.valuations.map((valuation) => (
                <p key={`${ending}-${valuation.sharePrice}`}>
                  At a share price of {valuation.sharePrice} ({valuation.when}):{" "}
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
    </section>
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
}

export default function LoanEvidencePage({
  rawEvidence,
  initialLoan,
}: LoanEvidencePageProps) {
  const raw = rawEvidence === undefined ? embeddedLoanEvidence() : rawEvidence;
  const view = useMemo(() => parseLoanEvidence(raw), [raw]);
  const search =
    initialLoan !== undefined
      ? null
      : typeof window === "undefined"
        ? null
        : window.location.search;
  const selected = parseEnding(
    initialLoan !== undefined
      ? initialLoan
      : search
        ? new URLSearchParams(search).get("loan")
        : null,
  );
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
            Loan console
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
  const networkNote =
    evidence.network === "testnet"
      ? "Stellar testnet. Test assets, a mock price, accounts run by our team."
      : "Local test data, not Stellar testnet. Test assets, a mock price, accounts run by our team.";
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
        <nav className="loan-tabs" aria-label="Loan endings">
          {TAB_ORDER.map((ending) => (
            <a
              key={ending}
              href={`/app?loan=${ending}`}
              className={`loan-tab ${selected === ending ? "active" : ""}`}
              aria-current={selected === ending ? "page" : undefined}
            >
              {ENDING_LABELS[ending]}
            </a>
          ))}
        </nav>
        <LoanPanel evidence={evidence} ending={selected} />
        <PaidBuyerTable evidence={evidence} />
        <SourceDetails evidence={evidence} />
      </main>
    </div>
  );
}
