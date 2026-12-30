import { useState } from "react";
import type { Ask } from "../chain-types";
import * as text from "../copy";
import { useMarket } from "../market";
import { AmountField, Choice, FormPress, LoanView, Press, Rows } from "../parts";
import { backForm, backStage, backWords, dollars, money, nameOf, shareCount, termLabel, typed, yearlyFee } from "../view";

/** Each due loan is a card of its own, and a busy day can leave thirty. */
const DUE_SHOWN = 2;

function AskRow({ ask, invited }: { ask: Ask; invited: boolean }) {
  const { chain, run, viewer, signedIn, start } = useMarket();
  const mine = ask.borrower === viewer.me;
  const id = `back:${ask.borrower}`;
  return (
    <li className="app-ask" data-invited={invited || undefined}>
      <div>
        <strong>{mine ? text.YOU : nameOf(ask.borrower, viewer)}</strong>
        {invited ? <span className="app-tag">{text.back.invited}</span> : null}
        <p>{text.back.borrows(dollars(ask.loan), shareCount(ask.shares), termLabel(ask.term))}</p>
        <p className="app-earn">{(mine ? text.back.offer : text.back.earn)(dollars(ask.fee))}</p>
        {mine ? null : <p className="app-small">{yearlyFee(ask.fee, ask.shares, ask.term)}</p>}
      </div>
      <div className="app-actions">
        {mine ? (
          <p className="app-small">{text.back.mine}</p>
        ) : signedIn ? (
          <Press
            id={id}
            kind={invited ? "main" : "plain"}
            onPress={() => void run(id, () => chain.back(ask), text.done.back)}
          >
            {text.back.lock(dollars(ask.shares))}
          </Press>
        ) : (
          <Press id="start" kind={invited ? "main" : "plain"} onPress={start}>
            {text.START}
          </Press>
        )}
      </div>
    </li>
  );
}

export function Back() {
  const { chain, run, snapshot, signedIn, invited, putAway, hide } = useMarket();
  const [amount, setAmount] = useState("1,000");
  const [term, setTerm] = useState(300);
  const [more, setMore] = useState(false);
  const [allDue, setAllDue] = useState(false);
  const stage = backStage(snapshot, putAway);
  const words = backWords(snapshot.working);
  const form = backForm(amount, term, snapshot, signedIn);
  /** The terms of a loan that cannot be made are not worked out. */
  const possible = form.problem === null;
  const asks = [...stage.asks].sort((a, b) => Number(b.borrower === invited) - Number(a.borrower === invited));
  const inviteGone =
    invited !== null &&
    invited !== snapshot.account?.address &&
    !asks.some((ask) => ask.borrower === invited) &&
    !snapshot.mine.some((loan) => loan.borrower === invited);

  // A loan under way comes first; the form for another one waits behind a link.
  const formAway = (stage.live.length > 0 || stage.last !== null) && !more;

  const send = () => {
    const { amount: locked, loan } = form;
    if (locked === null || loan === null) return;
    void run("fund", () => chain.fundProgramLoan(locked, loan, term), text.done.fund);
  };

  return (
    <>
      {stage.last ? (
        <LoanView
          loan={stage.last}
          after={
            <button type="button" className="app-press app-press-main" onClick={() => hide(stage.last!.escrow)}>
              {text.back.another}
            </button>
          }
        />
      ) : null}
      {stage.live.map((loan) => (
        <LoanView key={loan.escrow} loan={loan} />
      ))}
      {inviteGone ? <p className="app-note">{text.back.gone}</p> : null}
      {formAway && asks.length === 0 ? (
        <p>
          <button type="button" className="app-press app-press-link" onClick={() => setMore(true)}>
            {text.back.another}
          </button>
        </p>
      ) : (
      <div className="app-pair">
        <div className={asks.length === 0 ? "app-asks-last" : undefined}>
          <section className="app-card" aria-labelledby="asks">
            <h2 id="asks">{text.back.asks}</h2>
            {asks.length === 0 ? (
              <p>{text.back.none}</p>
            ) : (
              <ul className="app-asks">
                {asks.map((ask) => (
                  <AskRow key={ask.borrower} ask={ask} invited={ask.borrower === invited} />
                ))}
              </ul>
            )}
          </section>
          <form className="app-card" aria-label={text.back.program} onSubmit={(event) => event.preventDefault()}>
            <h2>{text.back.program}</h2>
            <AmountField
              id="back-amount"
              label={text.back.youLock}
              unit={text.DOLLARS}
              value={amount}
              onChange={setAmount}
              hint={text.borrowLimit(dollars(form.max))}
              max={typed(form.max)}
              problem={form.problem}
            />
            <Choice
              label={text.termRows.due}
              options={text.TERMS.map(({ seconds, label }) => ({ value: seconds, label }))}
              value={term}
              onChange={setTerm}
            />
            <Rows
              rows={[
                { label: text.back.programBorrows, value: form.loan === null || !possible ? "" : money(form.loan) },
                { label: text.back.fee, value: form.fee === null || !possible ? "" : money(form.fee) },
              ]}
            />
            {form.fee === null || !form.amount || !possible ? null : (
              <p className="app-small">{yearlyFee(form.fee, form.amount, term)}</p>
            )}
            <div className="app-actions">
              <FormPress
                id="fund"
                press={form.press}
                problemField="back-amount"
                label={form.amount === null || form.press === "blocked" ? text.back.programPlain : text.back.programButton(dollars(form.amount))}
                onPress={send}
              />
            </div>
          </form>
        </div>
        <div>
          <section className="app-side app-ends" aria-labelledby="risks">
            <h2 id="risks">{text.back.risk}</h2>
            <dl>
              {(possible
                ? text.back.risks(
                    dollars(form.amount ?? 0n),
                    dollars(form.loan ?? 0n),
                    shareCount(form.amount ?? 0n),
                    dollars(form.fee ?? 0n),
                  )
                : text.back.risksPlain
              ).map(({ when, what }) => (
                <div key={when}>
                  <dt>{when}</dt>
                  <dd>{what}</dd>
                </div>
              ))}
            </dl>
            <p className="app-small">
              {words.waits} <a href="/economics#earning-cash">{words.waitsLink}</a>
            </p>
          </section>
        </div>
      </div>
      )}
      {stage.due.length > 0 ? (
        <section className="app-due" aria-labelledby="due-loans">
          <h2 id="due-loans">{words.dueList}</h2>
          <p>{words.dueNote}</p>
          {(allDue ? stage.due : stage.due.slice(0, DUE_SHOWN)).map((loan) => (
            <LoanView key={loan.escrow} loan={loan} />
          ))}
          {!allDue && stage.due.length > DUE_SHOWN ? (
            <button type="button" className="app-press app-press-plain" onClick={() => setAllDue(true)}>
              {text.back.dueMore(stage.due.length - DUE_SHOWN)}
            </button>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
