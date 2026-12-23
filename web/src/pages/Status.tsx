import { useEffect, useState } from "react";
import {
  EVIDENCE_CELLS,
  demoCompletionFromEvidence,
  embeddedEvidence,
  parseEvidence,
} from "../lib/evidence";
import {
  embeddedLoanEvidence,
  parseLoanEvidence,
} from "../lib/loan-evidence";
import {
  coveredLoanCount,
  paidBuyerLoanSentence,
  publicLoanSentence,
} from "../lib/loan-count";
import { embeddedMarketFile, type MarketFile } from "../lib/market-file";

const transactions = [
  [
    "Pool borrow",
    "An approved holder posted 1,000 test shares directly to Blend and borrowed 100 USDC.",
    "896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405",
  ],
  [
    "Share delivery",
    "The share delivery contract confirmed a delivery. The same run tested failures on each side of the transfer.",
    "9ae8a584d1c5f59057b5f8d51dd4625e6116a1f19ef4100b1af1745788530272",
  ],
  [
    "Issuer control",
    "An outside account approved a registered escrow once on the test asset using a stand-in cover. After an issuer freeze only the issuer can lift it, and the loan can still be settled. That testnet run used an earlier issuer controller build, before the issuer-only rule; the current build was tested locally. The issuer later regained admin control.",
    "47dfb1240c82b7f5c936afd63d4264af07f2f4a8d81d643dd8f28baf64ee50bf",
  ],
  [
    "Reserve token deployment",
    "The deployed receipt token predates the latest amount checks. It cannot be upgraded.",
    "4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b",
  ],
  [
    "Reserve queue",
    "Blend recorded the proposed receipt reserve at ledger 6,332,884 on 19 December 2026.",
    "e553a00ec7752c82f66fcdf46af26b90916b407faadc9fa5eeed3ae30b062bec",
  ],
];

const STATE_LABELS: Array<[string, string]> = [
  ["reserve", "Reserve"],
  ["deployment", "Deployment"],
  ["authorization", "Authorization"],
  ["origination", "Origination"],
  ["demo", "Completed demo"],
];

const PENDING_STATES: Record<string, string> = {
  reserve:
    "Not recorded in the evidence file. Live state is read on the app preview.",
  deployment:
    "Not recorded in the evidence file. Live state is read on the app preview.",
  authorization:
    "Not recorded in the evidence file. The issuer must approve the cover for the test shares before a loan can open.",
  origination:
    "Not recorded in the evidence file. Waits on a new pool with a price feed of at least 14 decimal places, the receipt token reserve, the deployed cover and governor, and the issuer's approval of the cover.",
};

const FRESH_PENDING_STATES: Record<string, string> = {
  reserve: "The receipt reserve is applied on the new pool.",
  deployment: "The cover, governor and escrow contracts are deployed on the new pool.",
  authorization: "The issuer approved the cover for the share asset.",
  origination: "The four covered loans have not run yet.",
};

function parseDeploymentPool(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const contracts = (raw as { contracts?: unknown }).contracts;
  if (typeof contracts !== "object" || contracts === null) return null;
  const pool = (contracts as { pool?: unknown }).pool;
  return typeof pool === "string" && /^C[A-Z2-7]{55}$/.test(pool) ? pool : null;
}

