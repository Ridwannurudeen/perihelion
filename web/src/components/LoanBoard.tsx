import { useMemo, useState, type FormEvent } from "react";
import type { LoanEntry, LoanSnapshot } from "../lib/chain";
import type { Deployment, LoanRef } from "../lib/deployment";
import { auctionTerms, formatBps } from "../lib/auction";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import {
  formatAmount as formatTokenAmount,
  formatInteger,
  formatRelativeTime,
  formatTimestamp,
  formatUnits,
  shortAddress,
} from "../lib/format";
import { assetLabel } from "./types";
import {
  CodeChip,
  Field,
  Notice,
  Spinner,
  StatusStamp,
} from "./ui";

function LoanRailItem({
  escrow,
  index,
  label,
  entry,
  selected,
  onSelect,
}: {
  escrow: string;
  index: number;
  label?: string;
  entry: LoanEntry | undefined;
  selected: boolean;
  onSelect: () => void;
}) {
  const snapshot = entry?.snapshot ?? null;
  return (
    <li>
      <button
        type="button"
        className={`loan-rail-item ${selected ? "active" : ""}`}
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
      >
        <span className="loan-rail-top">
          <span className="loan-rail-index">
            Loan {String(index + 1).padStart(2, "0")}
          </span>
          {snapshot ? (
            <StatusStamp status={snapshot.status} />
          ) : (
            <span className="loan-rail-pending">
              {entry?.error ? "Error" : "Reading…"}
            </span>
          )}
        </span>
        <span className="loan-rail-name">{label ?? "Escrow"}</span>
        <code className="loan-rail-id">{shortAddress(escrow, 7, 6)}</code>
        {snapshot ? (
          <span className="loan-rail-figures">
            <span>GATED {formatUnits(snapshot.gatedHeld)}</span>
            <span>NOTE out {formatUnits(snapshot.outstanding)}</span>
          </span>
        ) : null}
      </button>
    </li>
  );
}

