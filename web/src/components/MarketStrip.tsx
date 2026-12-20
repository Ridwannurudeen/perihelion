import type { MarketSnapshot } from "../lib/chain";
import { poolStatusLabel } from "../lib/auction";
import {
  formatFaceValuePercent,
  formatRate,
  formatUnits,
} from "../lib/format";
import { WaveIcon } from "./icons";

export function MarketStrip({ market }: { market: MarketSnapshot }) {
  const rate = formatRate(market.pooledGated, market.pooledNotes, 4);
  const percent = formatFaceValuePercent(market.pooledGated, market.pooledNotes, 2);
  return (
    <section className="market-strip" aria-label="Shared redemption pool">
      <div className="market-head">
        <span className="market-title">
          <WaveIcon />
          Shared redemption pool
        </span>
        <span className="market-formula">
          payout = amount × pooled GATED ÷ pooled NOTE, rounded down · Blend pool:{" "}
          {poolStatusLabel(market.poolStatus)} ({market.poolStatus})
        </span>
      </div>
      <div className="market-metrics">
        <div className="market-metric">
          <div className="market-label">Pooled NOTE</div>
          <div key={market.pooledNotes} className="market-value">{formatUnits(market.pooledNotes)}</div>
          <div className="market-sub">orphaned NOTE in circulation</div>
        </div>
        <div className="market-metric">
          <div className="market-label">Pooled GATED</div>
          <div key={market.pooledGated} className="market-value">{formatUnits(market.pooledGated)}</div>
          <div className="market-sub">backing, capped by the cover's GATED balance</div>
        </div>
        <div className="market-metric">
          <div className="market-label">Current payout rate</div>
          <div key={rate} className="market-value">
            {rate === null ? "No pool yet" : `${rate}`}
            {rate !== null ? <span className="market-unit"> GATED / NOTE</span> : null}
          </div>
          <div className="market-sub">
            {percent === null
              ? "appears once a liquidated loan settles"
              : `${percent} of face value`}
          </div>
        </div>
      </div>
    </section>
  );
}