const SHORT_MONTHS = [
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

function shortHash(hash: string): string {
  return `${hash.slice(0, 10)}…${hash.slice(-8)}`;
}

function parseUnlockAt(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const reserve = (raw as { noteReserve?: unknown }).noteReserve;
  if (typeof reserve !== "object" || reserve === null) return null;
  const unlockAt = (reserve as { unlockAt?: unknown }).unlockAt;
  if (typeof unlockAt !== "string" || !Number.isFinite(Date.parse(unlockAt))) {
    return null;
  }
  return unlockAt;
}

function unlockTimeLabel(iso: string): string {
  const date = new Date(iso);
  const day = date.getUTCDate();
  const month = SHORT_MONTHS[date.getUTCMonth()] ?? "Dec";
  const year = date.getUTCFullYear();
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  return `${day} ${month} ${year} at ${hours}:${minutes}:${seconds} UTC`;
}

function unlockDayLabel(iso: string, offsetDays = 0): string {
  const date = new Date(Date.parse(iso) + offsetDays * 86_400_000);
  const day = date.getUTCDate();
  const month = SHORT_MONTHS[date.getUTCMonth()] ?? "Dec";
  return `${day} ${month}`;
}

export interface StatusProps {
  rawEvidence?: unknown;
  rawDeployment?: unknown;
  rawLoanEvidence?: unknown;
  marketFile?: MarketFile;
}

export default function Status({
  rawEvidence,
  rawDeployment,
  rawLoanEvidence,
  marketFile,
}: StatusProps) {
  const [deploymentRaw, setDeploymentRaw] = useState<unknown>(
    rawDeployment === undefined ? null : rawDeployment,
  );
  useEffect(() => {
    if (rawDeployment !== undefined) return;
    let cancelled = false;
    fetch("/deployments/testnet.json", { cache: "no-store" })
      .then((response) => (response.ok ? (response.json() as Promise<unknown>) : null))
      .then((value) => {
        if (!cancelled) setDeploymentRaw(value);
      })
      .catch(() => {
        if (!cancelled) setDeploymentRaw(null);
      });
    return () => {
      cancelled = true;
    };
  }, [rawDeployment]);

  const evidence = parseEvidence(
    rawEvidence === undefined ? embeddedEvidence() : rawEvidence,
  );
  const loanEvidence = parseLoanEvidence(
    rawLoanEvidence === undefined ? embeddedLoanEvidence() : rawLoanEvidence,
  );
  const loanCount = coveredLoanCount(loanEvidence, evidence);
  const publicLoans = loanCount.publicLoans;
  const publicLoanEvidence = loanCount.source === "loan-evidence";
  const isFresh = (marketFile ?? embeddedMarketFile()) === "fresh.json";
  const derivedDemo = demoCompletionFromEvidence(evidence, "testnet");
  const testnetRunRecorded =
    evidence.loaded &&
    evidence.network === "testnet" &&
    evidence.loans.A.status === "recorded" &&
    evidence.loans.B.status === "recorded";
  const states = Object.fromEntries(
    STATE_LABELS.map(([key, label]) => {
      if (publicLoanEvidence) {
        if (key === "reserve") return [key, "The receipt reserve is applied on the new pool."];
        if (key === "deployment") return [key, "The cover, governor and escrow contracts are on Stellar testnet."];
        if (key === "authorization") return [key, "The issuer approved the cover and each loan account."];
        if (key === "origination") return [key, publicLoanSentence(publicLoans)];
        if (key === "demo") {
          const paid = paidBuyerLoanSentence(
            loanCount.paidLoans,
            loanEvidence.evidence?.network === "testnet",
          );
          return [key, `${publicLoanSentence(publicLoans)}${paid ? ` ${paid}` : ""}`];
        }
      }
      if (key === "demo") {
        return [key, isFresh && !evidence.loaded ? "The four covered loans have not run yet." : derivedDemo.detail];
      }
      const exported =
        evidence.network === "testnet" ? evidence.states[key] : undefined;
      const pending = isFresh ? FRESH_PENDING_STATES : PENDING_STATES;
      return [key, exported ?? pending[key] ?? `${label}: pending`];
    }),
  ) as Record<string, string>;
  const unlockAt = parseUnlockAt(deploymentRaw);
  const deploymentPool = parseDeploymentPool(deploymentRaw);
  const opening = publicLoanSentence(publicLoans);

  return (
    <>
      <section id="transactions">
        <h2>{isFresh ? "Earlier tests on our first pool" : "Recorded transactions"}</h2>
        {isFresh ? (
          <p>
            This pool cannot hold a covered loan: its price feed has only 7
            decimal places and it lists the raw shares.
          </p>
        ) : null}
        <table>
          <thead>
            <tr>
              <th>Stellar Expert</th>
              <th>Testnet result</th>
            </tr>
          </thead>
          <tbody>
            {transactions.map(([name, result, hash]) => (
              <tr key={hash}>
                <th scope="row">
                  <a
                    href={`https://stellar.expert/explorer/testnet/tx/${hash}`}
                  >
                    {name}
                  </a>
                </th>
                <td>{result}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          <a href="/docs#addresses">View testnet addresses</a>
        </p>
      </section>

      <section id="trace">
        <h2>Trace a loan</h2>
        <p>
          {opening}{" "}
          {publicLoanEvidence
            ? "The four loan endings, with every step and its transaction, are on the loan evidence page."
            : "The demonstration preset is 20 test shares as collateral, a 20 USDC buyer reserve and a 17 USDC draw. Observed values below come only from the generated evidence file; until that file exists every result stays pending."}
        </p>
        {!evidence.loaded ? (
          <>
            {publicLoanEvidence ? (
              <p className="trace-pending" role="status">
                The four covered loans have run on Stellar testnet.{" "}
                <a href="/app?loan=frozen">
                  See the four loan endings with every transaction
                </a>
                .
              </p>
            ) : (
              <p className="trace-pending" role="status">
                No covered loan has run on public testnet yet. Each result will
                appear here with its transactions.
              </p>
            )}
            {evidence.error ? (
              <p className="trace-meta">
                Evidence could not be read ({evidence.error}); no values are
                shown.
              </p>
            ) : null}
          </>
        ) : (
          <>
            <p className="trace-meta">
              Evidence loaded
              {evidence.generatedAt ? ` · generated ${evidence.generatedAt}` : ""}
              {evidence.sourceRevision
                ? ` · revision ${evidence.sourceRevision}`
                : ""}
              {evidence.network ? ` · ${evidence.network}` : ""}.
            </p>
            <div className="trace-scroll">
              <table className="trace-table">
                <thead>
                  <tr>
                    <th scope="col">Observation</th>
                    <th scope="col">Loan A</th>
                    <th scope="col">Loan B</th>
                  </tr>
                </thead>
                <tbody>
                  {EVIDENCE_CELLS.map(({ key, label, notApplicableForA }) => {
                    const a = evidence.loans.A.cells[key];
                    const b = evidence.loans.B.cells[key];
                    return (
                      <tr key={key}>
                        <th scope="row">{label}</th>
                        <td className={a ? "trace-recorded" : "trace-pending-cell"}>
                          {a ??
                            (notApplicableForA
                              ? "Not applicable"
                              : "Pending")}
                        </td>
                        <td className={b ? "trace-recorded" : "trace-pending-cell"}>
                          {b ?? "Pending"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {(["A", "B"] as const).map((loan) => {
              const record = evidence.loans[loan];
              return (
                <div key={loan} className="trace-transactions">
                  <h3>Loan {loan} observed transactions</h3>
                  {record.transactions.length === 0 ? (
                    <p className="trace-pending-cell">
                      Pending. No transaction is listed for Loan {loan} yet.
                    </p>
                  ) : (
                    <ul>
                      {record.transactions.map((tx) => (
                        <li key={`${loan}-${tx.txHash}`}>
                          <span>{tx.label}</span>{" "}
                          {tx.url ? (
                            <a href={tx.url} target="_blank" rel="noreferrer">
                              <code>{shortHash(tx.txHash)}</code>
                            </a>
                          ) : (
                            <code title={tx.txHash}>{shortHash(tx.txHash)}</code>
                          )}{" "}
                          <span className="trace-network">
                            {tx.network ?? "network unrecorded"}
                            {tx.url ? "" : " · no public explorer"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </>
        )}
        <p className="trace-foot">
          This record comes from the generated evidence file, read when the site
          is built. Verified observations are shown exactly as recorded there
          and are never inferred from a price difference. A read-only check, run
          separately, recomputes a recorded run from its receipts, token
          movements and current chain state.{" "}
          {testnetRunRecorded
            ? "This recorded testnet run has been checked that way."
            : publicLoanEvidence
              ? "The loan evidence file records the verifier result for each run."
              : "That check has run on a local run, not yet on a recorded testnet covered-market run."}
        </p>
        {loanEvidence.available && (evidence.loaded || !publicLoanEvidence) ? (
          <p>
            <a href="/app?loan=frozen">
              See the four loan endings with every transaction
            </a>
          </p>
        ) : null}
      </section>

      <section id="states">
        <h2>Market states</h2>
        <table>
          <thead>
            <tr>
              <th>Stage</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {STATE_LABELS.map(([key, label]) => (
              <tr key={key}>
                <th scope="row">{label}</th>
                <td>{states[key]}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          {deploymentPool ? (
            <>
              This page is built for pool <code>{deploymentPool}</code>.{" "}
            </>
          ) : null}
          The <a href="/app?network=testnet">testnet console</a> reads the
          pool, reserves, authorization and mock oracle prices live, including
          NOTE&apos;s price when listed.
        </p>
      </section>

      {!isFresh ? (
      <section id="reserve">
        <h2>Reserve unlock</h2>
        {testnetRunRecorded ? (
          <>
            <p>
              The reserve is applied and the escrow, governor and cover
              contracts are deployed, and this page shows the verified recorded
              run above.
            </p>
            <p>
              The covered loan flow is recorded in the verified testnet evidence
              above. The keeper has run on a local network only.
            </p>
          </>
        ) : (
          <>
            <p>
              {unlockAt ? (
                <>
                  The receipt reserve on our first pool can be applied from{" "}
                  <strong>
                    <time dateTime={unlockAt}>{unlockTimeLabel(unlockAt)}</time>
                  </strong>
                  .
                </>
              ) : (
                "The receipt reserve on our first pool can be applied after the reserve unlock."
              )}{" "}
              That pool&apos;s price feed has only 7 decimal places and it
              lists the raw shares, so these contracts cannot run a covered
              loan on it. Covered loans will run on a new pool with a price
              feed of at least 14 decimal places.
            </p>
            <p>
              {publicLoanEvidence
                ? "The four covered loans have run on Stellar testnet. The keeper has run on a local network only."
                : "The covered loan flow and keeper have run on a local network only until the public four-loan run records its transactions."}
            </p>
          </>
        )}
      </section>
      ) : null}

      <section id="schedule">
        <h2>Deployment plan</h2>
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Planned action</th>
            </tr>
          </thead>
          <tbody>
            {!isFresh ? (
              <tr>
                <th scope="row">
                  {unlockAt ? unlockDayLabel(unlockAt) : "After reserve unlock"}
                </th>
                <td>
                  {unlockAt
                    ? "The receipt reserve on our first pool can be applied."
                    : "The receipt reserve on our first pool can be applied after the reserve unlock."}
                </td>
              </tr>
            ) : null}
            {publicLoans === 0 ? (
              <tr>
                <th scope="row">Next</th>
                <td>
                  {isFresh
                    ? "Four covered loans on this pool with its 14-decimal price feed: one repaid, one liquidated, one with its shares frozen, one with its shares taken back."
                    : "Four covered loans on a new pool with a more precise price feed (at least 14 decimal places) that we deploy ourselves from Blend's standard v2 code: one repaid, one liquidated, one with its shares frozen, one with its shares taken back."}
                </td>
              </tr>
            ) : null}
            <tr>
              <th scope="row">After the request</th>
              <td>
                Complete the redemption about 24 hours after the redemption
                request, once 17,280 ledgers have passed. The ledger count
                determines readiness, so the exact time can change.
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section id="mocks">
        <h2>What’s mocked and controlled</h2>
        <p>
          The pool runs Blend&apos;s standard v2 contracts from the official
          testnet factory. The team controls the test issuer, sets prices by
          hand in a team-controlled test price source (including the receipt
          markdown), funds the accounts that supply liquidity, borrow, fill
          auctions and buy or borrow in the demo, and holds the keys for each
          demo role. All tokens are test assets with no real value.
        </p>
        <p>
          {isFresh
            ? "The issuer controller is deployed on this market with the share asset and the cover approved."
            : "The issuer controller test used a stand-in registry and a test asset. Testing the issuer controller with the real share asset and the actual cover on testnet remains open."}
        </p>
      </section>
    </>
  );
}