function AuctionBlock({
  snapshot,
  deployment,
  ledger,
}: {
  snapshot: LoanSnapshot;
  deployment: Deployment;
  ledger: number;
}) {
  if (snapshot.auctionState === "unknown") {
    return (
      <div className="auction-idle auction-unknown" role="status">
        <span className="auction-idle-mark" aria-hidden="true" />
        <div>
          <strong>Auction state unknown</strong>
          <p>
            The Blend auction read failed at ledger {formatInteger(ledger)}:{" "}
            <code>{snapshot.auctionError}</code>. Refresh to retry; the app
            does not treat an unreadable auction as absent.
          </p>
        </div>
      </div>
    );
  }
  const auction = snapshot.auction;
  if (snapshot.auctionState === "absent" || !auction) {
    return (
      <div className="auction-idle">
        <span className="auction-idle-mark" aria-hidden="true" />
        <div>
          <strong>No live liquidation auction</strong>
          <p>
            Blend opens one through an{" "}
            <span title="Contract call: new_auction">operator call</span> when
            the position falls under its collateral requirement; this app only
            reads, fills and settles auctions. A live auction also unlocks
            anyone to settle.
          </p>
        </div>
      </div>
    );
  }
  const noteAsset = deployment.contracts.note;
  const usdcAsset = deployment.contracts.usdc;
  const rawBid = auction.bid.find((item) => item.asset === usdcAsset)?.amount ?? 0n;
  const rawLot = auction.lot.find((item) => item.asset === noteAsset)?.amount ?? 0n;
  const terms = auctionTerms({
    bidRaw: rawBid,
    lotRaw: rawLot,
    auctionBlock: auction.block,
    ledger,
    noteBRate: auction.noteBRate,
    usdcDRate: auction.usdcDRate,
  });
  return (
    <div className="auction-live" aria-label="Live liquidation auction">
      <div className="auction-live-head">
        <span className="auction-pulse" aria-hidden="true" />
        <span className="auction-live-title">Live liquidation auction</span>
        <span className="auction-block">
          started at ledger block {formatInteger(auction.block)}
        </span>
      </div>
      <div className="auction-terms-line">
        Elapsed <strong>{formatInteger(terms.progress.elapsedLedgers)}</strong>{" "}
        ledgers · lot ramp{" "}
        <strong>{formatBps(terms.progress.lotAvailableBps)}</strong> · current
        bid <strong>{formatBps(terms.progress.bidBps)}</strong>
      </div>
      <div className="auction-grid">
        <div>
          <div className="eyebrow">Lot · filler receives (bTokens)</div>
          <ul className="auction-list">
            {auction.lot.length === 0 ? (
              <li>Empty lot</li>
            ) : (
              auction.lot.map((item) => {
                const isNote = item.asset === noteAsset;
                return (
                  <li key={`lot-${item.asset}`}>
                    <span>
                      raw {formatUnits(item.amount)}{" "}
                      {isNote ? "bTokens" : assetLabel(item.asset, deployment)}
                    </span>
                    <strong>
                      {isNote
                        ? `≈ ${formatTokenAmount(terms.lotUnderlying, "NOTE")}`
                        : assetLabel(item.asset, deployment)}
                    </strong>
                  </li>
                );
              })
            )}
          </ul>
          {rawLot > 0n ? (
            <p className="auction-foot">
              Available now at the ramp: ≈{" "}
              {formatTokenAmount(terms.availableLotUnderlying, "NOTE")} of the{" "}
              {formatTokenAmount(terms.lotUnderlying, "NOTE")} lot.
            </p>
          ) : null}
        </div>
        <div>
          <div className="eyebrow">Bid · filler gives (dTokens)</div>
          <ul className="auction-list">
            {auction.bid.length === 0 ? (
              <li>Zero bid</li>
            ) : (
              auction.bid.map((item) => {
                const isUsdc = item.asset === usdcAsset;
                return (
                  <li key={`bid-${item.asset}`}>
                    <span>
                      raw {formatUnits(item.amount)}{" "}
                      {isUsdc ? "dTokens" : assetLabel(item.asset, deployment)}
                    </span>
                    <strong>
                      {isUsdc
                        ? `full ≈ ${formatTokenAmount(terms.fullBidUnderlying, "USDC")}`
                        : assetLabel(item.asset, deployment)}
                    </strong>
                  </li>
                );
              })
            )}
          </ul>
          {rawBid > 0n ? (
            <p className="auction-foot">
              Effective bidder debt now: ≈{" "}
              {formatTokenAmount(terms.effectiveBidUnderlying, "USDC")} (
              {formatBps(terms.progress.bidBps)} of the full bid). The escrow
              cover-fill estimate is separate:{" "}
              {formatTokenAmount(terms.coverBidUsdc, "USDC")}.
            </p>
          ) : null}
        </div>
      </div>
      <p className="auction-foot">
        Filling moves Blend accounting positions (NOTE bTokens and USDC
        dTokens) to the filler&apos;s Blend account; effective terms scale with
        elapsed ledgers. Fill it from the Outsider console; the seized NOTE can
        only leave Blend for a registered holder.
      </p>
    </div>
  );
}

