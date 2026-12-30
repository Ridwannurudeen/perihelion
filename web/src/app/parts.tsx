/** The pieces every tab is built from. */

import { useId, useState, type ReactNode } from "react";
import type { Address, HistoryEntry, Loan } from "./chain-types";
import * as text from "./copy";
import { Icon } from "./icons";
import { useMarket, type Busy, type Tab } from "./market";
import {
  closedEarlyByViewer,
  closedOtherText,
  clockTime,
  dollars,
  loanCard,
  mapOf,
  money,
  otherSide,
  roleIn,
  tidied,
  type Button as LoanButton,
  type LoanAction,
  type LoanCard,
  type Flow,
  type Press,
  type Problem,
  type Tone,
  type Viewer,
} from "./view";

export const txUrl = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const accountUrl = (address: Address) =>
  `https://stellar.expert/explorer/testnet/${address.startsWith("C") ? "contract" : "account"}/${address}`;

export const assetUrl = ({ code, issuer }: { code: string; issuer: Address }) =>
  `https://stellar.expert/explorer/testnet/asset/${code}-${issuer}`;

export function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="app-out" href={href} target="_blank" rel="noreferrer">
      {children}
      <Icon name="out" size={15} />
      <span className="app-said"> ({text.NEW_WINDOW})</span>
    </a>
  );
}

export function TabLink({ to, children }: { to: Tab; children: ReactNode }) {
  const { hrefOf, goTo } = useMarket();
  return (
    <a
      href={hrefOf(to)}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        goTo(to);
      }}
    >
      {children}
    </a>
  );
}

/** Copies a text that is also on the page, and says so when the browser will not. */
export function CopyButton({ what, kind, children }: { what: string; kind: "main" | "small"; children: ReactNode }) {
  const [said, setSaid] = useState<string | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(what);
      setSaid(text.ask.copied);
    } catch {
      setSaid(text.COPY_FAILED);
    }
  };
  return (
    <button type="button" className={`app-press app-press-${kind}`} onClick={() => void copy()}>
      {said ?? children}
    </button>
  );
}

/** Said after a reload in the middle of a step, until the network has answered. */
export function StillOnItsWay() {
  const { snapshot, busy } = useMarket();
  return snapshot.pending && !busy ? (
    <p className="app-note" role="status">
      <span className="app-spin" aria-hidden="true" /> {text.PENDING}
    </p>
  ) : null;
}

/* ----------------------------------------------------------------- press */

export function waitingText(busy: Busy, wallet: boolean): string {
  if (busy.step) return text.START_STEPS[busy.step];
  if (busy.key === "connect" && !busy.progress) return text.LOOKING_FOR_WALLET;
  const { progress, seconds } = busy;
  if (wallet && (progress ? progress.phase === "signing" : seconds >= 2))
    return progress && progress.attempt > 1 ? text.sending.walletAgain : text.sending.wallet;
  if (progress && progress.attempt > 1) return text.sending.again;
  if (seconds >= 30) return text.sending.slow;
  return (progress ? progress.phase === "sent" : seconds >= 3) ? text.sending.usual : text.sending.first;
}

export function Press({
  id,
  kind = "plain",
  onPress,
  children,
}: {
  /** Names the step, so that only the pressed button shows it is working. */
  id: string;
  kind?: "main" | "plain" | "cold" | "link" | "small";
  onPress: () => void;
  children: ReactNode;
}) {
  const { busy, chain } = useMarket();
  const mine = busy?.key === id;
  return (
    <>
      <button
        type="button"
        className={`app-press app-press-${kind}`}
        aria-disabled={busy !== null}
        data-busy={mine || undefined}
        onClick={() => {
          if (!busy) onPress();
        }}
      >
        {mine ? <span className="app-spin" aria-hidden="true" /> : null}
        {children}
      </button>
      {mine ? (
        <p className="app-wait">
          {waitingText(busy, chain.kind === "freighter")}
          {busy.seconds >= 5 ? <span className="app-wait-time">{busy.seconds} s</span> : null}
        </p>
      ) : null}
    </>
  );
}

