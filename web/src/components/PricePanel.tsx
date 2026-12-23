import type { PricePanelData, PricePanelOutcome } from "../lib/price-panel";

function Outcome({ outcome }: { outcome: PricePanelOutcome }) {
  return (
    <div className="price-outcome">
      <strong>{outcome.canClose ? "Can close" : "Cannot close"}</strong>
      <span>{outcome.when}.</span>
      <span>{outcome.whoPays}.</span>
    </div>
  );
}

export function PricePanel({ data }: { data: PricePanelData | null }) {
  if (!data) return null;
  return (
    <section className="chapter price-panel" id="price">
      <h2>When the price stops</h2>
      <div>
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
        <p>
          Two equal loans on the same shares and feed in this local test: a
          plain Blend loan and a covered loan with the buyer&apos;s cash locked
          first. This is not the live market&apos;s price or loans. The covered
          loan can still close at its due time when the price is refused or
          stopped, and the buyer bears any loss.
        </p>
        <div className="price-table-scroll">
          <table className="price-table">
            <thead>
              <tr>
                <th scope="col">Feed event</th>
                <th scope="col">Plain Blend loan</th>
                <th scope="col">Covered loan</th>
              </tr>
            </thead>
            <tbody>
              {data.events.map((event) => (
                <tr key={event.event}>
                  <th scope="row">
                    <span className="price-event-name">{event.event}</span>
                    <span className="price-feed-status">
                      {event.feedStatus}
                      {event.price !== null ? `, price ${event.price}` : ""}
                    </span>
                  </th>
                  <td data-label="Plain Blend loan">
                    <Outcome outcome={event.plain} />
                  </td>
                  <td data-label="Covered loan">
                    <Outcome outcome={event.covered} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="price-limits">
          Before the due time, a covered loan with no auction running also cannot
          be closed by a stranger while the feed is stopped. Test assets only.
          No outside audit.
        </p>
      </div>
    </section>
  );
}