function LoanDetail({
  snapshot,
  escrow,
  index,
  label,
  deployment,
  now,
  ledger,
}: {
  snapshot: LoanSnapshot;
  escrow: string;
  index: number;
  label?: string;
  deployment: Deployment;
  now: number;
  ledger: number;
}) {
  const { loan } = snapshot;
  const auction = snapshot.auction;
  return (
    <article className="panel loan-detail" aria-label="Selected loan">
      <header className="loan-detail-head">
        <div>
          <div className="eyebrow">
            Loan {String(index + 1).padStart(2, "0")} · escrow ledger
          </div>
          <h2>{label ?? "Covered loan escrow"}</h2>
          <div className="loan-detail-ids">
            <CodeChip
              value={escrow}
              prefix="Escrow"
              display={shortAddress(escrow, 10, 8)}
              full={false}
            />
            {snapshot.gatedAuthorized === false ? (
              <span className="flag-warn">Escrow is not authorized on GATED</span>
            ) : null}
          </div>
        </div>
        <div className="loan-detail-stamps">
          <StatusStamp status={snapshot.status} />
          {snapshot.auctionState === "unknown" ? (
            <span className="stamp status-auction">Auction unknown</span>
          ) : auction ? (
            <span className="stamp status-auction">Auction live</span>
          ) : null}
        </div>
      </header>

      <div className="figure-grid">
        <div className="figure">
          <div className="figure-label">Reserve</div>
          <div key={loan.reserve} className="figure-value">{formatUnits(loan.reserve)}</div>
          <div className="figure-sub">USDC reserved by the buyer</div>
        </div>
        <div className="figure">
          <div className="figure-label">Collateral</div>
          <div key={loan.collateral_amount} className="figure-value">{formatUnits(loan.collateral_amount)}</div>
          <div className="figure-sub">
            {loan.collateral_amount > 0n ? "GATED posted by the borrower" : "GATED posts when the borrower opens"}
          </div>
        </div>
        <div className="figure">
          <div className="figure-label">Blend debt</div>
          <div key={snapshot.debt} className="figure-value">{formatUnits(snapshot.debt)}</div>
          <div className="figure-sub">USDC · from Blend positions</div>
        </div>
        <div className="figure">
          <div className="figure-label">Maturity</div>
          <div key={loan.maturity} className="figure-value figure-value-date">
            {formatTimestamp(loan.maturity)}
          </div>
          <div className="figure-sub">{formatRelativeTime(loan.maturity, now)}</div>
        </div>
      </div>

      <div className="mini-grid">
        <div className="mini-figure">
          <div className="figure-label">GATED held in escrow</div>
          <div key={snapshot.gatedHeld} className="mini-value tone-gated">{formatUnits(snapshot.gatedHeld)}</div>
          <div className="figure-sub">
            buyer can claim {formatUnits(snapshot.claimableGated)}
          </div>
        </div>
        <div className="mini-figure">
          <div className="figure-label">NOTE outstanding</div>
          <div key={snapshot.outstanding} className="mini-value tone-note">{formatUnits(snapshot.outstanding)}</div>
          <div className="figure-sub">minted for this escrow by the cover</div>
        </div>
        <div className="mini-figure">
          <div className="figure-label">NOTE collateral in Blend</div>
          <div key={snapshot.noteCollateral} className="mini-value">{formatUnits(snapshot.noteCollateral)}</div>
          <div className="figure-sub">
            {snapshot.noteCollateralRaw > 0n
              ? "from the escrow's Blend position"
              : "none posted yet"}
          </div>
        </div>
        <div className="mini-figure">
          <div className="figure-label">USDC cash in escrow</div>
          <div key={snapshot.usdcCash} className="mini-value tone-usdc">{formatUnits(snapshot.usdcCash)}</div>
          <div className="figure-sub">
            {snapshot.status === "Settled" && snapshot.usdcCash > 0n
              ? "held for the buyer's claim"
              : "the reserve waiting for settlement"}
          </div>
        </div>
      </div>

      <div className="party-grid">
        <div className="party">
          <div className="eyebrow">Borrower</div>
          <div className="party-row">
            <CodeChip value={loan.borrower} display={shortAddress(loan.borrower, 8, 6)} />
          </div>
        </div>
        <div className="party">
          <div className="eyebrow">Buyer</div>
          <div className="party-row">
            <CodeChip value={loan.buyer} display={shortAddress(loan.buyer, 8, 6)} />
          </div>
        </div>
      </div>

      <AuctionBlock snapshot={snapshot} deployment={deployment} ledger={ledger} />
    </article>
  );
}

