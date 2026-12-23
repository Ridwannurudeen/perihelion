import type { PricePanelData } from "../lib/price-panel";
import {
  priceHomeRows,
  priceHomeSummary,
  priceLimits,
  securityPriceRows,
} from "../lib/price-copy";

function shortPrice(price: string): string {
  const value = Number(price);
  if (!Number.isFinite(value)) return price;
  return String(Number(value.toFixed(5)));
}

export function PriceHome({ data }: { data: PricePanelData | null }) {
  if (!data) return null;
  const rows = priceHomeRows(data);
  const summary = priceHomeSummary(data);
  if (rows.length === 0) return null;
  return (
    <>
    <table className="price-table price-home-table">
      <thead>
        <tr>
          <th scope="col">Price event</th>
          <th scope="col">Plain Blend loan</th>
          <th scope="col">Covered loan (ours)</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.title}>
            <th scope="row">{row.title}</th>
            <td data-label="Plain Blend loan">{row.plain}</td>
            <td data-label="Covered loan (ours)">{row.covered}</td>
          </tr>
        ))}
      </tbody>
    </table>
    {summary ? (
      <div className="price-home-points">
        <p>{summary.stopped}</p>
        <p>{summary.plain}</p>
        <p>{summary.cost}</p>
      </div>
    ) : null}
    </>
  );
}

export function PricePanel({ data }: { data: PricePanelData | null }) {
  if (!data) return null;
  const rows = securityPriceRows(data);
  return (
    <div className="price-panel">
      <p className="price-note">
        <span className="price-label">{data.label} test</span> {data.note}
      </p>
      <p className="price-setup">
        {data.setup.shares.toLocaleString("en-US")} shares, a {data.setup.loan}{" "}
        loan and a {data.setup.reserve} buyer reserve for{" "}
        {data.setup.maturityDays} days. First share price{" "}
        {shortPrice(data.setup.firstPrice)}. Share price source:{" "}
        {data.setup.shareSource}. Cash price sources: {data.setup.cashSources}.
      </p>
      <p className="price-intro">
        Two equal loans on the same shares and feed in this local test: a plain
        Blend loan and a covered loan with the buyer&apos;s cash locked first.
        This is not the live market&apos;s price or loans. Both sides have weak
        points: the covered loan can be closed by a stranger at its due time
        even when the price is refused or the feed stops, and the buyer bears
        any loss; the plain loan needs a live price for a stranger to close it,
        and Blend&apos;s backstop can carry unpaid debt.
      </p>
      <div className="price-table-scroll">
        <table className="price-table">
          <thead>
            <tr>
              <th scope="col">Price event</th>
              <th scope="col">Plain Blend loan</th>
              <th scope="col">Covered loan (ours)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.event}>
                <th scope="row">
                  <span>{row.event}</span>
                  <span className="price-feed-status">
                    {row.feedStatus}
                    {row.price !== null ? `, price ${shortPrice(row.price)}` : ""}
                  </span>
                </th>
                <td className="price-answers" data-label="Plain Blend loan">
                  {row.plain.map((sentence) => (
                    <p key={sentence}>{sentence}</p>
                  ))}
                </td>
                <td className="price-answers" data-label="Covered loan (ours)">
                  {row.covered.map((sentence) => (
                    <p key={sentence}>{sentence}</p>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="price-limits">{priceLimits(data)}</p>
    </div>
  );
}
