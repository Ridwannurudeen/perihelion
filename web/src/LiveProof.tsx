import { useEffect, useRef, useState } from "react";
import { formatInteger } from "./lib/format";
import {
  loadNoteBalance,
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
  showDelivery = true,
}: {
  reads?: LiveProofReads | null;
  showDelivery?: boolean;
}) {
  const [answers, setAnswers] = useState<Partial<Record<ProofGroup, AnswerState>>>({});
  const [noteBalance, setNoteBalance] = useState<bigint | null>(null);
  const controllers = useRef<Partial<Record<ProofGroup, AbortController>>>({});
  const balanceController = useRef<AbortController | null>(null);
  const questionButtons = useRef<Record<string, HTMLButtonElement | null>>({});
  const balanceTransaction = showDelivery
    ? (reads?.noteBalance?.transaction ?? null)
    : null;

  useEffect(
    () => () => {
      for (const controller of Object.values(controllers.current)) {
        controller?.abort();
      }
      balanceController.current?.abort();
    },
    [],
  );

  useEffect(() => {
    if (!reads || !balanceTransaction) return;
    const controller = new AbortController();
    balanceController.current = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(15_000),
    ]);
    void loadNoteBalance(reads, signal).then((balance) => {
      if (!controller.signal.aborted) setNoteBalance(balance);
    });
    return () => controller.abort();
    // Only the encoded balance query changes the live read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [balanceTransaction]);

  if (!reads) {
    return (
      <section
        className="live-proof live-proof-empty"
        id="live-proof"
        aria-label="Live proof on Stellar testnet"
      >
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
          Asking testnet…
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
              onClick={() => {
                questionButtons.current[`${group}:${query.id}`]?.focus();
                void runQuery(query, group);
              }}
            >
              Try again
            </button>
          </div>
        </div>
      );
    }
    const href = testnetContractUrl(outcome.contractId);
    return (
      <div className="proof-answer" role="status" aria-live="polite">
        {outcome.changedNotice ? (
          <p className="proof-changed">{outcome.changedNotice}</p>
        ) : null}
        <span className="proof-tag">{outcome.tag}</span>
        <p className="proof-plain">{outcome.plain}</p>
        {outcome.reason ? (
          <p className="proof-reason">{outcome.reason}</p>
        ) : null}
        <details className="proof-detail-box">
          <summary>Show the contract&apos;s answer</summary>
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
        </details>
      </div>
    );
  };

  const renderButtons = (queries: ProofQuery[], group: ProofGroup) => {
    const loadingId =
      answers[group]?.status === "loading" ? answers[group].queryId : null;
    const selectedId = answers[group]?.queryId ?? null;
    return (
      <div className="proof-buttons">
        {queries.map((query) => (
          <button
            key={query.id}
            ref={(element) => {
              questionButtons.current[`${group}:${query.id}`] = element;
            }}
            type="button"
            className="proof-btn"
            onClick={() => {
              if (loadingId === query.id) return;
              void runQuery(query, group);
            }}
            aria-disabled={loadingId === query.id}
            aria-pressed={selectedId === query.id}
          >
            {loadingId === query.id ? "Simulating…" : query.label}
          </button>
        ))}
      </div>
    );
  };

  if (!showDelivery) {
    return (
      <section
        className="live-proof"
        id="live-proof"
        aria-labelledby="live-proof-title"
      >
        <h2 id="live-proof-title">Ask the live contract.</h2>
        <div className="proof-card plain">
          <p>
            Can the loan receipt go to an unregistered account? Stellar testnet
            answers. Nothing is signed or sent.
          </p>
          {renderButtons(receiptQueries, "receipt")}
          {renderAnswer("receipt")}
        </div>
      </section>
    );
  }

  return (
    <section
      className="live-proof"
      id="live-proof"
      aria-labelledby="live-proof-title"
    >
      <div className="live-proof-head">
        <div>
          <div className="eyebrow">
            Live questions · Stellar testnet · no wallet needed
          </div>
          <h2 id="live-proof-title">Ask the live contracts.</h2>
        </div>
        <p className="live-proof-lede">
          Press a button to ask a Stellar testnet server to simulate one call to
          the deployed contracts; these are test runs, so nothing is signed,
          sent or changed.
        </p>
      </div>
      <div
        className={`proof-grid${titleQueries.length > 0 ? "" : " single"}`}
      >
        <article
          className="proof-card"
          aria-label="Can the loan receipt go to an unregistered account?"
        >
          <h3>Can the loan receipt go to an unregistered account?</h3>
          <p>
            When a covered loan opens, Blend holds a receipt for the shares,
            called NOTE. Only the lending pool and registered accounts may hold
            one. This asks the live contract to send one to an account that is
            not registered.
          </p>
          {receiptQueries.length > 0 ? (
            renderButtons(receiptQueries, GROUP_FOR_KIND["note-transfer"])
          ) : (
            <p>No receipt refusal is embedded in this build.</p>
          )}
          {noteBalance === 0n ? (
            <p className="proof-balance">
              No loan is open, so the pool holds no receipts yet. The contract
              checks the account before the balance.
            </p>
          ) : null}
          {renderAnswer("receipt")}
        </article>
        {titleQueries.length > 0 ? (
          <article
            className="proof-card"
            aria-label="A share delivery failed. Whose side was it?"
          >
            <div className="eyebrow">A separate tool: share delivery</div>
            <h3>A share delivery failed. Whose side was it?</h3>
            <p>
              The network can give the same error for two different causes.
              This contract checks both sides and names one. Pick a failed
              delivery from our testnet run. Only the desk&apos;s admin can send
              this call for real.
            </p>
            {renderButtons(titleQueries, GROUP_FOR_KIND["title-deliver"])}
            {renderAnswer("delivery")}
          </article>
        ) : null}
      </div>
    </section>
  );
}
