import { useEffect, useRef, useState } from "react";
import type { Deployment } from "../lib/deployment";
import { formatInteger } from "../lib/format";
import {
  askTry,
  strangerTries,
  triesSummary,
  type StrangerTry as Try,
  type TryAnswer,
} from "../lib/stranger-tries";
import { withTimeLimit } from "../lib/time-limit";

/** What the contracts answered, with the codes and tests folded away. */
export function StrangerAnswers({
  tries,
  answers,
  networkLabel,
}: {
  tries: readonly Try[];
  answers: readonly TryAnswer[];
  networkLabel: string;
}) {
  return (
    <div className="panel stranger-try-result">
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
      <p>
        These were three test calls to the contracts on {networkLabel},
        for a made-up account. Nothing was signed or sent.
      </p>
      <details className="console-more">
        <summary>Technical details</summary>
        <div className="console-more-body">
          <ul className="stranger-try-details">
            {tries.map((item, index) => {
              const answer = answers[index]!;
              return (
                <li key={item.title}>
                  <strong>{item.title}.</strong> {item.detail}
                  {answer.status === "refused"
                    ? ` Answer: #${answer.code} at ledger ${formatInteger(answer.ledger)}.`
                    : null}{" "}
                  Local tests: <code>{item.tests.join(", ")}</code>
                </li>
              );
            })}
          </ul>
        </div>
      </details>
    </div>
  );
}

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
    const signal = withTimeLimit(current.signal);
    const next = await Promise.all(tries.map((item) => askTry(deployment.rpcUrl, item, signal)));
    if (!current.signal.aborted) setAnswers(next);
  };

  return (
    <>
      <section
        className="panel try-card"
        id="stranger-try"
        aria-label="Play a stranger"
      >
        <p>
          <strong>Play a stranger.</strong> Try to get shares without the
          issuer&apos;s approval. Only test calls, no key needed.
        </p>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void press()}
          aria-disabled={loading}
        >
          {loading ? "Asking the contracts…" : "Try to take the shares"}
        </button>
      </section>
      <div className="stranger-try" role="status" aria-live="polite">
        {Array.isArray(answers) ? (
          <StrangerAnswers tries={tries} answers={answers} networkLabel={networkLabel} />
        ) : null}
      </div>
    </>
  );
}
