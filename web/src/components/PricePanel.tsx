import type { PricePanelData, PricePanelOutcome } from "../lib/price-panel";

function capitalize(text: string): string {
  return text.length > 0 ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

function sentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * Short answer to "Can a stranger close it, and when?" taken from the event's
 * own wording, with the full wording kept in the folded detail.
 */
export function shortWhen(outcome: PricePanelOutcome): string {
  const parts = outcome.when
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const relevant = parts.filter(
    (part) =>
      !/^the borrower can repay/i.test(part) &&
      !/^a plain Blend loan has no due date/i.test(part),
  );
  if (!outcome.strangerCloses) {
    const hit =
      relevant.find((part) =>
        /stranger|liquidat|auction|cannot|not while|until|no auction/i.test(part),
      ) ??
      relevant[0] ??
      "Not in this event";
    if (/^not while/i.test(hit)) {
      const next = relevant.find(
        (part) =>
          part !== hit && /stranger|auction|after the price/i.test(part),
      );
      return capitalize(next ? `${hit}; ${next}` : hit);
    }
    return capitalize(hit);
  }
  const timing =
    relevant.find((part) => /^(at maturity|once |after |when |from )/i.test(part)) ??
    relevant.find((part) => /maturit|auction|stranger|close/i.test(part)) ??
    relevant[0] ??
    "Yes";
  return capitalize(timing);
}

/** Short answer to "Who bears the loss?" with the full wording folded away. */
export function shortLoss(outcome: PricePanelOutcome): string {
  const text = outcome.whoBearsLoss;
  if (/^no loss/i.test(text)) {
    if (/running auction is filled/i.test(text)) {
      return "No loss if the borrower repays; a filled auction can leave Blend's backstop with debt.";
    }
    return "No loss if the borrower repays and keeps the shares.";
  }
  if (text.includes("buyer's reserve pays")) {
    return text.includes("frozen shares wait")
      ? "Buyer's reserve pays the debt. Buyer takes the shares and bears any loss; frozen shares wait for the issuer."
      : "Buyer's reserve pays the debt. Buyer takes the shares and bears any loss.";
  }
  if (text.includes("liquidator takes")) {
    return text.includes("issuer froze")
      ? "Issuer froze the shares. Liquidator takes the shares and profit; Blend's backstop carries remaining debt."
      : "Liquidator takes the shares and profit; Blend's backstop carries remaining debt.";
  }
  return sentence(capitalize(text.split(";")[0]!.trim()));
}

function Answers({
  label,
  outcome,
}: {
  label: string;
  outcome: PricePanelOutcome;
}) {
  return (
    <section className="price-loan" aria-label={label}>
      <h4>{label}</h4>
      <dl className="price-answers">
        <div>
          <dt>Can the borrower repay?</dt>
          <dd className={outcome.borrowerRepays ? "answer-yes" : "answer-no"}>
            {outcome.borrowerRepays ? "Yes" : "No"}
          </dd>
        </div>
        <div>
          <dt>Can a stranger close it, and when?</dt>
          <dd className={outcome.strangerCloses ? "answer-yes" : "answer-no"}>
            <strong>{outcome.strangerCloses ? "Yes" : "No"}.</strong>{" "}
            {shortWhen(outcome)}
          </dd>
        </div>
        <div>
          <dt>Who bears the loss?</dt>
          <dd>{shortLoss(outcome)}</dd>
        </div>
      </dl>
      <details className="price-full">
        <summary>Full detail</summary>
        <p>
          <strong>When it can close:</strong> {sentence(outcome.when)}
        </p>
        <p>
          <strong>Who bears the loss:</strong> {sentence(outcome.whoBearsLoss)}
        </p>
      </details>
    </section>
  );
}

export function PricePanel({ data }: { data: PricePanelData | null }) {
  if (!data) return null;
  return (
    <div className="price-panel">
      <p className="price-note">
        <span className="price-label">{data.label} test</span> {data.note}
      </p>
      <p className="price-setup">
        {data.setup.shares.toLocaleString("en-US")} shares, a{" "}
        {data.setup.loan} loan and a {data.setup.reserve} buyer reserve for{" "}
        {data.setup.maturityDays} days. First share price{" "}
        {data.setup.firstPrice}. Share price source: {data.setup.shareSource}.
        Cash price sources: {data.setup.cashSources}.
      </p>
      <p className="price-intro">
        Two equal loans on the same shares and feed in this local test: a plain
        Blend loan and a covered loan with the buyer&apos;s cash locked first.
        This is not the live market&apos;s price or loans. Each event below
        gives the same three answers for both loans. Both sides have weak
        points: the covered loan can be closed by a stranger at its due time
        even when the price is refused or the feed stops, and the buyer bears
        any loss; the plain loan needs a live price for a stranger to close it,
        and Blend&apos;s backstop can carry unpaid debt.
      </p>
      <div className="price-events">
        {data.events.map((event) => (
          <article className="price-event" key={event.event}>
            <header className="price-event-head">
              <h3>{event.event}</h3>
              <span className="price-feed-status">
                {event.feedStatus}
                {event.price !== null ? `, price ${event.price}` : ""}
              </span>
            </header>
            <div className="price-loans">
              <Answers label="Plain Blend loan" outcome={event.plain} />
              <Answers label="Covered loan (ours)" outcome={event.covered} />
            </div>
          </article>
        ))}
      </div>
      <p className="price-limits">
        Before the due time, a covered loan with no auction running also cannot
        be closed by a stranger while the feed is stopped. Test assets only. No
        outside audit.
      </p>
    </div>
  );
}
