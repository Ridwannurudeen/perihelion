import {
  EVIDENCE_CELLS,
  demoCompletionFromEvidence,
  embeddedEvidence,
  parseEvidence,
} from "../lib/evidence";

const transactions = [
  [
    "Pool borrow",
    "An approved holder posted 1,000 TGATE (the testnet GATED asset) directly to Blend and borrowed 100 USDC.",
    "896f86939ad51ea1c8a73d6da63b35e1fb7c2905ba31457d74f35e56e4275405",
  ],
  [
    "Title delivery",
    "The title desk confirmed delivery. The same run tested failures on each side of the transfer.",
    "9ae8a584d1c5f59057b5f8d51dd4625e6116a1f19ef4100b1af1745788530272",
  ],
  [
    "Issuer control",
    "A stranger authorized a registered escrow on the TCTL test asset using a stand-in cover. The issuer later regained admin control.",
    "47dfb1240c82b7f5c936afd63d4264af07f2f4a8d81d643dd8f28baf64ee50bf",
  ],
  [
    "NOTE deployment",
    "The deployed build predates the latest amount validation checks. It has no upgrade path.",
    "4af80239b0d1a2ffe4f158061f9d1ea8c601303a79ad8d09183a974e20edab4b",
  ],
  [
    "Reserve queue",
    "Blend recorded the proposed NOTE reserve at ledger 6,332,884 on 19 December 2026.",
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
    "Queued; the seven-day Blend timelock ends 26 Dec 2026 at 13:47:55 UTC. Live state is read on the app preview.",
  deployment:
    "Cover and governor deploy after the reserve unlocks. Live state is read on the app preview.",
  authorization:
    "Issuer must authorize the cover on GATED before origination.",
  origination:
    "Waits on the applied NOTE reserve, deployed cover and governor, and cover authorization.",
};

function shortHash(hash: string): string {
  return `${hash.slice(0, 10)}…${hash.slice(-8)}`;
}

export interface StatusProps {
  rawEvidence?: unknown;
}

export default function Status({ rawEvidence }: StatusProps) {
  const evidence = parseEvidence(
    rawEvidence === undefined ? embeddedEvidence() : rawEvidence,
  );
  const derivedDemo = demoCompletionFromEvidence(evidence, "testnet");
  const testnetRunRecorded =
    evidence.loaded &&
    evidence.network === "testnet" &&
    evidence.loans.A.status === "recorded" &&
    evidence.loans.B.status === "recorded";
  const states = Object.fromEntries(
    STATE_LABELS.map(([key, label]) => {
      if (key === "demo") return [key, derivedDemo.detail];
      const exported =
        evidence.network === "testnet" ? evidence.states[key] : undefined;
      return [key, exported ?? PENDING_STATES[key] ?? `${label}: pending`];
    }),
  ) as Record<string, string>;

  return (
    <>
      <section id="trace">
        <h2>Trace a loan</h2>
        <p>
          Two covered loans exercise both exits on Stellar testnet. Loan A is
          repaid in USDC; Loan B is liquidated and its NOTE redeemed after the
          holder is authorized. The demonstration preset is 20 GATED
          collateral, a 20 USDC buyer reserve and a 17 USDC draw. Observed
          values below come only from the generated evidence file; until that
          file exists every result stays pending.
        </p>
        {!evidence.loaded ? (
          <p className="trace-pending" role="status">
            <strong>Pending · runs 26–27 Dec.</strong>{" "}
            {evidence.error
              ? `Evidence could not be read (${evidence.error}); no values are shown.`
              : "No generated evidence is published yet, so no result values or transaction links are shown."}
          </p>
        ) : (
          <p className="trace-meta">
            Evidence loaded
            {evidence.generatedAt ? ` · generated ${evidence.generatedAt}` : ""}
            {evidence.sourceRevision
              ? ` · revision ${evidence.sourceRevision}`
              : ""}
            {evidence.network ? ` · ${evidence.network}` : ""}.
          </p>
        )}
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
                  Pending · runs 26–27 Dec. No transaction is listed for Loan{" "}
                  {loan} yet.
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
        <p className="trace-foot">
          Evidence comes from <code>deployments/evidence.json</code>, read at
          build time. Verified observations are displayed exactly as recorded
          there and are never inferred from a price difference. The read-only
          command <code>make verify-demo NETWORK=testnet RUN=&lt;run&gt;</code>{" "}
          (<code>keeper/src/verify-demo.ts</code>) checks a recorded run's
          receipts, token movements and on-chain state.{" "}
          {testnetRunRecorded
            ? "This recorded testnet run's receipts, token movements and on-chain state have been checked by the read-only verifier."
            : "It has been exercised on a local run, not yet on a recorded testnet covered-market run."}
        </p>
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
          The <a href="/app?network=testnet">read-only preview</a> reads the
          pool, reserves, authorization and mock oracle prices live, including
          NOTE&apos;s price when listed.
        </p>
      </section>

      <section id="reserve">
        <h2>Reserve unlock</h2>
        {testnetRunRecorded ? (
          <>
            <p>
              The reserve is applied, the escrow code, governor and cover are
              deployed, and this page shows the verified two-loan run above.
            </p>
            <p>
              The covered loan flow is recorded in the verified testnet evidence
              above. The keeper has run on a local network only.
            </p>
          </>
        ) : (
          <>
            <p>
              Blend’s seven-day wait ends on{" "}
              <strong>
                <time dateTime="2026-12-26T13:47:55Z">
                  26 Dec 2026 at 13:47:55 UTC
                </time>
              </strong>
              . The team must then apply the reserve, upload the escrow code and
              deploy the governor and cover. The cover creates an escrow for
              each new loan.
            </p>
            <p>
              The covered loan flow and keeper have run on a local network only
              until the public two-loan demonstration records its transactions.
            </p>
          </>
        )}
      </section>

      <section id="transactions">
        <h2>Recorded transactions</h2>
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

      <section id="schedule">
        <h2>Deployment plan</h2>
        <table>
          <thead>
            <tr>
              <th>December 2026</th>
              <th>Planned action</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">26 Dec</th>
              <td>
                Apply the reserve after unlock, deploy the remaining
                contracts and run Loan A (repayment) and Loan B
                (liquidation), then request redemption straight after. The
                cover burns the holder’s NOTE and records the earliest ledger
                for payout.
              </td>
            </tr>
            <tr>
              <th scope="row">27 Dec</th>
              <td>
                Complete redemption once 17,280 ledgers have passed, about 24
                hours after the request. The ledger count determines
                readiness, so the exact time can change.
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section id="mocks">
        <h2>What’s mocked and controlled</h2>
        <p>
          The pool runs unmodified Blend v2 contracts from the official testnet
          factory. The team controls the test issuer, sets prices manually in a
          team-controlled mock oracle (including the NOTE markdown), funds the
          accounts that supply liquidity, borrow, fill auctions and buy/borrow
          in the demo, and holds the keys for each demo role. All tokens are
          test assets with no real value.
        </p>
        <p>
          The controller test used a stand-in registry for TCTL. Testing the
          issuer controller contract with GATED and the actual cover on testnet
          remains open.
        </p>
      </section>
    </>
  );
}
