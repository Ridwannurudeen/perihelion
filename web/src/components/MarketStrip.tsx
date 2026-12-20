import type { MarketSnapshot } from "../lib/chain";
import { poolStatusLabel } from "../lib/auction";
import {
  formatFaceValuePercent,
  formatRate,
  formatUnits,
} from "../lib/format";
import { pooledSupply } from "../lib/redeem";
import { WaveIcon } from "./icons";

export function MarketStrip({ market }: { market: MarketSnapshot }) {
  const rate = formatRate(market.pooledGated, market.pooledNotes, 4);
  const percent = formatFaceValuePercent(market.pooledGated, market.pooledNotes, 2);
  const supply = pooledSupply(market.pooledNotes, market.pendingNotes);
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
          <div className="market-label">Pooled obligations</div>
          <div key={market.pooledNotes} className="market-value">{formatUnits(supply.obligations)}</div>
          <div className="market-sub">
            NOTE obligations incl. burned pending claims
          </div>
        </div>
        <div className="market-metric">
          <div className="market-label">Burned pending claims</div>
          <div key={supply.pendingBurned} className="market-value">{formatUnits(supply.pendingBurned)}</div>
          <div className="market-sub">
            burned by pending redemptions, still in the denominator
          </div>
        </div>
        <div className="market-metric">
          <div className="market-label">Requestable supply</div>
          <div key={supply.requestable} className="market-value">{formatUnits(supply.requestable)}</div>
          <div className="market-sub">
            pooled obligations minus burned pending claims
          </div>
        </div>
        <div className="market-metric">
          <div className="market-label">Pooled GATED / payout rate</div>
          <div key={rate} className="market-value">
            {rate === null ? "No pool yet" : `${rate}`}
            {rate !== null ? <span className="market-unit"> GATED / NOTE</span> : null}
          </div>
          <div className="market-sub">
            {percent === null
              ? "appears once a liquidated loan settles"
              : `${percent} of face value · pooled GATED ${formatUnits(market.pooledGated)}`}
          </div>
        </div>
      </div>
    </section>
  );
}