/** The one main button of a form: start, get money, or do the thing itself. */
export function FormPress({
  id,
  press,
  problemField,
  label,
  onPress,
}: {
  id: string;
  press: Press;
  /** The box to go to when an amount has to change first. */
  problemField: string;
  label: string;
  onPress: () => void;
}) {
  const { start, run, chain } = useMarket();
  if (press === "start")
    return (
      <Press id="start" kind="main" onPress={start}>
        {text.START}
      </Press>
    );
  if (press === "faucet")
    return (
      <Press id="faucet" kind="main" onPress={() => void run("faucet", () => chain.faucet(), text.GOT_MONEY)}>
        {text.GET_TEST_MONEY}
      </Press>
    );
  return (
    <Press
      id={id}
      kind="main"
      onPress={press === "blocked" ? () => document.getElementById(problemField)?.focus() : onPress}
    >
      {label}
    </Press>
  );
}

/* ----------------------------------------------------------------- fields */

export function AmountField({
  id,
  label,
  unit,
  value,
  onChange,
  hint,
  max,
  problem,
}: {
  id: string;
  label: string;
  unit: string;
  value: string;
  onChange: (value: string) => void;
  hint: string;
  /** What Max writes into the box; no button without it. */
  max?: string;
  problem: Problem | null;
}) {
  return (
    <div className="app-field" data-bad={problem ? true : undefined}>
      <label htmlFor={id}>{label}</label>
      <div className="app-box">
        <input
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          size={6}
          aria-invalid={problem !== null}
          aria-describedby={`${id}-hint`}
          onChange={(event) => onChange(event.target.value)}
          onBlur={() => {
            const tidy = tidied(value);
            if (tidy !== value) onChange(tidy);
          }}
        />
        <span className="app-unit">{unit}</span>
        {max !== undefined ? (
          <button type="button" className="app-max" onClick={() => onChange(max)} aria-label={`${text.MAX}, ${label.toLowerCase()}`}>
            {text.MAX}
          </button>
        ) : null}
      </div>
      <div className="app-hint" id={`${id}-hint`}>
        {problem ? (
          <span className="app-problem">{problem.message}</span>
        ) : (
          <span>{hint}</span>
        )}
      </div>
      {problem?.fix ? (
        <button type="button" className="app-fix" onClick={() => onChange(problem.fix!.value)}>
          {problem.fix.label}
        </button>
      ) : null}
    </div>
  );
}

