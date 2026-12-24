import type { PricePanelData } from "../lib/price-panel";
import {
  priceLimits,
  priceSummaryRows,
  priceTestDetails,
  type PriceSummaryRow,
} from "../lib/price-copy";

const HOME_ROWS: readonly PriceSummaryRow[] = [
  {
    title: "Price feed stops",
    plain: "Nobody can start a liquidation. The borrower can still repay.",
    covered: "When due, anyone can close it from the locked cash.",
  },
  {
    title: "Feed stops, shares frozen",
    plain: "Same wait. Later, Blend's safety fund took on unpaid debt.",
    covered:
      "Still closes when due. The buyer waits for the shares and bears any fall in their price.",
  },
  {
    title: "What it costs",
    plain: "No buyer's cash is tied up.",
    covered:
      "At least one USDC locked for every USDC lent. A late borrower can lose the shares.",
  },
];

function PriceTable({
  heading,
  rows,
}: {
  heading: string;
  rows: readonly PriceSummaryRow[];
}) {
  return (
    <table className="price-table">
      <thead>
        <tr>
          <th scope="col">{heading}</th>
          <th scope="col">Plain Blend loan</th>
          <th scope="col">Covered loan</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.title}>
            <th scope="row">{row.title}</th>
            <td data-label="Plain Blend loan">{row.plain}</td>
            <td data-label="Covered loan">{row.covered}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function lockedCash(data: PricePanelData): string {
  return data.setup.reserve.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** No amounts: the home page uses one set of loan numbers, the paid example. */
export function PriceHome() {
  return (
    <>
      <p>
        Local test: two equal loans on the same shares and price feed. Only the
        covered loan has a due date, and it has more cash locked than in the
        example above.
      </p>
      <PriceTable heading="What happens" rows={HOME_ROWS} />
    </>
  );
}

export function PricePanel({ data }: { data: PricePanelData | null }) {
  if (!data) return null;
  const { setup } = data;
  const shares = setup.shares.toLocaleString("en-US");
  return (
    <div className="price-panel wide">
      <p>
        {data.label === "local" ? "Local test" : "Test"}: two equal loans of{" "}
        {setup.loan} on the same {shares} shares, one plain and one covered. The
        covered loan is due in {setup.maturityDays} days and has {lockedCash(data)}{" "}
        locked for this test. Made-up prices, except the first, copied from
        testnet. On both loans the borrower can repay while no auction runs.
      </p>
      <PriceTable heading="Event" rows={priceSummaryRows(data)} />
      <details className="price-details">
        <summary>Amounts and exceptions</summary>
        <p>
          {data.note} First share price {setup.firstPrice}. {setup.shareSource}.{" "}
          {setup.cashSources}.
        </p>
        {priceTestDetails(data).map((row) => (
          <div key={row.title}>
            <h3>{row.title}</h3>
            <p className="price-feed-status">
              Feed: {row.feedStatus}
              {row.price !== null ? `, price ${row.price}` : ""}
            </p>
            <p>
              <strong>Plain Blend loan.</strong> {row.plain.join(" ")}
            </p>
            <p>
              <strong>Covered loan.</strong> {row.covered.join(" ")}
            </p>
          </div>
        ))}
        <p className="price-limits">{priceLimits(data)}</p>
      </details>
    </div>
  );
}
