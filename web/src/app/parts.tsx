/** The pieces every tab is built from. */

import { useId, useState, type ReactNode } from "react";
import type { Address, HistoryEntry, Loan } from "./chain-types";
import * as text from "./copy";
import { Icon } from "./icons";
import { useMarket, type Busy, type Tab } from "./market";
import {
  dollars,
  loanCard,
  nameOf,
  otherSide,
  shareCount,
  type Button as LoanButton,
  type LoanAction,
  type LoanCard,
  type Press,
  type Problem,
  type Tone,
} from "./view";

export const txUrl = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const accountUrl = (address: Address) =>
  `https://stellar.expert/explorer/testnet/${address.startsWith("C") ? "contract" : "account"}/${address}`;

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

/* ----------------------------------------------------------------- press */

export function waitingText(busy: Busy, wallet: boolean): string {
  if (busy.step) return text.START_STEPS[busy.step];
  if (busy.seconds >= 30) return text.sending.slow;
  if (wallet && busy.seconds >= 2) return text.sending.wallet;
  return busy.seconds >= 3 ? text.sending.usual : text.sending.first;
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

/** The whole loan drawn to one scale: the shares, the locked cash, and what is owed. */
export function LoanPicture({ loan, backer }: { loan: Loan; backer: string }) {
  const percent = (part: bigint) => `${Number((part * 1000n) / (loan.reserve || 1n)) / 10}%`;
  const paidByCash = loan.ending === "paid-by-cash";
  const paid = loan.paid ?? loan.loan;
  const shares =
    loan.shareState === "taken-back"
      ? { state: "taken", note: text.picture.taken }
      : loan.shareState === "frozen"
        ? { state: "frozen", note: text.picture.frozen }
        : loan.ending === "repaid"
          ? { state: "gone", note: text.picture.returned }
          : paidByCash
            ? { state: "gone", note: text.picture.toBuyer }
            : { state: "held", note: text.picture.free };
  const owed = loan.state === "open" ? loan.debt : 0n;
  return (
    <dl className="app-picture">
      <div data-part="shares" data-state={shares.state}>
        <dt>{text.picture.shares}</dt>
        <dd>
          <strong>
            {loan.shareState === "frozen" ? <Icon name="lock" size={15} /> : null}
            {shareCount(loan.shares)}
          </strong>{" "}
          {shares.note}
        </dd>
        <span className="app-bar" aria-hidden="true">
          <i style={{ width: "100%" }} />
        </span>
      </div>
      <div data-part="cash" data-state={loan.state === "closed" && !paidByCash ? "gone" : "held"}>
        <dt>{text.picture.locked}</dt>
        <dd>
          {paidByCash ? (
            <>
              <strong>{dollars(paid)}</strong> {text.picture.paid}, <strong>{dollars(loan.reserve - paid)}</strong>{" "}
              {text.picture.rest}
            </>
          ) : (
            <>
              <strong>{dollars(loan.reserve)}</strong>{" "}
              {loan.state === "closed" ? text.picture.unused : text.picture.by(backer)}
            </>
          )}
        </dd>
        <span className="app-bar" aria-hidden="true">
          <i style={{ width: paidByCash ? percent(paid) : "100%" }} />
        </span>
      </div>
      <div data-part="owed" data-state={owed === 0n ? "gone" : "held"}>
        <dt>{text.picture.owed}</dt>
        <dd>
          <strong>{owed === 0n ? text.picture.none : dollars(owed)}</strong>
        </dd>
        <span className="app-bar" aria-hidden="true">
          <i style={{ width: percent(owed) }} />
        </span>
      </div>
    </dl>
  );
}

export function EndTable({ end }: { end: NonNullable<LoanCard["end"]> }) {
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
  if (entries.length === 0) return null;
  return (
    <div className="app-steps">
      <h3>{text.positions.tx}</h3>
      <ol>
        {[...entries].reverse().map((entry) => (
          <li key={entry.hash}>
            <span>{entry.label ?? text.positions.chainOnly}</span>
            <OutLink href={txUrl(entry.hash)}>{text.positions.view}</OutLink>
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
    const stranger = loan.borrower !== viewer.me && loan.backer !== viewer.me;
    const steps: Record<LoanAction, [() => ReturnType<typeof chain.repay>, string]> = {
      repay: [() => chain.repay(loan), text.done.repay],
      close: [() => chain.close(loan), stranger ? text.done.closeOther : text.done.close],
      freeze: [() => chain.freeze(loan), text.done.freeze],
      unfreeze: [() => chain.unfreeze(loan), text.done.unfreeze],
      takeBack: [() => chain.takeBack(loan), text.done.takeBack],
      collectShares: [() => chain.collectShares(loan), text.done.collectShares],
      draw: [
        async () => {
          const result = await chain.draw();
          return result.ok ? { ...result, value: null } : result;
        },
        text.done.draw(dollars(loan.loan)),
      ],
      cancelBacking: [() => chain.cancelBacking(loan), text.done.cancelBacking],
      openProgramLoan: [() => chain.openProgramLoan(loan), text.done.openProgram],
      repayProgramLoan: [() => chain.repayProgramLoan(loan), text.done.repayProgram],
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
      <LoanPress loan={loan} kind="cold" button={{ action: "freeze", label: text.freeze.button }} />
      <LoanPress loan={loan} kind="link" button={{ action: "takeBack", label: text.freeze.take }} />
      <p className="app-small">{text.freeze.note}</p>
    </section>
  );
}

export function LoanView({ loan, after }: { loan: Loan; after?: ReactNode }) {
  const { viewer, history } = useMarket();
  const card = loanCard(loan, viewer);
  const heading = useId();
  return (
    <article className="app-card app-loan" aria-labelledby={heading} data-share-state={loan.shareState}>
      <header>
        <h2 id={heading}>{card.title}</h2>
        <Badge {...card.badge} />
      </header>
      <div className="app-loan-parts">
        <div>
          {card.text ? <p className="app-lead">{card.text}</p> : null}
          {card.end ? <EndTable end={card.end} /> : null}
          {loan.state === "open" || loan.state === "closed" ? (
            <LoanPicture loan={loan} backer={nameOf(loan.backer, viewer)} />
          ) : null}
          {card.rows.length > 0 ? <Rows rows={card.rows} /> : null}
          {card.main || card.second || after ? (
            <div className="app-actions">
              {card.main ? <LoanPress loan={loan} button={card.main} kind="main" /> : null}
              {card.second ? <LoanPress loan={loan} button={card.second} kind="plain" /> : null}
              {after}
            </div>
          ) : null}
          {card.role === "borrower" && loan.state === "open" && loan.shareState !== "free" ? (
            <div className="app-actions">
              <LoanPress loan={loan} kind="link" button={{ action: "repay", label: text.act.repayAnyway }} />
              {loan.shareState === "taken-back" ? <p className="app-small">{text.loan.takenRepay}</p> : null}
            </div>
          ) : null}
        </div>
        <div>
          {card.freeze ? <FreezeBox loan={loan} /> : null}
          <LoanSteps entries={entriesOf(history, loan)} />
          {loan.shareState !== "free" && card.end ? (
            <p>
              <a href="/try">{text.end.compare}</a>
            </p>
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
          <strong>{dollars(loan.loan)}</strong>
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