export function TrackLoanForm({
  onTrackLoan,
}: {
  onTrackLoan: (escrow: string) => string | null;
}) {
  const loanEvidence = useMemo(() => parseLoanEvidence(embeddedLoanEvidence()), []);
  const [trackInput, setTrackInput] = useState("");
  const [trackError, setTrackError] = useState<string | null>(null);

  const submitTrack = (event: FormEvent) => {
    event.preventDefault();
    const error = onTrackLoan(trackInput.trim());
    if (error) {
      setTrackError(error);
      return;
    }
    setTrackInput("");
    setTrackError(null);
  };

  return (
    <form className="track-form" onSubmit={submitTrack}>
      <Field
        label="Track an escrow"
        htmlFor="track-loan"
        hint={
          <>
            This list does not show every loan.{" "}
            {loanEvidence.evidence?.network === "testnet" ? (
              <>
                The frozen and the taken-back loan are on the{" "}
                <a href="/app?loan=frozen">loan evidence page</a>.{" "}
              </>
            ) : null}
            Any covered-escrow contract id on this deployment can be read here.
          </>
        }
        error={trackError}
      >
        <div className="input-with-button">
          <input
            id="track-loan"
            className="input mono"
            placeholder="C…"
            value={trackInput}
            onChange={(event) => {
              setTrackInput(event.target.value);
              setTrackError(null);
            }}
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" className="btn btn-small">
            Track
          </button>
        </div>
      </Field>
    </form>
  );
}

export function LoanBoard({
  deployment,
  loanRefs,
  entries,
  selectedEscrow,
  onSelect,
  onTrackLoan,
  now,
  ledger,
  loading,
  dataUnavailable,
}: {
  deployment: Deployment;
  loanRefs: LoanRef[];
  entries: LoanEntry[];
  selectedEscrow: string | null;
  onSelect: (escrow: string) => void;
  onTrackLoan: (escrow: string) => string | null;
  now: number;
  ledger: number;
  loading: boolean;
  dataUnavailable: boolean;
}) {
  const selectedIndex = selectedEscrow
    ? loanRefs.findIndex((ref) => ref.escrow === selectedEscrow)
    : -1;
  const selectedRef = selectedIndex >= 0 ? loanRefs[selectedIndex] : undefined;
  const selectedEntry = selectedEscrow
    ? entries.find((entry) => entry.escrow === selectedEscrow)
    : undefined;

  return (
    <div className="loan-board">
      <aside className="panel loan-rail" aria-label="Tracked loans">
        <div className="rail-head">
          <div>
            <div className="eyebrow">Positions</div>
            <h2>Listed loans</h2>
          </div>
          <span className="count-badge">{loanRefs.length}</span>
        </div>
        <ul className="loan-rail-list">
          {loanRefs.map((ref, index) => (
            <LoanRailItem
              key={ref.escrow}
              escrow={ref.escrow}
              index={index}
              label={ref.label}
              entry={entries.find((entry) => entry.escrow === ref.escrow)}
              selected={ref.escrow === selectedEscrow}
              onSelect={() => onSelect(ref.escrow)}
            />
          ))}
        </ul>
        <TrackLoanForm onTrackLoan={onTrackLoan} />
      </aside>

      <section className="loan-stage" aria-label="Loan detail">
        {!selectedEscrow || !selectedRef ? (
          <div className="panel empty-stage">
            <div className="eyebrow">No loan selected</div>
            <h2>Start with a loan escrow</h2>
            <p>
              Covered loans are separate escrow contracts opened through the{" "}
              <span title="Contract call: cover.open_loan">cover</span>. Once
              the deployment file lists one (or you track one by id), its
              terms, Blend position, live auction and shared-pool backing
              appear here.
            </p>
            {dataUnavailable ? (
              <Notice tone="error" title="The chain read failed">
                The dashboard could not be loaded. Use Refresh to try again.
              </Notice>
            ) : null}
          </div>
        ) : selectedEntry?.snapshot ? (
          <LoanDetail
            snapshot={selectedEntry.snapshot}
            escrow={selectedEscrow}
            index={selectedIndex}
            label={selectedRef.label}
            deployment={deployment}
            now={now}
            ledger={ledger}
          />
        ) : selectedEntry?.error ? (
          <div className="panel empty-stage">
            <div className="eyebrow">Loan read failed</div>
            <h2>This escrow could not be read</h2>
            <p className="mono error-block">{selectedEntry.error}</p>
            <p>
              Check that the id is a covered-escrow deployed by this market's
              cover, then refresh.
            </p>
          </div>
        ) : (
          <div className="panel empty-stage">
            <Spinner label={loading ? "Reading the loan from the network…" : "Waiting for the loan snapshot…"} />
          </div>
        )}
      </section>
    </div>
  );
}
