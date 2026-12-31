/**
 * Freeze it yourself: the public sandbox page. Two equal loans start in one
 * transaction, the visitor freezes the shares as the issuer, and one click
 * tries to close both. Every claim is backed by a transaction link or a fresh
 * chain read with its ledger number.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ReaderOrbit } from "../components/ReaderOrbit";
import { BorrowerFace } from "./BorrowerFace";
import { NOT_ANSWERING_LINE, OFFLINE_LINE } from "./borrower-copy";
import {
  checkDirectClose,
  collectAction,
  closeLinkFor,
  defaultSleep,
  ensureVisitorFundedAction,
  findCloseTxFor,
  fundSecondAccountAction,
  issuerAction,
  loadBoard,
  loadEscrowFor,
  loadFreezeEvidenceFor,
  loadState,
  repayCoveredAction,
  settleCoveredAction,
  settleDirectAction,
  shortAddress,
  startSandboxLoans,
  tryDirectAction,
  type ActionOutcome,
  type DirectCheck,
  type EscrowReadResult,
  type SandboxRuntime,
} from "./contracts";
import {
  HEADING,
  BORROWER_TERM_SECONDS,
  DEFAULT_TERM_SECONDS,
  HONEST_LINE,
  networkName,
  testNote,
  controlNote,
  ORDER_UNKNOWN,
  ORDER_NOT_READ,
  NETWORK_BUSY,
  NOT_CONFIRMED,
  NOT_SENT,
  CHECK_FAILED,
  START_TITLE,
  UNREAD_TITLE,
  UNREAD_LINE,
  START_LINE,
  KEYS_ON_PRESS_NOTE,
  IMPORTED_KEY_NOTE,
  STORAGE_BLOCKED,
  SECRET_SAVED_WARNING,
  SECRET_NOT_SAVED_WARNING,
  SAVED_LOAN_TITLE,
  SAVED_LOAN_LINE,
  SAVED_LOAN_UNREAD,
  OPEN_SAVED_LOAN,
  START_NEW_LOAN,
  START_TWO_LOANS,
  READING_LOAN,
  RESUME_MY_LOAN,
  START_AGAIN,
  USE_OWN_WALLET,
  USE_THIS_WALLET,
  RETRY,
  STARTED_TEXT,
  TWO_LOANS_INTRO,
  TWO_LOANS_TERMS,
  COL_LEFT,
  COL_RIGHT,
  DIRECT_NOTE,
  REFUSAL_TX_LABEL,
  REFUSAL_TX_NOTE,
  BUYER_SIDES_NOTE,
  FREEZE_BUTTON,
  TAKE_BACK_BUTTON,
  CLOSE_BOTH_BUTTON,
  CLOSE_ONE_BUTTON,
  CLOSE_ONE_LINK,
  SEE_WHO_PAID_BUTTON,
  WHO_PAID_SHOWN,
  HOW_IT_WORKS_LINK,
  HOW_IT_WORKS_HREF,
  RESULT_REFUSED,
  LEFT_REFUSED_LINE,
  LEFT_REFUSED_LIFTED_LINE,
  CHECKED_ONLY,
  CHECKED_ONLY_LIFTED,
  RECORD_REFUSAL_BUTTON,
  TRY_DIRECT_BUTTON,
  RESULT_CLOSED,
  RIGHT_CLOSED_LINE,
  CLOSE_TX_GONE,
  LEFT_ALREADY_CLOSED,
  LEFT_ALREADY_CLOSED_TAG,
  LEFT_AFTER_FREEZE_TAG,
  LEFT_DIRECT_CLOSED_AFTER,
  LEFT_DIRECT_CLOSED,
  LEFT_STILL_OPEN,
  TAKEBACK_NOTICE,
  LENDERS_PARTY,
  LENDERS_PARTY_BOTH,
  LENDERS_PARTY_ONE,
  BUYER_PARTY,
  BUYER_PARTY_TAKEBACK,
  BORROWER_PARTY,
  WHAT_IT_COST_LABEL,
  WAIT_LINE_BOTH,
  WAIT_LINE_ONE,
  OPEN_TITLE,
  FROZEN_TITLE,
  TAKEN_BACK_TITLE,
  CLOSE_NOW_LINE,
  FROZEN_LEFT_LINE,
  FROZEN_RIGHT_LINE,
  COVERED_OPEN_LINE,
  DIRECT_OPEN_LINE,
  NOT_STARTED_LEFT,
  NOT_STARTED_RIGHT,
  PAY_BUYER_BUTTON,
  LIFT_FREEZE_BUTTON,
  LET_OTHER_BUTTON,
  COPY_LINK_BUTTON,
  CLOSE_THIS_LOAN_BUTTON,
  FAUCET_BUSY,
  COST_TITLES,
  COST_WAYS_ON,
  NEW_TEST_ACCOUNT,
  NETWORK_DOWN,
  START_CONFLICT,
  CLOSED_BY_OTHER,
  CLOSED_BEFORE_FREEZE,
  REPAID_TITLE,
  REPAID_LINE,
  CLOSED_UNREAD_TITLE,
  CLOSED_UNREAD_LINE,
  START_NEW_RUN,
  FINISHED_RUN_LINK,
  NOT_DEPLOYED_TITLE,
  NOT_DEPLOYED,
  BOARD_NOTE,
  BOARD_UNAVAILABLE,
  BOARD_EMPTY,
  SECOND_ACCOUNT_LABEL,
  VISITOR_ACCOUNT_LABEL,
  CLOSER_HEADING,
  CLOSER_INTRO,
  CLOSER_INVALID,
  CLOSER_OPEN,
  CLOSER_DUE_NOW,
  CLOSER_FRIENDBOT_NOTE,
  CLOSER_WON,
  CLOSER_ALREADY,
  CLOSER_LOST,
  DEVICE_OFFLINE,
  LOCAL_NO_EXPLORER,
  closerWaitText,
  recordLaterText,
  BUSY_TEXT,
  STEP_RANGE,
  dueText,
  dueTextFor,
  boardText,
  type BusyStep,
} from "./copy";
import type { CostOutcome } from "./cost";
import { ResultIcon } from "./ResultIcon";
import {
  TEST_KEYS_LABEL,
  browserStorage,
  ensureKeys,
  generateBrowserKey,
  keyFromSecret,
  readKeys,
  saveImportedVisitor,
  startAgain,
  type SandboxKey,
  type SandboxKeys,
} from "./keys";
import {
  explorerTxUrl,
  hasCloseParam,
  marketConfigFor,
  parseCloseEscrow,
  selectNetwork,
  type MarketConfig,
  type SandboxNetwork,
} from "./market";
import { recordedLabel, recordedRunFor } from "./recorded";
import type { BoardResult } from "./board";
import type { FreezeEvidence, SandboxStateSnapshot, SeatView } from "./state";
import { looksLikeNetworkError } from "./tx";
import {
  CLOSE_COVERED_LABEL,
  REPAY_COVERED_LABEL,
  costText,
  directStep,
  pollDelayMs,
  transactionList,
  type TxEntry,
} from "./view";

const UNITS = 10_000_000n;

export function formatDollars(raw: bigint | null | undefined): string {
  if (raw === null || raw === undefined) return "not read";
  const negative = raw < 0n;
  const value = negative ? -raw : raw;
  const whole = value / UNITS;
  const fraction = (value % UNITS)
    .toString()
    .padStart(7, "0")
    .slice(0, 2);
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}.${fraction}`;
}

export function yesNo(value: boolean | null | undefined): string {
  if (value === null || value === undefined) return "not read";
  return value ? "yes" : "no";
}

type BoardState = { loading: true } | { loading: false; result: BoardResult };

function TxLink(props: {
  market: MarketConfig;
  label: string;
  hash: string;
  ledger?: number | null;
}) {
  const url = explorerTxUrl(props.market.network, props.hash);
  const short =
    props.hash.length > 16
      ? `${props.hash.slice(0, 8)}...${props.hash.slice(-6)}`
      : props.hash;
  return (
    <span className="sandbox-tx" data-hash={props.hash} title={props.hash}>
      <span className="sandbox-tx-label">{props.label}: </span>
      {url ? (
        <a href={url} target="_blank" rel="noreferrer">
          {short}
        </a>
      ) : (
        <code>{short}</code>
      )}
      {props.ledger !== null && props.ledger !== undefined ? (
        <span className="sandbox-muted"> (ledger {props.ledger})</span>
      ) : null}
    </span>
  );
}

/** The step or its result, for a visitor who hears the page instead of seeing it. */
function Said(props: { text: string }) {
  return (
    <p className="sandbox-said" role="status">
      {props.text}
    </p>
  );
}

function SandboxPage(props: {
  network: SandboxNetwork;
  heading?: string;
  /** On a phone, leave the room to the loans once a run has started. */
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <main
      id="content"
      tabIndex={-1}
      className={`sandbox${props.compact ? " sandbox-compact" : ""}`}
    >
      <header className="sandbox-hero">
        <ReaderOrbit />
        <h1>{props.heading ?? HEADING}</h1>
        <p>{HONEST_LINE}</p>
      </header>
      <p className="sandbox-meta">
        <strong className="sandbox-network">{networkName(props.network)}</strong>
        <span>{testNote(DEFAULT_TERM_SECONDS)}</span>
        {props.network === "local" ? <span>{LOCAL_NO_EXPLORER}</span> : null}
      </p>
      {props.children}
    </main>
  );
}

function RecordedRunPanel(props: { market: MarketConfig; summary?: string }) {
  const view = recordedRunFor(props.market.network, props.market.exampleTransactions);
  if (!view.available || view.entries.length === 0) return null;
  const label = recordedLabel(props.market.network);
  return (
    <details className="sandbox-details sandbox-recorded">
      <summary>{props.summary ?? `${label} (${view.entries.length})`}</summary>
      <p className="sandbox-muted">
        {props.summary ? `${label}. ` : ""}
        {view.note}
      </p>
      <ul className="sandbox-tx-list">
        {view.entries.map((entry) => (
          <li key={entry.action}>
            <TxLink
              market={props.market}
              label={entry.label}
              hash={entry.hash}
              ledger={null}
            />
          </li>
        ))}
      </ul>
    </details>
  );
}

