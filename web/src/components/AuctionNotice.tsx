import { auctionWindow, poolStatusLabel } from "../lib/auction";
import { formatInteger } from "../lib/format";
import type { ConsoleContext } from "./types";
import { Notice } from "./ui";

/**
 * Explains the live auction window on the repay and settle cards. On a pool
 * that is on ice or frozen, Blend refuses to delete a live auction, so the
 * escrow waits out the decaying bid (start block + 201 to + 499) and deletes
 * the auction with `del_auction` once it is stale at start block + 500.
 */
export function AuctionNotice({ ctx }: { ctx: ConsoleContext }) {
  const loan = ctx.selectedLoan;
  if (!loan || loan.status !== "Open" || !loan.auction) return null;
  const block = loan.auction.block;
  const ledger = ctx.market.ledger;
  const status = ctx.market.poolStatus;
  const window = auctionWindow(block, ledger, status);
  const pool = poolStatusLabel(status);

  if (window.phase === "decaying") {
    return (
      <Notice
        tone="warn"
        title="AuctionDecaying: repay and settle wait for the auction to go stale"
        className="auction-decay-note"
      >
        The Blend pool is {pool} (status {status}), so it refuses to delete the
        live auction. The bid began decaying after ledger{" "}
        <strong>{formatInteger(window.fullBidEndsAt)}</strong>.{" "}
        <strong>{formatInteger(window.ledgersToStale)}</strong>{" "}
        {window.ledgersToStale === 1 ? "ledger remains" : "ledgers remain"}{" "}
        until the auction is stale at ledger{" "}
        <strong>{formatInteger(window.staleAt)}</strong>; repay and settle then
        delete it through <code>del_auction</code> and the loan exits, paying
        the full debt.
      </Notice>
    );
  }

  if (window.phase === "stale") {
    return (
      <Notice
        tone="warn"
        title="Live auction is stale: del_auction lets the loan exit"
        className="auction-decay-note"
      >
        The auction started at ledger {formatInteger(block)} and passed its
        500-ledger stale mark at ledger{" "}
        <strong>{formatInteger(window.staleAt)}</strong> (now ledger{" "}
        {formatInteger(ledger)}). Repay and settle delete the stale auction
        through <code>del_auction</code> before closing the loan.
      </Notice>
    );
  }

  if (window.phase === "whole") {
    return (
      <Notice
        tone="info"
        title={`Live auction on a pool that is ${pool}`}
        className="auction-decay-note"
      >
        The bid is still whole through ledger{" "}
        <strong>{formatInteger(window.fullBidEndsAt)}</strong>, so repay and
        settle fill the auction from the cover at the full bid. From ledger{" "}
        {formatInteger(window.fullBidEndsAt + 1)} to{" "}
        {formatInteger(window.staleAt - 1)} the bid decays and either call
        would fail with <code>EscrowError.AuctionDecaying</code>; the auction
        is stale at ledger <strong>{formatInteger(window.staleAt)}</strong>{" "}
        ({formatInteger(window.ledgersToStale)} ledgers away), when{" "}
        <code>del_auction</code> lets the loan exit.
      </Notice>
    );
  }

  return (
    <Notice tone="info" className="auction-decay-note">
      Live auction started at ledger {formatInteger(block)}. On an active pool
      repay and settle delete it in the same call. If the pool is on ice or
      frozen, either call blocks with{" "}
      <code>EscrowError.AuctionDecaying</code> from ledger{" "}
      {formatInteger(window.fullBidEndsAt + 1)} to{" "}
      {formatInteger(window.staleAt - 1)} and exits through{" "}
      <code>del_auction</code> once the auction is stale at ledger{" "}
      <strong>{formatInteger(window.staleAt)}</strong> (
      {formatInteger(window.ledgersToStale)} ledgers away).
    </Notice>
  );
}
