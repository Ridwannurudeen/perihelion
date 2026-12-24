import { useEffect, useRef, useState } from "react";
import type { Deployment } from "../lib/deployment";
import { formatInteger } from "../lib/format";
import { askTry, strangerTries, triesSummary, type TryAnswer } from "../lib/stranger-tries";

/** The outsider's tries as test calls, so a visitor needs no key and no money. */
export function StrangerTry({
  deployment,
  networkLabel,
}: {
  deployment: Deployment;
  networkLabel: string;
}) {
  const [tries] = useState(() => strangerTries(deployment));
  const [answers, setAnswers] = useState<TryAnswer[] | "loading" | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const loading = answers === "loading";
  const press = async () => {
    if (loading) return;
    const current = new AbortController();
    controller.current = current;
    setAnswers("loading");
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(15_000)]);
    const next = await Promise.all(tries.map((item) => askTry(deployment.rpcUrl, item, signal)));
    if (!current.signal.aborted) setAnswers(next);
  };

  return (
    <section
      className="panel stranger-try"
      id="stranger-try"
      aria-labelledby="stranger-try-title"
    >
      <h2 id="stranger-try-title">Try to take the shares</h2>
      <p>
        You are a stranger to every loan here. One press makes three test calls
        to the live contracts on {networkLabel}, for a made-up account. Nothing
        is signed or sent, so you need no key and no money.
      </p>
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => void press()}
        aria-disabled={loading}
      >
        {loading ? "Asking the contracts…" : "Try to take the shares"}
      </button>
      <div role="status" aria-live="polite">
        {Array.isArray(answers) ? (
          <>
            <p className="stranger-try-summary">{triesSummary(answers)}</p>
            <ol className="stranger-try-answers">
              {tries.map((item, index) => {
                const answer = answers[index]!;
                return (
                  <li key={item.title}>
                    <strong>{item.title}</strong>
                    <span className={`stranger-try-tag ${answer.status}`}>
                      {answer.status === "refused" ? "Refused" : "No result"}
                    </span>
                    <p>{answer.status === "refused" ? answer.plain : answer.message}</p>
                  </li>
                );
              })}
            </ol>
          </>
        ) : null}
      </div>
      <details className="console-more">
        <summary>Technical details</summary>
        <div className="console-more-body">
          <ul className="stranger-try-details">
            {tries.map((item, index) => {
              const answer = Array.isArray(answers) ? answers[index]! : null;
              return (
                <li key={item.title}>
                  <strong>{item.title}.</strong> {item.detail}
                  {answer?.status === "refused"
                    ? ` Answer: #${answer.code} at ledger ${formatInteger(answer.ledger)}.`
                    : null}{" "}
                  Local tests: <code>{item.tests.join(", ")}</code>
                </li>
              );
            })}
          </ul>
        </div>
      </details>
    </section>
  );
}