function FaucetPanel(props: {
  market: MarketConfig;
  kind: "busy" | "failed";
  detail?: string;
  onRetry: () => void;
  /** Missing on the borrower page, which takes no secret keys. */
  onUseWallet?: (secret: string) => void;
  importError: string | null;
  savesKey: boolean;
}) {
  const [show, setShow] = useState(false);
  return (
    <section className="sandbox-alert sandbox-alert-warn" role="alert">
      <h2>{props.kind === "busy" ? FAUCET_BUSY : "The testnet faucet did not fund this account."}</h2>
      {props.detail ? <p className="sandbox-muted">{props.detail}</p> : null}
      <div className="sandbox-actions">
        <button type="button" className="sandbox-button" onClick={props.onRetry}>
          {RETRY}
        </button>
        {props.onUseWallet ? (
          <button
            type="button"
            className="sandbox-button sandbox-button-quiet"
            onClick={() => setShow((value) => !value)}
          >
            {USE_OWN_WALLET}
          </button>
        ) : null}
      </div>
      {show && props.onUseWallet ? (
        <ImportWalletForm
          id="sandbox-import-faucet"
          error={props.importError}
          savesKey={props.savesKey}
          onUseWallet={props.onUseWallet}
        />
      ) : null}
      <RecordedRunPanel market={props.market} />
    </section>
  );
}

/** What a pressed button is doing, and for how many seconds once it takes a while. */
function Doing({ step, now }: { step: BusyStep; now: number }) {
  const [since] = useState(() => Date.now());
  const seconds = Math.floor((now - since) / 1000);
  return seconds < 5 ? BUSY_TEXT[step] : BUSY_TEXT[step].replace(STEP_RANGE, `${seconds} s so far`);
}

/** The step costs more than the network or this account can carry. */
function CostPanel(props: {
  market: MarketConfig;
  issue: CostOutcome;
  /** Missing while a loan is open: its own buttons try the step again. */
  onRetry?: () => void;
  onNewAccount: () => void;
}) {
  const { reason, message } = props.issue;
  return (
    <section className="sandbox-alert sandbox-alert-warn" role="alert">
      <h2>{COST_TITLES[reason]}</h2>
      <p>{message}</p>
      <p>{COST_WAYS_ON[reason]}</p>
      <div className="sandbox-actions">
        {reason === "balance" ? (
          <button type="button" className="sandbox-button" onClick={props.onNewAccount}>
            {NEW_TEST_ACCOUNT}
          </button>
        ) : props.onRetry ? (
          <button type="button" className="sandbox-button" onClick={props.onRetry}>
            {RETRY}
          </button>
        ) : null}
      </div>
      <RecordedRunPanel market={props.market} />
    </section>
  );
}

function ImportWalletForm(props: {
  id: string;
  savesKey: boolean;
  onUseWallet: (secret: string) => void;
  error: string | null;
}) {
  const [secret, setSecret] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    props.onUseWallet(secret);
  };
  return (
    <form className="sandbox-import" onSubmit={submit}>
      <label className="sandbox-label" htmlFor={props.id}>
        {USE_OWN_WALLET}
      </label>
      <div className="sandbox-import-row">
        <input
          id={props.id}
          aria-describedby={`${props.id}-warning`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
          placeholder="S..."
        />
        <button type="submit" className="sandbox-button">
          {USE_THIS_WALLET}
        </button>
      </div>
      <p id={`${props.id}-warning`} className="sandbox-muted">
        {props.savesKey ? SECRET_SAVED_WARNING : SECRET_NOT_SAVED_WARNING}
      </p>
      {props.error ? <p className="sandbox-error" role="alert">{props.error}</p> : null}
    </form>
  );
}

/** Whose seat the visitor takes: the issuer on /try, the borrower on /app. */
type Face = "issuer" | "borrower";

export default function Sandbox({ face = "issuer" }: { face?: Face }) {
  const location =
    typeof window !== "undefined"
      ? window.location
      : {
          search: "",
          hostname: "testnet.invalid",
          pathname: "/try",
          origin: "https://example.invalid",
        };
  const network = selectNetwork(location, marketConfigFor("local") !== null);
  const market = useMemo(() => marketConfigFor(network), [network]);
  const closeMode = hasCloseParam(location.search);
  const closeEscrow = parseCloseEscrow(location.search);

  if (!market) {
    return (
      <SandboxPage network={network}>
        <section className="sandbox-card">
          <h2>{NOT_DEPLOYED_TITLE}</h2>
          <p>{NOT_DEPLOYED}</p>
        </section>
      </SandboxPage>
    );
  }

  if (closeMode) {
    return (
      <CloserPage market={market} escrow={closeEscrow} />
    );
  }

  return <MainPage face={face} market={market} network={network} location={location} />;
}

/** Read again and again, never two reads at once, and not while the tab is hidden. */
function usePolling(read: () => Promise<unknown>, delayMs: number | null) {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    if (delayMs === null) return;
    let stopped = false;
    let running = false;
    let timer: number | undefined;
    const tick = async () => {
      if (running || stopped) return;
      running = true;
      window.clearTimeout(timer);
      try {
        if (!document.hidden) await latest.current();
      } finally {
        running = false;
        if (!stopped) timer = window.setTimeout(() => void tick(), delayMs);
      }
    };
    const onVisible = () => {
      if (!document.hidden) void tick();
    };
    timer = window.setTimeout(() => void tick(), delayMs);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [delayMs]);
}

type FailedStep = { status: string; message?: string; detail?: string };

function failureNotice(outcome: FailedStep): string {
  if (outcome.status === "network") return NOT_SENT;
  if (outcome.status === "pending") {
    return outcome.message === NETWORK_BUSY ? NETWORK_BUSY : NOT_CONFIRMED;
  }
  return `${outcome.message ?? NOT_CONFIRMED}${outcome.detail ? ` (${outcome.detail})` : ""}`;
}

/** Blame the network only when this device has a connection. */
function downTitle(): string {
  return navigator.onLine ? NETWORK_DOWN : DEVICE_OFFLINE;
}

/** Changes when a step that looked unconfirmed turns out to have landed. */
function progressOf(state: SandboxStateSnapshot): string {
  return [
    state.kind,
    state.frozen,
    state.directSettled,
    state.directRefused,
    state.escrowCash,
    state.buyerShares,
  ].join("|");
}