export function Choice<T extends string | number>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset className="app-choice">
      <legend>{label}</legend>
      <div>
        {options.map((option) => (
          <label key={option.value}>
            <input
              type="radio"
              name={name}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function Rows({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="app-rows">
      {rows.map(({ label, value }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Badge({ label, tone }: { label: string; tone: Tone }) {
  return (
    <span className="app-badge" data-tone={tone}>
      {label}
    </span>
  );
}

/* ----------------------------------------------------------------- a loan */

const ARROW = { down: "M12 0v42M5 35l7 7 7-7", up: "M12 44V2M5 9l7-7 7 7" };
/** The way is cut: the line stops at a cross and only a trace goes on. */
const CUT = "M12 0v13M6 16l12 12M18 16L6 28";

function Move({ flow, side }: { flow: Flow | null; side: "shares" | "cash" | "both" }) {
  return (
    <div className="app-flow" data-side={side} data-way={flow?.way} data-look={flow?.look ?? "none"}>
      {flow ? (
        <>
          <svg width="24" height="44" viewBox="0 0 24 44" aria-hidden="true">
            <path d={flow.look === "shut" ? CUT : ARROW[flow.way]} />
          </svg>
          <span>{flow.say}</span>
        </>
      ) : null}
    </div>
  );
}

const ARMS = [0, 60, 120, 180, 240, 300];

/** A snow crystal, drawn as plain lines from its middle. */
function Crystal() {
  return (
    <svg className="app-crystal" viewBox="-100 -100 200 200" aria-hidden="true">
      {ARMS.map((turn) => (
        <path
          key={turn}
          transform={`rotate(${turn})`}
          d="M0 0V-94M0-24l12-10M0-24l-12-10M0-46l22-18M0-46l-22-18M0-68l14-12M0-68l-14-12"
        />
      ))}
    </svg>
  );
}

/** Who holds what on one loan, and which way the money can move. */
export function LoanMap({ loan, viewer }: { loan: Loan; viewer: Viewer }) {
  const map = mapOf(loan, viewer);
  return (
    <figure className="app-map" data-cold={map.cold || undefined} aria-label={text.map.title}>
      {map.cold ? <Crystal /> : null}
      {[map.borrower, map.buyer].map(({ who, line }) => (
        <div className="app-map-who" key={who}>
          <strong>{who}</strong>
          <span>{line}</span>
        </div>
      ))}
      <Move flow={map.sharesMove} side="shares" />
      <Move flow={map.cashMove} side="cash" />
      <div className="app-vault">
        <p>{text.map.contract}</p>
        <div data-hold="shares" data-look={map.shares.look}>
          <strong>
            {map.shares.look === "frozen" ? <Icon name="lock" size={20} /> : null}
            {map.shares.amount}
          </strong>
          <span>{map.shares.line}</span>
        </div>
        <div data-hold="cash" data-look={map.cash.look}>
          <strong>{map.cash.amount}</strong>
          <span>{map.cash.line}</span>
        </div>
      </div>
      {map.borrowerPay ? (
        <Move flow={map.borrowerPay} side="both" />
      ) : map.sharesPay || map.cashPay ? (
        <>
          <Move flow={map.sharesPay} side="shares" />
          <Move flow={map.cashPay} side="cash" />
        </>
      ) : (
        <span className="app-map-gap" />
      )}
      <div className="app-map-lenders" data-paid={map.lenders.paid || undefined}>
        {map.lenders.paid ? <Icon name="check" size={20} /> : null}
        <p>
          <strong>{text.map.lenders}</strong> {map.lenders.line}
        </p>
      </div>
    </figure>
  );
}

export function EndTable({ end }: { end: NonNullable<LoanCard["end"]> }) {
  if (end.rows.length === 0) return null;
  return (
    <ul className="app-end">
      {end.rows.map((row) => (
        <li key={row.part} data-tone={row.tone}>
          <span className="app-end-who">{row.who}</span>
          <strong>{row.verdict}</strong>
          <span className="app-end-detail">{row.detail}</span>
        </li>
      ))}
    </ul>
  );
}

/** Every step this visitor made on one loan, oldest first, each with its transaction. */
export function LoanSteps({ entries }: { entries: HistoryEntry[] }) {
  const { viewer } = useMarket();
  if (entries.length === 0) return null;
  return (
    <div className="app-steps">
      <h3>{text.positions.tx}</h3>
      <ol>
        {[...entries].reverse().map((entry) => (
          <li key={entry.hash}>
            <OutLink href={txUrl(entry.hash)}>{entry.label ?? text.positions.chainOnly}</OutLink>
            <time dateTime={new Date(entry.at * 1000).toISOString()}>{clockTime(entry.at, viewer.now)}</time>
          </li>
        ))}
      </ol>
    </div>
  );
}

export const entriesOf = (history: HistoryEntry[] | null, loan: Loan) =>
  (history ?? []).filter((entry) => entry.escrow === loan.escrow);

/** Sends one loan step, with the words to say when it lands. */
export function useLoanAction() {
  const { chain, run, viewer } = useMarket();
  return (action: LoanAction, loan: Loan) => {
    const role = roleIn(loan, viewer.me);
    const closed = {
      borrower: text.done.closeKept(dollars(loan.loan)),
      backer: text.done.close,
      other: closedOtherText(viewer.working),
    };
    const steps: Record<LoanAction, [() => ReturnType<typeof chain.repay>, string]> = {
      repay: [() => chain.repay(loan), text.done.repay],
      close: [() => chain.close(loan), closed[role]],
      freeze: [() => chain.freeze(loan), text.done.freeze],
      unfreeze: [() => chain.unfreeze(loan), text.done.unfreeze],
      takeBack: [() => chain.takeBack(loan), text.done.takeBack],
      collectShares: [() => chain.collectShares(loan), text.done.collectShares],
      draw: [
        async () => {
          const result = await chain.draw(loan);
          return result.ok ? { ...result, value: null } : result;
        },
        text.done.borrow,
      ],
      cancelBacking: [() => chain.cancelBacking(loan), text.done.cancelBacking],
      openProgramLoan: [() => chain.openProgramLoan(loan), text.done.openProgram],
      repayProgramLoan: [() => chain.repayProgramLoan(loan), text.done.repayProgram],
      release: [() => chain.release(loan), text.done.release],
      collectBacking: [() => chain.collectBacking(loan), text.done.collect],
    };
    const [step, said] = steps[action];
    void run(`${action}:${loan.escrow}`, step, said);
  };
}

export function LoanPress({ loan, button, kind }: { loan: Loan; button: LoanButton; kind: "main" | "plain" | "cold" | "link" }) {
  const act = useLoanAction();
  return (
    <Press id={`${button.action}:${loan.escrow}`} kind={kind} onPress={() => act(button.action, loan)}>
      {button.label}
    </Press>
  );
}

/** The question the product answers, on every open loan. */
export function FreezeBox({ loan }: { loan: Loan }) {
  return (
    <section className="app-freeze" aria-label={text.freeze.title}>
      <h3>
        <Icon name="issuer" />
        {text.freeze.title}
      </h3>
      <p>{text.freeze.text}</p>
      <LoanPress loan={loan} kind="cold" button={{ action: "takeBack", label: text.freeze.take }} />
      <LoanPress loan={loan} kind="link" button={{ action: "freeze", label: text.freeze.button }} />
      <p className="app-small">{text.freeze.note}</p>
    </section>
  );
}

export function LoanView({ loan, after }: { loan: Loan; after?: ReactNode }) {
  const { viewer, history } = useMarket();
  const card = loanCard(loan, viewer);
  const heading = useId();
  const touched = loan.shareState !== "free";
  // While nothing has gone wrong the buttons lead. After that, the picture does.
  const pictureFirst = touched || loan.state === "closed";
  const picture = loan.state === "cancelled" ? null : <LoanMap loan={loan} viewer={viewer} />;
  const rows = card.rows.length > 0 ? <Rows rows={card.rows} /> : null;
  return (
    <article className="app-card app-loan" aria-labelledby={heading} data-hurt={(touched && loan.state === "open") || undefined}>
      <header>
        <h2 id={heading}>{card.title}</h2>
        <Badge {...card.badge} />
      </header>
      <div className="app-loan-parts">
        {pictureFirst ? picture : null}
        <div className="app-loan-do">
          {card.text ? <p className="app-lead">{card.text}</p> : null}
          {card.end ? <EndTable end={card.end} /> : null}
          {touched ? null : rows}
          {card.main || card.second || after ? (
            <div className="app-actions">
              {card.main ? <LoanPress loan={loan} button={card.main} kind="main" /> : null}
              {card.second ? <LoanPress loan={loan} button={card.second} kind="plain" /> : null}
              {card.role === "borrower" && loan.state === "open" && touched ? (
                <>
                  <LoanPress loan={loan} kind="link" button={{ action: "repay", label: text.act.repayAnyway }} />
                  {loan.shareState === "taken-back" ? <p className="app-small">{text.loan.takenRepay}</p> : null}
                </>
              ) : null}
              {after}
            </div>
          ) : null}
          {touched ? rows : null}
          {card.freeze ? <FreezeBox loan={loan} /> : null}
        </div>
        {pictureFirst ? null : picture}
        <div className="app-loan-past">
          <LoanSteps entries={entriesOf(history ?? null, loan)} />
          {touched && card.end ? (
            <>
              {loan.shareState === "frozen" || loan.shareState === "taken-back" ? (
                <p className="app-small">
                  {closedEarlyByViewer(loan, viewer, history ?? null) ? `${text.end.closedEarly} ` : null}
                  {text.end.recorded.before}
                  <OutLink href={txUrl(text.end.recorded[loan.shareState].orderTx)}>{text.end.recorded[loan.shareState].order}</OutLink>
                  {text.end.recorded.between}
                  <OutLink href={txUrl(text.end.recorded[loan.shareState].closedTx)}>{text.end.recorded.closed}</OutLink>.
                </p>
              ) : null}
              <p>
                <a href="/try">{text.end.compare}</a>
              </p>
            </>
          ) : null}
        </div>
      </div>
    </article>
  );
}

/** One line in a list, opening into the whole loan. */
export function LoanRow({ loan }: { loan: Loan }) {
  const { viewer } = useMarket();
  const card = loanCard(loan, viewer);
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="app-line">
      <div className="app-line-head">
        <div>
          <strong>{money(loan.loan)}</strong>
          <span>{text.positions.withWho(otherSide(loan, viewer))}</span>
        </div>
        <Badge {...card.badge} />
        <button type="button" className="app-press app-press-small" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {open ? text.positions.hide : text.positions.details}
        </button>
      </div>
      <div id={id} hidden={!open}>
        {open ? <LoanView loan={loan} /> : null}
      </div>
    </li>
  );
}
