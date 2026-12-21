import { useEffect, useRef, useState } from "react";
import { formatInteger } from "./lib/format";
import {
  loadProofAnswer,
  testnetContractUrl,
  type LiveProofReads,
  type ProofOutcome,
  type ProofQuery,
  type ProofQueryKind,
} from "./lib/liveProof";
import "./liveProof.css";

declare const __TESTNET_PROOFS__: LiveProofReads | null;

export function embeddedProofReads(): LiveProofReads | null {
  try {
    return typeof __TESTNET_PROOFS__ === "undefined" ? null : __TESTNET_PROOFS__;
  } catch {
    return null;
  }
}

type ProofGroup = "receipt" | "delivery";

interface AnswerState {
  queryId: string;
  status: "loading" | "done";
  outcome?: ProofOutcome;
}

const GROUP_FOR_KIND: Record<ProofQueryKind, ProofGroup> = {
  "note-transfer": "receipt",
  "title-deliver": "delivery",
};

export default function LiveProof({
  reads = embeddedProofReads(),
}: {
  reads?: LiveProofReads | null;
}) {
  const [answers, setAnswers] = useState<Partial<Record<ProofGroup, AnswerState>>>({});
  const controllers = useRef<Partial<Record<ProofGroup, AbortController>>>({});

  useEffect(
    () => () => {
      for (const controller of Object.values(controllers.current)) {
        controller?.abort();
      }
    },
    [],
  );

  if (!reads) {
    return (
      <section className="live-proof live-proof-empty" aria-label="Live proof on Stellar testnet">
        <div className="eyebrow">Live proof · Stellar testnet</div>
        <p>No Stellar testnet proof is embedded in this build.</p>
      </section>
    );
  }

  const receiptQueries = reads.queries.filter(
    (query) => query.kind === "note-transfer",
  );
  const titleQueries = reads.queries.filter(
    (query) => query.kind === "title-deliver",
  );

  const runQuery = async (query: ProofQuery, group: ProofGroup) => {
    controllers.current[group]?.abort();
    const controller = new AbortController();
    controllers.current[group] = controller;
    setAnswers((previous) => ({
      ...previous,
      [group]: { queryId: query.id, status: "loading" },
    }));
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(15_000),
    ]);
    const outcome = await loadProofAnswer(reads, query, signal);
    if (controller.signal.aborted) return;
    setAnswers((previous) =>
      previous[group]?.queryId === query.id
        ? { ...previous, [group]: { queryId: query.id, status: "done", outcome } }
        : previous,
    );
  };

  const renderAnswer = (group: ProofGroup) => {
    const state = answers[group];
    if (!state) return null;
    const query = reads.queries.find((item) => item.id === state.queryId);
    if (!query) return null;
    if (state.status === "loading") {
      return (
        <p className="proof-pending" role="status" aria-live="polite">
          Simulating {query.label} on Stellar testnet…
        </p>
      );
    }
    const outcome = state.outcome;
    if (!outcome) return null;
    if (outcome.status === "unavailable") {
      return (
        <div className="proof-answer proof-unavailable" role="alert">
          <p className="proof-plain">{outcome.message}</p>
          <div>
            <button
              type="button"
              className="proof-btn proof-retry"
              onClick={() => void runQuery(query, group)}
            >
              Retry
            </button>
          </div>
        </div>
      );
    }
    const href = testnetContractUrl(outcome.contractId);
    return (
      <div className="proof-answer" role="status" aria-live="polite">
        <p className="proof-plain">{outcome.plain}</p>
        <p className="proof-detail">
          <code>{outcome.detail}</code>
        </p>
        <div className="proof-meta">
          <span>Ledger {formatInteger(outcome.ledger)}</span>
          <span>
            {outcome.contractName}{" "}
            <a href={href} target="_blank" rel="noreferrer">
              <code>{outcome.contractId}</code>
            </a>
          </span>
        </div>
        <p className="proof-stamp">
          Simulated on Stellar testnet. Nothing was signed or sent.
        </p>
      </div>
    );
  };

  const renderButtons = (queries: ProofQuery[], group: ProofGroup) => {
    const loadingId =
      answers[group]?.status === "loading" ? answers[group].queryId : null;
    return (
      <div className="proof-buttons">
        {queries.map((query) => (
          <button
            key={query.id}
            type="button"
            className="proof-btn"
            onClick={() => void runQuery(query, group)}
            disabled={loadingId === query.id}
          >
            {loadingId === query.id ? "Simulating…" : query.label}
          </button>
        ))}
      </div>
    );
  };

  return (
    <section className="live-proof" aria-labelledby="live-proof-title">
      <div className="live-proof-head">
        <div>
          <div className="eyebrow">
            Live proof · Stellar testnet · no wallet needed
          </div>
          <h2 id="live-proof-title">Prove it on the live chain.</h2>
        </div>
        <p className="live-proof-lede">
          Each button asks the deployed contracts to simulate one call.
          Simulation does not check signatures, so these controls only show
          answers the contracts&apos; own rules return.
        </p>
      </div>
      <div className="proof-grid">
        <article className="proof-card" aria-label="Try to take the collateral receipt">
          <div className="eyebrow">Control 01</div>
          <h3>Try to take the collateral receipt</h3>
          <p>
            NOTE is the restricted receipt that backs a loan. Only the pool and
            registered holders can move it; ask the live NOTE contract to send
            one from the pool to an outsider.
          </p>
          {receiptQueries.length > 0 ? (
            renderButtons(receiptQueries, GROUP_FOR_KIND["note-transfer"])
          ) : (
            <p>No receipt refusal is embedded in this build.</p>
          )}
          {renderAnswer("receipt")}
        </article>
        <article className="proof-card" aria-label="Who broke this delivery?">
          <div className="eyebrow">Control 02</div>
          <h3>Who broke this delivery?</h3>
          <p>
            The same error can mean the seller locked the shares or the buyer
            cannot receive them. TitleDesk.deliver tells the two apart in one
            call. Pick a recorded escrow.
          </p>
          {titleQueries.length > 0 ? (
            renderButtons(titleQueries, GROUP_FOR_KIND["title-deliver"])
          ) : (
            <p>No recorded title case is embedded in this build.</p>
          )}
          {renderAnswer("delivery")}
        </article>
      </div>
      <p className="proof-disclaimer">
        Simulated on Stellar testnet. Nothing was signed or sent.
      </p>
    </section>
  );
}