function MainPage(props: {
  face: Face;
  market: MarketConfig;
  network: SandboxNetwork;
  location: { origin: string; pathname: string };
}) {
  const { face, market, network } = props;

  const [booted, setBooted] = useState(false);
  const [keys, setKeys] = useState<SandboxKeys | null>(null);
  const [snapshot, setSnapshot] = useState<SandboxStateSnapshot | null>(null);
  const [snapshotAt, setSnapshotAt] = useState(0);
  /** When a step of this run may have been sent without this page seeing it land. */
  const [unsureSince, setUnsureSince] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [networkDown, setNetworkDown] = useState(false);
  const [stateError, setStateError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyStep | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The raw error behind the notice, which the borrower page keeps out of the alert. */
  const [failureDetail, setFailureDetail] = useState<string | null>(null);
  const runtime: SandboxRuntime = useMemo(
    () => ({ market, onBusy: (message: string) => setNotice(message) }),
    [market],
  );
  const [storageBlocked] = useState(() => browserStorage() === null);
  const [faucetIssue, setFaucetIssue] = useState<{
    kind: "busy" | "failed";
    detail?: string;
  } | null>(null);
  const [costIssue, setCostIssue] = useState<CostOutcome | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  /** Keys that were already saved when the page opened, before any press here. */
  const [resumable, setResumable] = useState(false);
  /** Another tab's keys, already used for a loan. */
  const [savedLoan, setSavedLoan] = useState<SandboxKeys | null>(null);
  const [txLog, setTxLog] = useState<TxEntry[]>([]);
  const [board, setBoard] = useState<BoardState>({ loading: true });
  const [beforeClose, setBeforeClose] = useState<FreezeEvidence | null>(null);
  const [afterClose, setAfterClose] = useState<FreezeEvidence | null>(null);
  const [directCheck, setDirectCheck] = useState<DirectCheck | null>(null);
  const [directOutcome, setDirectOutcome] = useState<ActionOutcome<boolean> | null>(null);
  const [closeLink, setCloseLink] = useState<string | null>(null);
  const [showWhoPaid, setShowWhoPaid] = useState(false);
  const [shareStatus, setShareStatus] = useState<string | null>(null);
  const busyRef = useRef(false);
  const visitorRef = useRef<string | null>(null);
  const readRef = useRef({ started: 0, applied: 0, ledger: 0 });
  const unconfirmedRef = useRef<string | null>(null);
  const secondReadyRef = useRef(false);

  const addTx = (label: string, hash: string | undefined, ledger: number | null) => {
    if (!hash) return;
    setTxLog((previous) => [...previous, { label, hash, ledger }].slice(-24));
  };

  const refreshBoard = async () => {
    // The borrower page has no loan board.
    if (face === "borrower") return;
    const result = await loadBoard(runtime);
    // An answer from a node that lags must not replace a newer one.
    setBoard((shown) =>
      !shown.loading && shown.result.ok && result.ok && result.ledger < shown.result.ledger
        ? shown
        : { loading: false, result },
    );
  };

  const adoptKeys = (next: SandboxKeys | null) => {
    visitorRef.current = next?.visitor.address ?? null;
    readRef.current.ledger = 0;
    setKeys(next);
  };

  const refreshState = async (activeKeys: SandboxKeys): Promise<SandboxStateSnapshot | null> => {
    const read = ++readRef.current.started;
    const result = await loadState(
      runtime,
      activeKeys.visitor.address,
      activeKeys.second.address,
    );
    // A slow answer must not replace a newer one, or show another visitor's loan.
    const current =
      visitorRef.current === activeKeys.visitor.address && read > readRef.current.applied;
    if (!result.ok) {
      if (current) {
        setNetworkDown(true);
        setStateError(result.error);
        setUnsureSince(Date.now());
      }
      return null;
    }
    if (current && result.state.readLedger >= readRef.current.ledger) {
      readRef.current.applied = read;
      readRef.current.ledger = result.state.readLedger;
      setSnapshot(result.state);
      setSnapshotAt(Date.now());
      setNetworkDown(false);
      setStateError(null);
      if (
        unconfirmedRef.current !== null &&
        unconfirmedRef.current !== progressOf(result.state)
      ) {
        unconfirmedRef.current = null;
        setNotice(null);
      }
    }
    return result.state;
  };

  /** Public nodes can lag a ledger behind the one that took the transaction. */
  const refreshPast = async (activeKeys: SandboxKeys, ledger: number | null) => {
    let fresh = await refreshState(activeKeys);
    for (let retry = 0; fresh && ledger !== null && fresh.readLedger < ledger && retry < 5; retry += 1) {
      await defaultSleep(1000);
      fresh = await refreshState(activeKeys);
    }
    return fresh;
  };

  const showFailure = (
    outcome: FailedStep | CostOutcome,
    fresh: SandboxStateSnapshot | null,
  ) => {
    if ("reason" in outcome) {
      setCostIssue(outcome);
      return;
    }
    // Without a fresh read the "not answering" panel already says what happened.
    if (!fresh) return;
    unconfirmedRef.current = outcome.status === "pending" ? progressOf(fresh) : null;
    if (face === "borrower" && outcome.status === "failed") {
      setFailureDetail(outcome.detail ?? null);
      setNotice(failureNotice({ ...outcome, detail: undefined }));
      return;
    }
    setNotice(failureNotice(outcome));
  };

  const run = async (step: BusyStep, work: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    unconfirmedRef.current = null;
    setBusy(step);
    setNotice(null);
    setFailureDetail(null);
    setCostIssue(null);
    try {
      await work();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const active = visitorRef.current === keys?.visitor.address ? keys : null;
      const fresh = active ? await refreshState(active) : null;
      if (fresh || !active) {
        if (looksLikeNetworkError(detail)) setNotice(NOT_SENT);
        else if (face === "borrower") {
          setFailureDetail(detail);
          setNotice(NOT_CONFIRMED);
        } else setNotice(`${NOT_CONFIRMED} (${detail})`);
      }
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  /** The second account shows that anyone can close a loan that is due. */
  const ensureSecond = async (
    activeKeys: SandboxKeys,
  ): Promise<FailedStep | CostOutcome | null> => {
    if (secondReadyRef.current) return null;
    const outcome = await fundSecondAccountAction(runtime, {
      visitor: { address: activeKeys.visitor.address, secret: activeKeys.visitor.secret },
      secondAddress: activeKeys.second.address,
    });
    if (outcome.status === "funded") {
      addTx("Fund the second account", outcome.hash, outcome.ledger);
    }
    if (outcome.status === "funded" || outcome.status === "already") {
      secondReadyRef.current = true;
      return null;
    }
    return outcome;
  };

  useEffect(() => {
    let cancelled = false;
    const saved = readKeys(network);
    adoptKeys(saved);
    setResumable(saved !== null);
    if (saved) setUnsureSince(Date.now());
    void refreshBoard();
    void (async () => {
      if (saved) await refreshState(saved);
      if (!cancelled) setBooted(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [network, runtime]);

  useEffect(() => {
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, []);

  const elapsed = snapshotAt > 0 ? Math.max(0, Math.floor((nowMs - snapshotAt) / 1000)) : 0;
  const secondsLeft = snapshot?.seat
    ? snapshot.seat.maturity - (snapshot.readCloseTime + elapsed)
    : null;
  const liveDueIn = secondsLeft === null ? null : Math.max(0, secondsLeft);

  usePolling(
    async () => {
      if (keys && !busyRef.current) await refreshState(keys);
    },
    keys === null || !booted
      ? null
      : networkDown
        ? 5_000
        : pollDelayMs(
            snapshot,
            -(secondsLeft ?? 0),
            unconfirmedRef.current !== null || nowMs - unsureSince < 30_000,
          ),
  );
  usePolling(refreshBoard, 60_000);
  const ownLoan = snapshot?.seat ? `${progressOf(snapshot)}|${(secondsLeft ?? 0) <= 0}` : null;
  useEffect(() => {
    if (ownLoan !== null) void refreshBoard();
  }, [ownLoan]);

  const resultRef = useRef<HTMLElement>(null);
  const whoPaidRef = useRef<HTMLDivElement>(null);
  const closeAsked = useRef(false);
  const closedNow = snapshot?.coveredSettled ?? false;
  useEffect(() => {
    // The button just pressed now starts over, so go to the result instead.
    if (closedNow && closeAsked.current) resultRef.current?.focus({ preventScroll: true });
  }, [closedNow]);
  useEffect(() => {
    if (showWhoPaid) whoPaidRef.current?.focus({ preventScroll: true });
  }, [showWhoPaid]);

  const resetRun = () => {
    adoptKeys(null);
    setSnapshot(null);
    setSnapshotAt(0);
    setTxLog([]);
    setDirectCheck(null);
    setDirectOutcome(null);
    setBeforeClose(null);
    setAfterClose(null);
    setCloseLink(null);
    setShowWhoPaid(false);
    setShareStatus(null);
    setSavedLoan(null);
    setResumable(false);
    setNetworkDown(false);
    setStateError(null);
    setFaucetIssue(null);
    setCostIssue(null);
    setFailureDetail(null);
    secondReadyRef.current = false;
    closeAsked.current = false;
  };

  /** Forget this tab's run, but never delete keys that another tab has saved since. */
  const forgetOwnRun = () => {
    const saved = readKeys(network);
    if (!saved || saved.visitor.address === keys?.visitor.address) startAgain(network);
    resetRun();
  };

  const startRun = async (activeKeys: SandboxKeys) => {
    adoptKeys(activeKeys);
    setResumable(false);
    setBusy("fund");
    const funding = await ensureVisitorFundedAction(runtime, activeKeys.visitor.address);
    if (funding.status === "busy" || funding.status === "failed") {
      setFaucetIssue({ kind: funding.status, detail: funding.message });
      return;
    }
    setBusy("open");
    const visitor = {
      address: activeKeys.visitor.address,
      secret: activeKeys.visitor.secret,
    };
    const termSeconds = face === "borrower" ? BORROWER_TERM_SECONDS : DEFAULT_TERM_SECONDS;
    let outcome = await startSandboxLoans(runtime, { visitor, termSeconds });
    if (outcome.status === "conflict" && !(await refreshState(activeKeys))?.seat) {
      setNotice(START_CONFLICT);
      outcome = await startSandboxLoans(runtime, { visitor, termSeconds });
    }
    if (outcome.status === "started") {
      addTx("Start two loans", outcome.hash, outcome.ledger);
    } else if (outcome.status === "pending") {
      addTx("Start two loans (unconfirmed)", outcome.hash, null);
    }
    void refreshBoard();
    const fresh = await refreshPast(
      activeKeys,
      outcome.status === "started" ? outcome.ledger : null,
    );
    setNotice(null);
    if (outcome.status !== "started" && !fresh?.seat) showFailure(outcome, fresh);
  };

  const handleStart = (options: { keys?: SandboxKeys; replace?: boolean } = {}) =>
    run("start", async () => {
      setFaucetIssue(null);
      setImportError(null);
      if (options.replace) {
        startAgain(network);
        resetRun();
      } else if (snapshot?.seat) {
        forgetOwnRun();
      }
      const saved = readKeys(network);
      if (saved && !options.keys && saved.visitor.address !== visitorRef.current) {
        // Another tab saved these keys after this page opened.
        const found = await loadState(runtime, saved.visitor.address, saved.second.address);
        if (!found.ok) throw new Error(found.error);
        if (found.state.seat) {
          setSavedLoan(saved);
          return;
        }
      }
      await startRun(options.keys ?? ensureKeys(network));
    });

  const handleOpenSaved = () => {
    if (!savedLoan) return;
    const saved = savedLoan;
    void run("start", async () => {
      resetRun();
      adoptKeys(saved);
      await refreshState(saved);
    });
  };

  /** Open the saved loan, or finish starting it when the page was closed too early. */
  const handleResume = () =>
    run("start", async () => {
      const saved = readKeys(network);
      if (!saved) {
        setNotice("No saved test keys were found in this browser.");
        return;
      }
      adoptKeys(saved);
      const fresh = await refreshState(saved);
      if (fresh && !fresh.seat) await startRun(saved);
    });

  const handleIssuer = (action: "freeze" | "take_back") =>
    run(action, async () => {
      if (!keys) return;
      const outcome = await issuerAction(runtime, {
        visitor: { address: keys.visitor.address, secret: keys.visitor.secret },
        secondAddress: keys.second.address,
        action,
      });
      const label = action === "freeze" ? "Freeze the shares" : "Take them back";
      if (outcome.status === "ok") addTx(label, outcome.hash, outcome.ledger);
      if (outcome.status === "pending") addTx(`${label} (unconfirmed)`, outcome.hash, null);
      void refreshBoard();
      const fresh = await refreshPast(keys, outcome.status === "ok" ? outcome.ledger : null);
      if (outcome.status !== "ok") showFailure(outcome, fresh);
      else setNotice(null);
    });

  /** The borrower pays the lenders back. The buyer's cash is released unused. */
  const handleRepay = () =>
    run("repay", async () => {
      if (!keys || !snapshot?.seat) return;
      const outcome = await repayCoveredAction(runtime, {
        escrowId: snapshot.seat.escrow,
        borrower: { address: keys.visitor.address, secret: keys.visitor.secret },
      });
      if (outcome.status === "ok") addTx(REPAY_COVERED_LABEL, outcome.hash, outcome.ledger);
      if (outcome.status === "pending") {
        addTx(`${REPAY_COVERED_LABEL} (unconfirmed)`, outcome.hash, null);
      }
      void refreshBoard();
      let fresh = await refreshPast(keys, outcome.status === "ok" ? outcome.ledger : null);
      // Code 1: someone else closed the due loan first, which a node that lags shows late.
      const closedFirst = outcome.status === "failed" && outcome.contractCode === 1;
      for (let retry = 0; closedFirst && fresh && !fresh.coveredSettled && retry < 5; retry += 1) {
        await defaultSleep(1000);
        fresh = await refreshState(keys);
      }
      setNotice(null);
      if (outcome.status !== "ok" && !fresh?.coveredSettled) {
        showFailure(closedFirst ? { status: "pending" } : outcome, fresh);
      }
    });

  /** The chain's clock decides when a loan is due, and it moves once per ledger. */
  const waitUntilDue = async (loan: SeatView): Promise<FreezeEvidence | null> => {
    let evidence = await loadFreezeEvidenceFor(runtime, loan.escrow, loan.direct);
    for (let attempt = 0; evidence.closeTime < loan.maturity && attempt < 10; attempt += 1) {
      setNotice("Waiting for the chain clock to reach the due time.");
      await defaultSleep(1000);
      evidence = await loadFreezeEvidenceFor(runtime, loan.escrow, loan.direct);
    }
    if (evidence.closeTime < loan.maturity) {
      setNotice(dueText(loan.maturity - evidence.closeTime));
      return null;
    }
    setNotice(null);
    return evidence;
  };

  /** Spend the buyer's cash on the direct loan, on chain. Works once it is due. */
  const recordDirect = async (activeKeys: SandboxKeys) => {
    const outcome = await tryDirectAction(runtime, {
      visitor: { address: activeKeys.visitor.address, secret: activeKeys.visitor.secret },
      secondAddress: activeKeys.second.address,
    });
    setDirectOutcome(outcome);
    if (outcome.status === "ok") {
      addTx(
        outcome.result === false ? "Try the direct close (refused)" : "Close the direct loan",
        outcome.hash,
        outcome.ledger,
      );
    } else if (outcome.status === "pending") {
      addTx("Try the direct close (unconfirmed)", outcome.hash, null);
    }
    return outcome;
  };

  /**
   * The visitor is the borrower and may close at any time. Before the due time
   * the direct refusal is a check with the network, because a transaction that
   * is already refused cannot be sent. After it, the refusal goes on chain and
   * an account with no role in the loan closes the covered one. If that account
   * cannot pay, the visitor closes it, so a high price never leaves it open.
   */
  const handleCloseBoth = () =>
    run("close", async () => {
      if (!keys || !snapshot?.seat) return;
      closeAsked.current = true;
      const loan = snapshot.seat;
      const due = liveDueIn !== null && liveDueIn <= 0;
      if (due) setBusy("close_due");
      const evidenceBefore = due
        ? await waitUntilDue(loan)
        : await loadFreezeEvidenceFor(runtime, loan.escrow, loan.direct);
      if (!evidenceBefore) return;
      const second = due ? await ensureSecond(keys) : null;
      if (second && second.status !== "cost" && second.status !== "failed") {
        showFailure(second, await refreshState(keys));
        return;
      }
      setBeforeClose(evidenceBefore);
      setAfterClose(null);
      setDirectCheck(null);
      setDirectOutcome(null);
      setShowWhoPaid(false);

      const tryDirect = async (): Promise<FailedStep | CostOutcome | null> => {
        if (snapshot.takenBack || snapshot.directSettled) return null;
        if (due) return recordDirect(keys);
        try {
          const check = await checkDirectClose(runtime, {
            directId: loan.direct,
            borrower: keys.visitor.address,
          });
          if (check.refused) setDirectCheck(check);
          return null;
        } catch {
          return { status: "failed", message: CHECK_FAILED };
        }
      };
      const closeCovered = (feeKind: "visitor" | "second") => {
        const { address, secret } = keys[feeKind];
        return settleCoveredAction(runtime, {
          escrowId: loan.escrow,
          caller: { address, secret },
          feeKind,
        });
      };
      const directTry = tryDirect();
      let settled = due && !second ? await closeCovered("second") : null;
      if (settled === null || settled.status === "cost") {
        // The visitor's account can only have one transaction on its way.
        if (due) await directTry;
        settled = await closeCovered("visitor");
      }
      const direct = await directTry;
      if (settled.status === "ok") {
        addTx(CLOSE_COVERED_LABEL, settled.hash, settled.ledger);
      } else if (settled.status === "pending") {
        addTx("Close the covered loan (unconfirmed)", settled.hash, null);
      }
      void refreshBoard();
      const fresh = await refreshPast(keys, settled.status === "ok" ? settled.ledger : null);
      setNotice(null);
      closeAsked.current = fresh?.coveredSettled ?? false;
      if (settled.status !== "ok" && !fresh?.coveredSettled) showFailure(settled, fresh);
      else if (
        // The borrower page has no control for the direct loan, so it only says it is open.
        face === "issuer" &&
        direct &&
        direct.status !== "ok" &&
        !fresh?.directSettled
      ) {
        showFailure(direct, fresh);
      }
      try {
        setAfterClose(await loadFreezeEvidenceFor(runtime, loan.escrow, loan.direct));
      } catch {
        // Only the technical details use this read; the result above stands.
      }
    });

  const handleDirect = () =>
    run("direct", async () => {
      if (!keys || !snapshot?.seat) return;
      const loan = snapshot.seat;
      let outcome: ActionOutcome<boolean> | ActionOutcome<null> | null = null;
      if (liveDueIn !== null && liveDueIn <= 0) {
        if (!(await waitUntilDue(loan))) return;
        outcome = await recordDirect(keys);
      } else {
        const check = await checkDirectClose(runtime, {
          directId: loan.direct,
          borrower: keys.visitor.address,
        });
        setDirectCheck(check.refused ? check : null);
        if (!check.refused) {
          outcome = await settleDirectAction(runtime, {
            directId: loan.direct,
            borrower: { address: keys.visitor.address, secret: keys.visitor.secret },
          });
          if (outcome.status === "ok") {
            addTx("Close the direct loan", outcome.hash, outcome.ledger);
          }
        }
      }
      const fresh = await refreshPast(keys, outcome?.status === "ok" ? outcome.ledger : null);
      setNotice(null);
      if (outcome && outcome.status !== "ok" && !fresh?.directSettled) {
        showFailure(outcome, fresh);
      }
    });

  const collect = async (activeKeys: SandboxKeys, loan: SeatView, label: string, done: string) => {
    const outcome = await collectAction(runtime, {
      seatId: loan.seat,
      signer: { address: activeKeys.visitor.address, secret: activeKeys.visitor.secret },
      escrowId: loan.escrow,
    });
    if (outcome.status === "ok") addTx(label, outcome.hash, outcome.ledger);
    if (outcome.status === "pending") addTx(`${label} (unconfirmed)`, outcome.hash, null);
    void refreshBoard();
    const fresh = await refreshPast(activeKeys, outcome.status === "ok" ? outcome.ledger : null);
    if (outcome.status === "ok") {
      setNotice(done);
    } else if (outcome.status === "failed" && outcome.contractCode === 4) {
      setNotice("The buyer has already collected everything owed from this escrow.");
    } else {
      showFailure(outcome, fresh);
    }
  };

  const handleCollect = () =>
    run("collect", async () => {
      if (!keys || !snapshot?.seat) return;
      await collect(keys, snapshot.seat, "Pay the buyer its cash", "The buyer's cash was paid.");
    });

  const handleLiftFreeze = () =>
    run("lift", async () => {
      if (!keys || !snapshot?.seat) return;
      const before = await refreshState(keys);
      if (!before) return;
      if (before.frozen) {
        const unfreeze = await issuerAction(runtime, {
          visitor: { address: keys.visitor.address, secret: keys.visitor.secret },
          secondAddress: keys.second.address,
          action: "unfreeze",
        });
        if (unfreeze.status === "ok") {
          addTx("Lift the freeze", unfreeze.hash, unfreeze.ledger);
        } else if (unfreeze.status === "pending") {
          addTx("Lift the freeze (unconfirmed)", unfreeze.hash, null);
        }
        const fresh = await refreshPast(keys, unfreeze.status === "ok" ? unfreeze.ledger : null);
        if (unfreeze.status !== "ok") {
          showFailure(unfreeze, fresh);
          return;
        }
        if (fresh?.frozen) {
          setNotice("The chain read still shows the shares frozen.");
          return;
        }
      }
      await collect(
        keys,
        snapshot.seat,
        "Collect the shares for the buyer",
        "The freeze is lifted and the buyer collected its shares.",
      );
    });

  const handleLetAnother = async () => {
    if (!snapshot?.seat) return;
    const link = closeLinkFor(
      market,
      { origin: props.location.origin, pathname: props.location.pathname },
      snapshot.seat.escrow,
    );
    setCloseLink(link);
    try {
      if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
        await navigator.share({ title: "Close this sandbox loan", url: link });
        setShareStatus("Shared.");
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(link);
        setShareStatus("Link copied.");
        return;
      }
    } catch {
      setShareStatus("Copy this link.");
      return;
    }
    setShareStatus("Copy this link.");
  };

  const handleCopyLink = async () => {
    if (!closeLink) return;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(closeLink);
        setShareStatus("Link copied.");
        return;
      }
    } catch {
      // Fall through to the message below.
    }
    setShareStatus("Select the link and copy it.");
  };

  const handleStartAgain = () => {
    forgetOwnRun();
    setNotice(null);
    void refreshBoard();
  };

  /** Saving a pasted key overwrites the saved ones, so never while they own a loan. */
  const mayReplaceKeys = async (secret: string): Promise<boolean> => {
    const pasted = keyFromSecret(secret);
    const saved = readKeys(network);
    if (!pasted || !saved || saved.visitor.address === pasted.address) return true;
    const found = await loadState(runtime, saved.visitor.address, saved.second.address);
    if (!found.ok) setImportError(SAVED_LOAN_UNREAD);
    else if (found.state.seat) setSavedLoan(saved);
    return found.ok && !found.state.seat;
  };

  const handleUseWallet = async (secret: string, fromFaucet: boolean) => {
    const pasted: { keys: SandboxKeys | null } = { keys: null };
    await run("start", async () => {
      setImportError(null);
      if (!(await mayReplaceKeys(secret))) return;
      const result = saveImportedVisitor(network, secret);
      if (!result.ok) {
        setImportError(result.error);
        return;
      }
      pasted.keys = result.keys;
      setShowImport(false);
      if (fromFaucet) return;
      setResumable(false);
      adoptKeys(result.keys);
      await refreshState(result.keys);
    });
    if (pasted.keys && fromFaucet) await handleStart({ keys: pasted.keys });
  };

  const handleNetworkRetry = async () => {
    await refreshBoard();
    if (keys) await refreshState(keys);
    else setNetworkDown(false);
  };

  const kind = snapshot?.kind ?? "no-loan";
  const seat = snapshot?.seat ?? null;
  const coveredSettled = snapshot?.coveredSettled ?? false;
  const takenBack = snapshot?.takenBack ?? false;
  const frozen = snapshot?.frozen ?? false;
  const closedByOther =
    kind === "closed-after-freeze" && snapshot?.closedByVisitor === false;
  const repaid = snapshot?.repaid === true;
  /** Closed, but the cash that tells a repayment from a cash close is not read yet. */
  const closedUnread = coveredSettled && snapshot?.repaid === null;
  const beforeFreeze = kind === "closed-before-freeze";
  const orderUnknown = snapshot?.orderUnknown ?? false;
  const hasLoan = seat !== null;
  const cannotStart = busy !== null || faucetIssue !== null || savedLoan !== null;
  const dueNow = liveDueIn !== null && liveDueIn <= 0;
  /** Saved keys were found, but the chain has not said yet what they hold. */
  const unread = resumable && snapshot === null;
  const notStarted = (line: string) =>
    unread ? (
      <span className="loan-badge loan-badge-idle">Not read yet</span>
    ) : (
      <>
        <span className="loan-badge loan-badge-idle">Not started</span>
        <p className="loan-line">{line}</p>
      </>
    );

  const refusedHere =
    directOutcome?.status === "ok" && directOutcome.result === false;
  const refusedOnChain = snapshot?.directRefused === true || refusedHere;
  const refusalHash =
    (refusedHere ? directOutcome.hash : null) ?? snapshot?.refusalTxHash ?? null;
  const checkedRefused = directCheck?.refused === true;
  const directSettled = snapshot?.directSettled ?? false;
  const buyerShares = snapshot?.buyerShares ?? 0n;
  const nextDirectStep = snapshot
    ? directStep({ ...snapshot, refusedOnChain, checked: checkedRefused, due: dueNow })
    : null;
  const coveredCloseHash =
    snapshot?.closeTx?.hash ??
    txLog.find((entry) => entry.label === CLOSE_COVERED_LABEL)?.hash;
  const transactions = transactionList(
    snapshot?.events ?? [],
    txLog,
    snapshot?.repaid,
  );
  const openTitle = takenBack ? TAKEN_BACK_TITLE : frozen ? FROZEN_TITLE : OPEN_TITLE;
  const directResult = directSettled
    ? RESULT_CLOSED
    : refusedOnChain || checkedRefused
      ? RESULT_REFUSED
      : null;
  const said = busy
    ? BUSY_TEXT[busy]
    : repaid
      ? REPAID_TITLE
      : coveredSettled
        ? `${directResult && !takenBack ? `${COL_LEFT}: ${directResult}. ` : ""}${COL_RIGHT}: ${RESULT_CLOSED}.`
        : hasLoan
          ? openTitle
          : "";

  const frozenBadge = frozen ? (
    <span className="loan-badge loan-badge-frozen">Frozen</span>
  ) : null;

  function leftColumn() {
    let body;
    const refused = !directSettled && (refusedOnChain || checkedRefused);
    if (!snapshot || !seat) {
      body = notStarted(NOT_STARTED_LEFT);
    } else if (directSettled) {
      const tag = orderUnknown
        ? null
        : snapshot.directClosedAfterFreeze
          ? LEFT_AFTER_FREEZE_TAG
          : snapshot.directClosedBeforeFreeze
            ? LEFT_ALREADY_CLOSED_TAG
            : null;
      const line = snapshot.directClosedAfterFreeze
        ? LEFT_DIRECT_CLOSED_AFTER
        : snapshot.directClosedBeforeFreeze
          ? LEFT_ALREADY_CLOSED
          : LEFT_DIRECT_CLOSED;
      body = (
        <>
          <p className="loan-result loan-result-neutral">
            <ResultIcon kind="check" />
            {RESULT_CLOSED}
          </p>
          {tag ? <p className="loan-tag">{tag}</p> : null}
          <p className="loan-line">{line}</p>
        </>
      );
    } else if (refused) {
      body = (
        <>
          <p className="loan-result loan-result-refused">
            <ResultIcon kind="cross" />
            {RESULT_REFUSED}
          </p>
          <p className="loan-line">
            {frozen ? LEFT_REFUSED_LINE : LEFT_REFUSED_LIFTED_LINE}
          </p>
          {refusalHash ? (
            <>
              <TxLink
                market={market}
                label={REFUSAL_TX_LABEL}
                hash={refusalHash}
                ledger={null}
              />
              {market.network === "testnet" ? (
                <p className="sandbox-muted">{REFUSAL_TX_NOTE}</p>
              ) : null}
            </>
          ) : !refusedOnChain ? (
            <p className="sandbox-muted">{frozen ? CHECKED_ONLY : CHECKED_ONLY_LIFTED}</p>
          ) : null}
        </>
      );
    } else if (frozen) {
      body = (
        <>
          {frozenBadge}
          <p className="loan-line">{FROZEN_LEFT_LINE}</p>
        </>
      );
    } else {
      body = (
        <>
          <span className="loan-badge loan-badge-open">Open</span>
          <p className="loan-line">{coveredSettled ? LEFT_STILL_OPEN : DIRECT_OPEN_LINE}</p>
        </>
      );
    }
    return (
      <article
        className="loan-card loan-card-left"
        data-state={
          directSettled ? "closed" : refused ? "refused" : frozen ? "frozen" : "open"
        }
      >
        <h2 className="loan-title">{COL_LEFT}</h2>
        {body}
        {nextDirectStep === "wait" && liveDueIn !== null ? (
          <p className="sandbox-muted">{recordLaterText(liveDueIn)}</p>
        ) : nextDirectStep ? (
          <button
            type="button"
            className="sandbox-button"
            disabled={busy !== null}
            onClick={() => void handleDirect()}
          >
            {busy === "direct"
              ? BUSY_TEXT.direct
              : nextDirectStep === "record"
                ? RECORD_REFUSAL_BUTTON
                : TRY_DIRECT_BUTTON}
          </button>
        ) : null}
      </article>
    );
  }

  function rightColumn() {
    let body;
    if (!snapshot || !seat) {
      body = notStarted(NOT_STARTED_RIGHT);
    } else if (coveredSettled) {
      body = (
        <>
          <p className="loan-result loan-result-closed">
            <ResultIcon kind="check" />
            {RESULT_CLOSED}
          </p>
          {takenBack ? (
            <p className="loan-line">The issuer took back all 1,000 shares.</p>
          ) : null}
          <p className="loan-line">{RIGHT_CLOSED_LINE}</p>
          {coveredCloseHash ? (
            <TxLink
              market={market}
              label="Closing transaction"
              hash={coveredCloseHash}
              ledger={null}
            />
          ) : null}
        </>
      );
    } else if (frozen) {
      body = (
        <>
          {frozenBadge}
          <p className="loan-line">{FROZEN_RIGHT_LINE}</p>
        </>
      );
    } else {
      body = (
        <>
          <span className="loan-badge loan-badge-open">Open</span>
          <p className="loan-line">{COVERED_OPEN_LINE}</p>
        </>
      );
    }
    return (
      <article
        className="loan-card loan-card-right"
        data-state={
          coveredSettled ? "closed" : frozen ? "frozen" : "open"
        }
      >
        <h2 className="loan-title">{COL_RIGHT}</h2>
        {body}
      </article>
    );
  }

  function buyerPartyLine(): string {
    if (takenBack) return `The buyer ${BUYER_PARTY_TAKEBACK}`;
    if (!snapshot) return `The buyer ${BUYER_PARTY}.`;
    if (snapshot.buyerCash !== null && snapshot.escrowCash !== null) {
      const cash =
        snapshot.escrowCash > 0n
          ? `has ${formatDollars(snapshot.escrowCash)} waiting in the covered escrow`
          : `holds ${formatDollars(snapshot.buyerCash)} in the buyer contract`;
      const shares =
        buyerShares > 0n
          ? "and has collected the 1,000 shares"
          : frozen
            ? "and has a claim on 1,000 shares it cannot receive while they are frozen"
            : "and has a claim on 1,000 shares not yet collected";
      return `The buyer spent about 800, ${cash}, ${shares}.`;
    }
    const fallback = frozen
      ? BUYER_PARTY.replace(
          "not yet collected",
          "it cannot receive while they are frozen",
        )
      : BUYER_PARTY;
    return `The buyer ${fallback}.`;
  }

  const boardCloseLink =
    board.loading === false &&
    board.result.ok &&
    board.result.dueNotClosed > 0 &&
    board.result.closeableEscrow
      ? closeLinkFor(
          market,
          { origin: props.location.origin, pathname: props.location.pathname },
          board.result.closeableEscrow,
        )
      : null;

  const comparison = (
    <section
      key="comparison"
      className="sandbox-center"
      aria-label="Two equal loans"
      ref={resultRef}
      tabIndex={-1}
    >
      {takenBack ? <p className="sandbox-takeback">{TAKEBACK_NOTICE}</p> : null}
      <div className={`sandbox-columns${takenBack ? " sandbox-columns-takeback" : ""}`}>
        {!takenBack ? leftColumn() : null}
        {rightColumn()}
      </div>
      {!takenBack ? <p className="sandbox-direct-note">{DIRECT_NOTE}</p> : null}
      {orderUnknown ? (
        <p className="sandbox-alert sandbox-alert-info" role="status">
          {snapshot?.eventsRead ? ORDER_UNKNOWN : ORDER_NOT_READ}
        </p>
      ) : null}
    </section>
  );

  const action = (
    <section key="action" className="sandbox-card sandbox-action">
      <div className="sandbox-action-state">
        {closedUnread ? (
          <>
            <h2>{CLOSED_UNREAD_TITLE}</h2>
            <p>{CLOSED_UNREAD_LINE}</p>
          </>
        ) : coveredSettled && snapshot ? (
          <>
            <h2>{WHAT_IT_COST_LABEL}</h2>
            <p>{costText(snapshot)}</p>
          </>
        ) : seat && snapshot ? (
          <>
            <h2>{openTitle}</h2>
            <p>
              <span className="sandbox-due">{dueTextFor(liveDueIn, takenBack)}</span>
              {dueNow ? null : (
                <>. {frozen || takenBack ? CLOSE_NOW_LINE : WAIT_LINE_BOTH}</>
              )}
            </p>
          </>
        ) : (
          <>
            <h2>{unread ? UNREAD_TITLE : START_TITLE}</h2>
            <p>{unread ? UNREAD_LINE : START_LINE}</p>
          </>
        )}
        <p className="sandbox-muted">
          {keys === null
            ? storageBlocked
              ? STORAGE_BLOCKED
              : KEYS_ON_PRESS_NOTE
            : keys.visitor.kind === "imported"
              ? IMPORTED_KEY_NOTE
              : TEST_KEYS_LABEL}
        </p>
        {keys !== null && storageBlocked ? (
          <p className="sandbox-muted">{STORAGE_BLOCKED}</p>
        ) : null}
      </div>
      {/* A button that waits is not `disabled`, because that drops the keyboard's place. */}
      <div className="sandbox-action-controls">
        {coveredSettled ? (
          <>
            <div className="sandbox-main-row">
              <button
                type="button"
                className="sandbox-button sandbox-button-main"
                disabled={busy !== null}
                onClick={handleStartAgain}
              >
                {START_AGAIN}
              </button>
              {/* The note keeps the button's place: a second click must not land on another control. */}
              {closedUnread ? null : showWhoPaid ? (
                <span className="sandbox-shown">{WHO_PAID_SHOWN}</span>
              ) : (
                <button
                  type="button"
                  className="sandbox-button"
                  onClick={() => setShowWhoPaid(true)}
                >
                  {SEE_WHO_PAID_BUTTON}
                </button>
              )}
            </div>
            <a href={HOW_IT_WORKS_HREF}>{HOW_IT_WORKS_LINK}</a>
          </>
        ) : seat && snapshot ? (
          <>
            <div className="sandbox-main-row">
              {!frozen && !takenBack ? (
                <button
                  type="button"
                  className="sandbox-button sandbox-button-main"
                  aria-disabled={busy !== null}
                  onClick={() => void handleIssuer("freeze")}
                >
                  {busy === "freeze" || busy === "take_back"
                    ? <Doing step={busy} now={nowMs} />
                    : FREEZE_BUTTON}
                </button>
              ) : (
                <button
                  type="button"
                  className="sandbox-button sandbox-button-main"
                  aria-disabled={busy !== null}
                  onClick={() => void handleCloseBoth()}
                >
                  {busy === "close" || busy === "close_due"
                    ? <Doing step={busy} now={nowMs} />
                    : takenBack
                      ? CLOSE_ONE_BUTTON
                      : CLOSE_BOTH_BUTTON}
                </button>
              )}
            </div>
            <div className="sandbox-links">
              {!frozen && !takenBack ? (
                <button
                  type="button"
                  className="sandbox-link-button"
                  disabled={busy !== null}
                  onClick={() => void handleIssuer("take_back")}
                >
                  {TAKE_BACK_BUTTON}
                </button>
              ) : null}
              {!takenBack && liveDueIn !== null && liveDueIn > 0 ? (
                <button
                  type="button"
                  className="sandbox-link-button"
                  onClick={() => void handleLetAnother()}
                >
                  {LET_OTHER_BUTTON}
                </button>
              ) : null}
            </div>
          </>
        ) : (
          <>
            <div className="sandbox-main-row">
              <button
                type="button"
                className="sandbox-button sandbox-button-main"
                disabled={busy === null && (cannotStart || (keys !== null && !booted))}
                aria-disabled={busy !== null}
                onClick={() => void (resumable ? handleResume() : handleStart())}
              >
                {busy
                  ? BUSY_TEXT[busy]
                  : keys !== null && !booted
                    ? READING_LOAN
                    : resumable
                      ? RESUME_MY_LOAN
                      : START_TWO_LOANS}
              </button>
            </div>
            <div className="sandbox-links">
              {keys && booted && busy === null ? (
                <button
                  type="button"
                  className="sandbox-link-button"
                  onClick={handleStartAgain}
                >
                  {START_AGAIN}
                </button>
              ) : null}
              <button
                type="button"
                className="sandbox-link-button"
                onClick={() => setShowImport((value) => !value)}
              >
                {USE_OWN_WALLET}
              </button>
            </div>
          </>
        )}
      </div>
      {!seat ? <RecordedRunPanel market={market} summary={FINISHED_RUN_LINK} /> : null}
      {!seat && showImport ? (
        <ImportWalletForm
          id="sandbox-import-main"
          savesKey={!storageBlocked}
          error={importError}
          onUseWallet={(secret) => void handleUseWallet(secret, false)}
        />
      ) : null}
      {seat && !coveredSettled && closeLink ? (
        <div className="sandbox-share">
          <div className="sandbox-share-row">
            <input
              readOnly
              aria-label="Close link"
              value={closeLink}
              onFocus={(event) => event.currentTarget.select()}
            />
            <button
              type="button"
              className="sandbox-button sandbox-button-quiet"
              onClick={() => void handleCopyLink()}
            >
              {COPY_LINK_BUTTON}
            </button>
          </div>
          {shareStatus ? <p className="sandbox-muted">{shareStatus}</p> : null}
        </div>
      ) : null}
      {coveredSettled && snapshot && !closedUnread && showWhoPaid ? (
        <div className="sandbox-whopaid" ref={whoPaidRef} tabIndex={-1}>
          <h3>Who paid</h3>
          <dl className="sandbox-parties">
            <div>
              <dt>Lenders</dt>
              <dd>
                {takenBack
                  ? LENDERS_PARTY_ONE
                  : directSettled
                    ? LENDERS_PARTY_BOTH
                    : LENDERS_PARTY}
                .
              </dd>
            </div>
            <div>
              <dt>Buyer</dt>
              <dd>{buyerPartyLine()}</dd>
            </div>
            <div>
              <dt>Borrower</dt>
              <dd>{BORROWER_PARTY}.</dd>
            </div>
          </dl>
          <div className="sandbox-cash">
            <p>
              <strong>Covered escrow:</strong> holds{" "}
              {formatDollars(snapshot.escrowCash)} test dollars for the buyer.
            </p>
            <p>
              <strong>Buyer contract:</strong> holds{" "}
              {formatDollars(snapshot.buyerCash)} test dollars, which is the 0.16 fee plus anything returned.
            </p>
            {!takenBack ? (
              <p>
                <strong>Buyer shares:</strong>{" "}
                {formatDollars(snapshot.buyerShares)} of 1,000.00 collected so far.
              </p>
            ) : null}
          </div>
          <div className="sandbox-links">
            {(snapshot.escrowCash ?? 0n) > 0n ? (
              <button
                type="button"
                className="sandbox-link-button"
                disabled={busy !== null}
                onClick={() => void handleCollect()}
              >
                {busy === "collect" ? <Doing step="collect" now={nowMs} /> : PAY_BUYER_BUTTON}
              </button>
            ) : null}
            {!takenBack &&
            (frozen ||
              (buyerShares === 0n &&
                (snapshot.escrowShares?.balance ?? 0n) > 0n)) ? (
              <button
                type="button"
                className="sandbox-link-button"
                disabled={busy !== null}
                onClick={() => void handleLiftFreeze()}
              >
                {busy === "lift"
                  ? <Doing step="lift" now={nowMs} />
                  : frozen
                    ? LIFT_FREEZE_BUTTON
                    : "Collect the buyer's shares"}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );

  const alerts = (
    <>
      {networkDown && face === "borrower" ? (
        <section className="sandbox-alert sandbox-alert-error borrow-strip" role="alert">
          <p>{navigator.onLine ? NOT_ANSWERING_LINE : OFFLINE_LINE}</p>
          <button type="button" className="sandbox-button" onClick={handleNetworkRetry}>
            {RETRY}
          </button>
        </section>
      ) : networkDown ? (
        <section className="sandbox-alert sandbox-alert-error" role="alert">
          <h2>{downTitle()}</h2>
          {stateError ? <p className="sandbox-muted">{stateError}</p> : null}
          <p>Nothing below is reported as done until the chain answers again.</p>
          <div className="sandbox-actions">
            <button type="button" className="sandbox-button" onClick={handleNetworkRetry}>
              {RETRY}
            </button>
          </div>
          <RecordedRunPanel market={market} />
        </section>
      ) : null}

      {faucetIssue ? (
        <FaucetPanel
          market={market}
          kind={faucetIssue.kind}
          detail={faucetIssue.detail}
          importError={importError}
          savesKey={!storageBlocked}
          onRetry={() => void handleStart()}
          onUseWallet={
            face === "issuer" ? (secret) => void handleUseWallet(secret, true) : undefined
          }
        />
      ) : null}

      {costIssue ? (
        <CostPanel
          market={market}
          issue={costIssue}
          onRetry={hasLoan ? undefined : () => void handleStart()}
          onNewAccount={() => void handleStart({ replace: true })}
        />
      ) : null}

      {savedLoan ? (
        <section className="sandbox-alert sandbox-alert-info" role="alert">
          <h2>{SAVED_LOAN_TITLE}</h2>
          <p>{SAVED_LOAN_LINE}</p>
          <div className="sandbox-actions">
            <button type="button" className="sandbox-button" onClick={handleOpenSaved}>
              {OPEN_SAVED_LOAN}
            </button>
            <button
              type="button"
              className="sandbox-button sandbox-button-quiet"
              onClick={() => void handleStart({ replace: true })}
            >
              {START_NEW_LOAN}
            </button>
          </div>
        </section>
      ) : null}

      {notice ? (
        <p className="sandbox-alert sandbox-alert-info" role="status">
          {notice}
        </p>
      ) : null}
    </>
  );

  if (face === "borrower") {
    return (
      <BorrowerFace
        network={market.network}
        locked={Boolean(market.locked)}
        snapshot={snapshot}
        dueInSeconds={liveDueIn}
        busy={busy}
        booted={booted}
        resumable={resumable}
        startBlocked={faucetIssue !== null || savedLoan !== null}
        storageBlocked={storageBlocked}
        accounts={keys && { visitor: keys.visitor.address, second: keys.second.address }}
        importedKey={keys?.visitor.kind === "imported"}
        transactions={transactions}
        renderTransaction={(entry) => (
          <TxLink
            market={market}
            label={entry.label}
            hash={entry.hash}
            ledger={entry.ledger}
          />
        )}
        failureDetail={failureDetail ?? (networkDown ? stateError : null)}
        alerts={alerts}
        onBorrow={() => void (resumable ? handleResume() : handleStart())}
        onBorrowAgain={() => void handleStart()}
        onRepay={() => void handleRepay()}
        onFreeze={() => void handleIssuer("freeze")}
        onTakeBack={() => void handleIssuer("take_back")}
        onCloseWithCash={() => void handleCloseBoth()}
        onStartOver={handleStartAgain}
      />
    );
  }

  return (
    <SandboxPage network={market.network} compact={hasLoan}>
      <Said text={said} />
      {alerts}
      {closedByOther ? (
        <section className="sandbox-alert sandbox-alert-info" role="status">
          <p>{CLOSED_BY_OTHER}</p>
          {snapshot?.closeTx ? (
            <TxLink
              market={market}
              label="Their close transaction"
              hash={snapshot.closeTx.hash}
              ledger={null}
            />
          ) : null}
        </section>
      ) : null}

      {(repaid || (beforeFreeze && !closedUnread)) && snapshot ? (
        <section className="sandbox-card sandbox-result">
          <h2>{repaid ? REPAID_TITLE : "Closed before the freeze"}</h2>
          <p>{repaid ? REPAID_LINE : CLOSED_BEFORE_FREEZE}</p>
          <div className="sandbox-actions">
            <button
              type="button"
              className="sandbox-button sandbox-button-main"
              disabled={busy !== null}
              onClick={() => void handleStart()}
            >
              {busy ? BUSY_TEXT[busy] : START_NEW_RUN}
            </button>
          </div>
          <details className="sandbox-details">
            <summary>Technical details</summary>
            <ul className="sandbox-read-list">
              <li>Chain read at ledger {snapshot.readLedger}. Latest close time {snapshot.readCloseTime} (unix seconds).</li>
              {snapshot.closeTx ? (
                <li>
                  <TxLink
                    market={market}
                    label="Close transaction"
                    hash={snapshot.closeTx.hash}
                    ledger={null}
                  />
                </li>
              ) : null}
            </ul>
          </details>
        </section>
      ) : (
        <>
          <p className="sandbox-intro">
            {coveredSettled || takenBack ? TWO_LOANS_TERMS : TWO_LOANS_INTRO}
          </p>
          {/* The visitor acts first; once the loan has closed, the result leads. */}
          {coveredSettled ? [comparison, action] : [action, comparison]}
        </>
      )}

      {!booted ? (
        <p className="sandbox-muted" role="status">Reading the chain...</p>
      ) : null}

      <section className="sandbox-card sandbox-board">
        <h2>Recent loans</h2>
        {board.loading ? (
          <p className="sandbox-muted">Reading recent loans from the cover...</p>
        ) : board.result.ok ? (
          <>
            {boardText(board.result) ? (
              <p className="sandbox-board-line">
                {boardText(board.result)}
                {boardCloseLink ? (
                  <>
                    {" "}
                    <a className="sandbox-close-one" href={boardCloseLink}>
                      {CLOSE_ONE_LINK}
                    </a>
                  </>
                ) : null}
              </p>
            ) : null}
            {board.result.total === 0 ? (
              <p className="sandbox-muted">{BOARD_EMPTY}</p>
            ) : null}
          </>
        ) : (
          <p>{BOARD_UNAVAILABLE}</p>
        )}
        <p className="sandbox-muted">{BOARD_NOTE}</p>
      </section>

      <details className="sandbox-details sandbox-live">
        <summary>Technical details</summary>
        <ul className="sandbox-read-list">
          <li>{controlNote(Boolean(market.locked))}</li>
          <li>{BUYER_SIDES_NOTE}</li>
          {seat && snapshot ? <li>{STARTED_TEXT}</li> : null}
          {snapshot ? (
            <>
              <li>
                Network: {networkName(market.network)}. Market file updated {market.updatedAt}.
              </li>
              <li>
                Ledger {snapshot.readLedger}, close time {snapshot.readCloseTime} (unix seconds).
              </li>
              <li>
                Covered loan: {snapshot.covered?.status ?? "not read"}. Direct loan:{" "}
                {snapshot.direct?.status ?? "not read"}.
              </li>
              <li>
                Covered escrow shares authorized: {yesNo(snapshot.escrowShares?.authorized)}; balance{" "}
                {formatDollars(snapshot.escrowShares?.balance)}.
              </li>
              <li>
                Direct escrow shares authorized: {yesNo(snapshot.directShares?.authorized)}.
              </li>
              <li>
                Buyer contract cash: {formatDollars(snapshot.buyerCash)}; covered escrow cash:{" "}
                {formatDollars(snapshot.escrowCash)}; buyer shares:{" "}
                {formatDollars(snapshot.buyerShares)}.
              </li>
              <li>Due time: {snapshot.seat?.maturity ?? "not read"} (unix seconds).</li>
              {keys ? (
                <>
                  <li>
                    {VISITOR_ACCOUNT_LABEL}: <code>{keys.visitor.address}</code> (
                    {keys.visitor.kind === "imported" ? "imported wallet" : "browser key"})
                  </li>
                  <li>
                    {SECOND_ACCOUNT_LABEL}: <code>{keys.second.address}</code> (browser key)
                  </li>
                </>
              ) : null}
              {directCheck ? (
                <li>
                  Direct loan checked at ledger {directCheck.ledger}: the network{" "}
                  {directCheck.refused ? "refuses" : "allows"} the close. Nothing was sent.
                </li>
              ) : null}
              {beforeClose ? (
                <li>
                  Before close, ledger {beforeClose.ledger}: covered escrow shares authorized{" "}
                  {yesNo(beforeClose.escrowAuthorized)}, balance{" "}
                  {formatDollars(beforeClose.escrowBalance)}, direct escrow authorized{" "}
                  {yesNo(beforeClose.directAuthorized)}.
                </li>
              ) : null}
              {afterClose ? (
                <li>
                  After close, ledger {afterClose.ledger}: covered escrow shares authorized{" "}
                  {yesNo(afterClose.escrowAuthorized)}, balance{" "}
                  {formatDollars(afterClose.escrowBalance)}, direct escrow authorized{" "}
                  {yesNo(afterClose.directAuthorized)}.
                </li>
              ) : null}
              {!board.loading && board.result.ok ? (
                <li>Loan board read at ledger {board.result.ledger}.</li>
              ) : null}
            </>
          ) : null}
        </ul>
      </details>

      {transactions.length > 0 ? (
        <details className="sandbox-details sandbox-transactions">
          <summary>Transactions ({transactions.length})</summary>
          <ul className="sandbox-tx-list">
            {transactions.map((entry) => (
              <li key={entry.hash}>
                <TxLink
                  market={market}
                  label={entry.label}
                  hash={entry.hash}
                  ledger={entry.ledger}
                />
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {seat ? <RecordedRunPanel market={market} /> : null}
    </SandboxPage>
  );
}

function CloserPage(props: {
  market: MarketConfig;
  escrow: string | null;
}) {
  const { market, escrow } = props;
  const [read, setRead] = useState<EscrowReadResult | null>(null);
  const [snapshotAt, setSnapshotAt] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const runtime: SandboxRuntime = useMemo(
    () => ({ market, onBusy: (message: string) => setNotice(message) }),
    [market],
  );
  const [networkDown, setNetworkDown] = useState(false);
  const [faucetIssue, setFaucetIssue] = useState<{
    kind: "busy" | "failed";
    detail?: string;
  } | null>(null);
  const [costIssue, setCostIssue] = useState<CostOutcome | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [closerKeys, setCloserKeys] = useState<SandboxKey | null>(null);
  const [closeTx, setCloseTx] = useState<{ hash: string; source: string | null } | "gone" | null>(null);
  const [closedHere, setClosedHere] = useState(false);

  const refresh = async (escrowId: string) => {
    const result = await loadEscrowFor(runtime, escrowId);
    setRead(result);
    if (result.ok) {
      setSnapshotAt(Date.now());
      setNetworkDown(false);
      if (result.value.loan.status === "Settled") {
        const tx = await findCloseTxFor(runtime, escrowId);
        if (tx) setCloseTx(tx);
      }
    } else {
      setNetworkDown(result.network === true);
    }
    return result;
  };

  useEffect(() => {
    if (!escrow) return;
    let cancelled = false;
    void (async () => {
      const result = await loadEscrowFor(runtime, escrow);
      if (cancelled) return;
      setRead(result);
      if (result.ok) {
        setSnapshotAt(Date.now());
        if (result.value.loan.status === "Settled") {
          const tx = await findCloseTxFor(runtime, escrow);
          if (!cancelled) setCloseTx(tx);
        }
      } else {
        setNetworkDown(result.network === true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [escrow, runtime]);

  usePolling(
    async () => {
      if (escrow && !busy) await refresh(escrow);
    },
    escrow === null || (read?.ok && read.value.loan.status === "Settled") ? null : 5_000,
  );

  useEffect(() => {
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, []);

  if (!escrow) {
    return (
      <SandboxPage network={market.network} heading={CLOSER_HEADING}>
        <section className="sandbox-card">
          <h2>Close this loan</h2>
          <p>{CLOSER_INVALID}</p>
        </section>
        <RecordedRunPanel market={market} />
      </SandboxPage>
    );
  }

  const value = read?.ok ? read.value : null;
  const elapsed = snapshotAt > 0 ? Math.max(0, Math.floor((nowMs - snapshotAt) / 1000)) : 0;
  const dueIn =
    value !== null
      ? Math.max(0, value.loan.maturity - (value.ledger.closeTime + elapsed))
      : null;
  const settled = value?.loan.status === "Settled";

  const handleClose = async (ownKey: SandboxKey | null = closerKeys) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setFaucetIssue(null);
    setCostIssue(null);
    let check = await loadEscrowFor(runtime, escrow);
    if (!check.ok) {
      setNetworkDown(check.network === true);
      setBusy(false);
      return;
    }
    setRead(check);
    setSnapshotAt(Date.now());
    if (check.value.loan.status === "Settled") {
      setBusy(false);
      return;
    }
    for (
      let attempt = 0;
      check.value.ledger.closeTime < check.value.loan.maturity && attempt < 10;
      attempt += 1
    ) {
      setNotice("Waiting for the chain clock to reach the due time.");
      await new Promise((resolve) => setTimeout(resolve, 1000));
      check = await loadEscrowFor(runtime, escrow);
      if (!check.ok) {
        setNetworkDown(check.network === true);
        setBusy(false);
        return;
      }
      setRead(check);
      setSnapshotAt(Date.now());
    }
    if (check.value.ledger.closeTime < check.value.loan.maturity) {
      setNotice(dueTextFor(Math.max(0, check.value.loan.maturity - check.value.ledger.closeTime), true));
      setBusy(false);
      return;
    }
    const key = ownKey ?? generateBrowserKey();
    setCloserKeys(key);
    const funding = await ensureVisitorFundedAction(runtime, key.address);
    if (funding.status === "busy" || funding.status === "failed") {
      setFaucetIssue({ kind: funding.status, detail: funding.message });
      setBusy(false);
      return;
    }
    const outcome = await settleCoveredAction(runtime, {
      escrowId: escrow,
      caller: { address: key.address, secret: key.secret },
    });
    if (outcome.status === "ok") setClosedHere(true);
    const after = await refresh(escrow);
    if (outcome.status !== "ok" && after.ok && after.value.loan.status === "Settled") {
      setNotice(CLOSER_LOST);
      setBusy(false);
      return;
    }
    if (outcome.status === "ok") {
      setCloseTx({ hash: outcome.hash, source: null });
    } else if (outcome.status === "cost") {
      setCostIssue(outcome);
    } else if (outcome.status === "network") {
      setNotice(null);
      setNetworkDown(true);
    } else if (outcome.status === "failed" && outcome.contractCode === 3) {
      const latest = await loadEscrowFor(runtime, escrow);
      if (latest.ok) {
        const remaining = Math.max(
          0,
          latest.value.loan.maturity - latest.value.ledger.closeTime,
        );
        setNotice(dueTextFor(remaining, true));
      } else {
        setNotice(CLOSER_DUE_NOW);
      }
    } else if (outcome.status !== "failed" || outcome.contractCode !== 1) {
      setNotice(failureNotice(outcome));
    }
    setBusy(false);
  };

  const handleUseWallet = async (secret: string) => {
    const key = keyFromSecret(secret);
    if (!key) {
      setImportError("That is not a valid Stellar secret key.");
      return;
    }
    setImportError(null);
    setCloserKeys(key);
    setFaucetIssue(null);
  };

  const closedTitle = closedHere ? CLOSER_WON : CLOSER_ALREADY;

  return (
    <SandboxPage network={market.network} heading={CLOSER_HEADING}>
      <Said text={busy ? BUSY_TEXT.close_due : settled ? closedTitle : ""} />
      {networkDown ? (
        <section className="sandbox-alert sandbox-alert-error" role="alert">
          <h2>{downTitle()}</h2>
          <div className="sandbox-actions">
            <button
              type="button"
              className="sandbox-button"
              onClick={() => void refresh(escrow)}
            >
              {RETRY}
            </button>
          </div>
          <RecordedRunPanel market={market} />
        </section>
      ) : null}

      {faucetIssue ? (
        <FaucetPanel
          market={market}
          kind={faucetIssue.kind}
          detail={faucetIssue.detail}
          importError={importError}
          savesKey={false}
          onRetry={() => void handleClose()}
          onUseWallet={(secret) => void handleUseWallet(secret)}
        />
      ) : null}

      {costIssue ? (
        <CostPanel
          market={market}
          issue={costIssue}
          onRetry={() => void handleClose()}
          onNewAccount={() => void handleClose(null)}
        />
      ) : null}

      {notice ? (
        <p className="sandbox-alert sandbox-alert-info" role="status">{notice}</p>
      ) : null}

      <section className="sandbox-card sandbox-loan">
        <h2>{settled ? closedTitle : CLOSE_THIS_LOAN_BUTTON}</h2>
        {settled ? null : <p className="sandbox-muted">{CLOSER_INTRO}</p>}
        {read === null ? (
          <p className="sandbox-muted">Reading the loan from the chain...</p>
        ) : !read.ok ? (
          <p className="sandbox-error">{read.error}</p>
        ) : (
          <>
            {settled ? (
              <>
                <p className="loan-result loan-result-closed">
                  <ResultIcon kind="check" />
                  {RESULT_CLOSED}
                </p>
                <p className="loan-line">{RIGHT_CLOSED_LINE}</p>
                {closeTx === "gone" ? (
                  <p className="sandbox-muted">{CLOSE_TX_GONE}</p>
                ) : closeTx ? (
                  <TxLink
                    market={market}
                    label="Close transaction"
                    hash={closeTx.hash}
                    ledger={null}
                  />
                ) : null}
              </>
            ) : (
              <>
                <p className="sandbox-started-text">
                  {CLOSER_OPEN}{" "}
                  {dueIn !== null && dueIn > 0 ? WAIT_LINE_ONE : CLOSER_DUE_NOW}
                </p>
                <div className="sandbox-main-row">
                  <button
                    type="button"
                    className="sandbox-button sandbox-button-main"
                    disabled={!busy && (dueIn === null || dueIn > 0)}
                    aria-disabled={busy}
                    onClick={() => void handleClose()}
                  >
                    {busy
                      ? <Doing step="close_due" now={nowMs} />
                      : dueIn !== null && dueIn > 0
                        ? closerWaitText(dueIn)
                        : CLOSE_THIS_LOAN_BUTTON}
                  </button>
                </div>
                {closerKeys ? (
                  <p className="sandbox-muted">
                    Closer account {shortAddress(closerKeys.address)}. {CLOSER_FRIENDBOT_NOTE}
                  </p>
                ) : null}
              </>
            )}
          </>
        )}
        <details className="sandbox-details">
          <summary>Technical details</summary>
          <ul className="sandbox-read-list">
            <li>{controlNote(Boolean(market.locked))}</li>
            {read !== null && read.ok ? (
              <>
                <li>
                  Ledger {value?.ledger.sequence}, close time {value?.ledger.closeTime} (unix seconds).
                </li>
                <li>Due time: {value?.loan.maturity ?? "not read"} (unix seconds).</li>
                <li>Reserve: {formatDollars(value?.loan.reserve ?? null)}.</li>
                <li>
                  Borrower {shortAddress(value?.loan.borrower ?? "")}. Buyer{" "}
                  {shortAddress(value?.loan.buyer ?? "")}.
                </li>
                <li>
                  Covered loan status: {value?.loan.status ?? "not read"}; escrow shares
                  authorized: {yesNo(value?.share.authorized)}; balance{" "}
                  {formatDollars(value?.share.balance)}.
                </li>
              </>
            ) : null}
          </ul>
        </details>
      </section>

      <RecordedRunPanel market={market} />
    </SandboxPage>
  );
}
