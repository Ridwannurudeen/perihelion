import { auctionNoticeModel, formatBps, poolStatusLabel } from "../lib/auction";
import { formatInteger } from "../lib/format";
import { planForLoan } from "../lib/settle";
import type { ConsoleContext } from "./types";
import { Notice } from "./ui";

function outcomeCopy(
  outcome: "deletes-auction" | "fills-cover-bid" | "deletes-stale" | "waits-decaying",
): string {
  switch (outcome) {
    case "deletes-auction":
      return "deletes the live auction in the same call";
    case "fills-cover-bid":
      return "fills the auction from the cover at the whole bid";
    case "waits-decaying":
      return "waits with EscrowError.AuctionDecaying until the auction is stale";
    case "deletes-stale":
      return "deletes the stale auction with del_auction and exits";
  }
}

/**
 * Explains the live auction's actual execution branches from the same state
 * the settlement forecast uses: on an active pool repay and settle delete it
 * in the same call; on an on-ice or frozen pool the bid is whole through
 * block +200, waits during +201 to +499, goes stale at +500, and a qualifying
 * bad-debt cover fill can still run during the decaying window. An unreadable
 * auction stays an explicit unknown state.
 */
export function AuctionNotice({ ctx }: { ctx: ConsoleContext }) {
  const loan = ctx.selectedLoan;
  if (!loan || loan.status !== "Open") return null;
  if (loan.auctionState === "unknown") {
    return (
      <Notice
        tone="warn"
        title="Auction state unknown"
        className="auction-decay-note"
      >
        The Blend auction read failed at ledger{" "}
        <strong>{formatInteger(ctx.market.ledger)}</strong>:{" "}
        <code>{loan.auctionError}</code>. The app will not assume there is no
        auction; refresh to retry before relying on an exit forecast.
      </Notice>
    );
  }
  const auction = loan.auction;
  if (loan.auctionState !== "present" || !auction) return null;
  const loanPlan = planForLoan(loan, ctx.market);
  const model = auctionNoticeModel({
    auctionBlock: auction.block,
    ledger: ctx.market.ledger,
    poolStatus: ctx.market.poolStatus,
    coverFillQualifies: loanPlan.plan.branch === "coverFill",
  });
  const pool = poolStatusLabel(ctx.market.poolStatus);
  const tone = model.repay === "waits-decaying" ? "warn" : "info";
  const title =
    model.phase === "active-pool"
      ? "Live auction on an active pool"
      : model.phase === "whole"
        ? `Live auction on a pool that is ${pool}: bid still whole`
        : model.phase === "decaying"
          ? "Auction bid decaying: ordinary exits wait, qualifying cover fills can run"
          : "Live auction is stale: del_auction lets the loan exit";
  return (
    <Notice tone={tone} title={title} className="auction-decay-note">
      The Blend pool is {pool} (status {ctx.market.poolStatus}). The auction
      started at ledger {formatInteger(auction.block)}: elapsed{" "}
      <strong>{formatInteger(model.elapsedLedgers)} ledgers</strong>, bid at{" "}
      <strong>{formatBps(model.bidBps)}</strong>. Repayment{" "}
      {outcomeCopy(model.repay)}; ordinary settlement{" "}
      {outcomeCopy(model.settleOrdinary)}.{" "}
      {model.settleCoverFill
        ? "A qualifying bad-debt cover fill is available for this position and runs before ordinary auction deletion."
        : "This position does not take the qualifying bad-debt cover-fill branch."}{" "}
      {model.initiatedByOperator}
    </Notice>
  );
}
