import { useMemo } from "react";
import { LogoMark } from "./components/icons";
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
  type NetLine,
  type PartyKey,
  type TokenUnit,
} from "./lib/loan-evidence";

const TAB_ORDER: readonly LoanEnding[] = [
  "frozen",
  "repaid",
  "liquidated",
  "clawback",
];

const HEADLINES: Record<LoanEnding, string> = {
  repaid: "The borrower repaid the loan, and the lenders were repaid.",
  liquidated:
    "The price fell, the shares were sold at auction, and the loan closed.",
  frozen:
    "The issuer froze the shares, a stranger closed the loan, and the lenders were repaid.",
  clawback:
    "The issuer took the shares back, a stranger closed the loan, and the lenders were repaid.",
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

function absoluteAmount(amount: string | undefined): string {
  if (!amount) return "0";
  return amount.startsWith("-") ? amount.slice(1) : amount;
}

function factOf(loan: LoanEvidenceRecord, id: LoanFact["id"]): LoanFact {
  const found = loan.facts.find((fact) => fact.id === id);
  if (!found) throw new Error(`missing fact ${id}`);
  return found;
}

function factText(loan: LoanEvidenceRecord, id: LoanFact["id"]): string {
  const fact = factOf(loan, id);
  return `${fact.amount} ${fact.unit}`;
}

function netOf(
  loan: { net: Partial<Record<PartyKey, NetLine>> },
  party: PartyKey,
  unit: TokenUnit,
): string {
  return loan.net[party]?.amounts[unit] ?? "0";
}

function formatNetLine(entry: NetLine | undefined, units: readonly TokenUnit[]): string {
  if (!entry) return "0";
  const parts: string[] = [];
  for (const unit of units) {
    const value = entry.amounts[unit];
    if (value === undefined || value === "0") continue;
    parts.push(`${formatSigned(value)} ${unit}`);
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
  return <p>The lenders were repaid in full.</p>;
}

function Limits({ loan }: { loan: LoanEvidenceRecord }) {
  const buyerNet = absoluteAmount(netOf(loan, "buyer", "USDC"));
  const strangerNet = absoluteAmount(netOf(loan, "stranger", "USDC"));
  const hasStrangerCost = strangerNet !== "0" && strangerNet !== "0.0000000";
  switch (loan.ending) {
    case "repaid": {
      const interest = absoluteAmount(netOf(loan, "borrower", "USDC"));
      return (
        <p>
          {interest === "0"
            ? "The borrower repaid the principal and got the shares back."
            : `The borrower paid ${interest} USDC in interest and got the shares back.`}{" "}
          The pool interest is far below a real market.
        </p>
      );
    }
    case "liquidated":
      return (
        <p>
          The buyer paid {factText(loan, "reserve")} and got back{" "}
          {factText(loan, "buyerReturned")} and {factText(loan, "buyerShares")}.
          The lenders&apos; net was {netOf(loan, "lenders", "USDC")} USDC. The
          borrower kept {factText(loan, "borrowed")} and lost{" "}
          {factText(loan, "collateral")}.
        </p>
      );
    case "frozen":
      return (
        <p>
          The buyer paid {buyerNet} USDC and received{" "}
          {factText(loan, "buyerShares")} only after the issuer lifted the
          freeze. The borrower kept {factText(loan, "borrowed")} and lost{" "}
          {factText(loan, "collateral")}.
        </p>
      );
    case "clawback":
      return (
        <p>
          The buyer lost {buyerNet} USDC and got nothing back. The issuer took
          back {factText(loan, "sharesTakenBack")}. The borrower kept{" "}
          {factText(loan, "borrowed")} and lost {factText(loan, "collateral")}.
          {hasStrangerCost
            ? ` The stranger paid ${strangerNet} USDC to close the loan.`
            : ""}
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
  return (
    <article className="loan-panel" aria-labelledby="loan-headline">
      <h1 id="loan-headline">{HEADLINES[ending]}</h1>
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
        Positive means received and negative means paid. Every figure comes
        from the receipts listed below. No real issuer, buyer or lender took
        part. No outside audit was done.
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
            return (
              <li key={`${step.txHash}-${index}`} className="loan-step">
                <span className="loan-step-number" aria-hidden="true">
                  {index + 1}
                </span>
                <div className="loan-step-body">
                  <h3>{step.label}</h3>
                  <p className="loan-step-meta">
                    <time dateTime={step.time}>{formatTime(step.time)}</time>
                    <span aria-hidden="true"> · </span>
                    <span>Ledger {step.ledger}</span>
                    <span aria-hidden="true"> · </span>
                    {url ? (
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        title={step.txHash}
                      >
                        <code>{shortHash(step.txHash)}</code>
                      </a>
                    ) : (
                      <code title={step.txHash}>{shortHash(step.txHash)}</code>
                    )}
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
                return (
                  <tr key={party}>
                    <th scope="row">{line?.label ?? partyLabel(party)}</th>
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
            <p>Amounts with units, taken from the flows in the receipts.</p>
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

        <section className="loan-section" aria-labelledby="loan-roles-title">
          <div className="loan-section-head">
            <h2 id="loan-roles-title">The wallets</h2>
            <p>Every account below is run by our team.</p>
          </div>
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
        </section>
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
  const lossRounded =
    clawbackBuyer !== undefined
      ? String(Math.round(Number(absoluteAmount(clawbackBuyer))))
      : null;
  return (
    <section className="loan-section loan-paid" aria-labelledby="loan-paid-title">
      <div className="loan-section-head">
        <h2 id="loan-paid-title">Paid buyer</h2>
        <p>
          One buyer was paid a fee to lock the reserve for each loan. These are
          the quoted and held times and the net result for every party.
        </p>
      </div>
      <div className="loan-outcomes">
        <section className="loan-outcome-card" aria-label="Lenders in the paid loans">
          <div className="loan-outcome-kicker">What worked</div>
          <p>The lenders were repaid in full.</p>
        </section>
        <section className="loan-outcome-card" aria-label="Buyer loss on take back">
          <div className="loan-outcome-kicker">What it cost</div>
          <p>
            {lossRounded
              ? `The buyer lost about ${lossRounded} USDC on the taken-back loan.`
              : "The buyer lost the reserve on the taken-back loan."}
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
                  <td>
                    {loan.fee.amount} {loan.fee.unit}
                  </td>
                  <td>{loan.daysQuoted}</td>
                  <td>{loan.daysHeld}</td>
                  {parties.map((party) => (
                    <td key={party}>{formatNetLine(loan.net[party], orderedUnits)}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SourceDetails({ evidence }: { evidence: LoanEvidenceFile }) {
  const contracts = Object.entries(evidence.contracts);
  const hashes = Object.entries(evidence.wasmHashes);
  return (
    <details className="loan-source">
      <summary>File details</summary>
      <dl>
        <div>
          <dt>Network</dt>
          <dd>{evidence.network}</dd>
        </div>
        <div>
          <dt>Generated</dt>
          <dd>
            <time dateTime={evidence.generatedAt}>
              {formatTime(evidence.generatedAt)}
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
            of {evidence.verifier.demo.checks.total} checks, run{" "}
            <code>{evidence.verifier.demo.run}</code>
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
    <header className="site-header">
      <div className="header-inner">
        <a className="brand" href="/" aria-label="Perihelion home">
          <LogoMark />
          <div className="brand-copy">
            <div className="brand-name">Perihelion</div>
            <div className="brand-sub">Covered loans on Stellar</div>
          </div>
        </a>
        <div className="header-status">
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
        <main className="loan-evidence" id="loan-evidence-main" tabIndex={-1}>
          <div className="panel loan-missing">
            <h1>The loans have not run yet.</h1>
            <p>
              No verified loan evidence file is loaded. The four endings will
              appear here after the runs pass verification.
            </p>
            <p>
              <a href="/status">Testnet status</a>
            </p>
          </div>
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
