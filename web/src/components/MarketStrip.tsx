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
          shares (GATED) paid = receipts × shares in the pool ÷ receipts owed,
          rounded down · Blend pool: {poolStatusLabel(market.poolStatus)} (
          {market.poolStatus})
        </span>
      </div>
      <div className="market-metrics">
        <div className="market-metric">
          <div className="market-label">Loan receipts owed shares</div>
          <div key={market.pooledNotes} className="market-value">{formatUnits(supply.obligations)}</div>
          <div className="market-sub">
            NOTE left after auctions, with requests that are still waiting
          </div>
        </div>
        <div className="market-metric">
          <div className="market-label">Redemptions waiting</div>
          <div key={supply.pendingBurned} className="market-value">{formatUnits(supply.pendingBurned)}</div>
          <div className="market-sub">
            NOTE given up by holders who have not got their shares yet
          </div>
        </div>
        <div className="market-metric">
          <div className="market-label">Not redeemed yet</div>
          <div key={supply.requestable} className="market-value">{formatUnits(supply.requestable)}</div>
          <div className="market-sub">
            NOTE whose holder can still ask for shares
          </div>
        </div>
        <div className="market-metric">
          <div className="market-label">Shares paid per receipt</div>
          <div key={rate} className="market-value">
            {rate === null ? "No pool yet" : `${rate}`}
            {rate !== null ? <span className="market-unit"> GATED / NOTE</span> : null}
          </div>
          <div className="market-sub">
            {percent === null
              ? "appears once a liquidated loan settles"
              : `${percent} of face value · ${formatUnits(market.pooledGated)} GATED in the pool`}
          </div>
        </div>
      </div>
    </section>
  );
}
