import { useState } from "react";
import { formatUnits } from "../../lib/format";
import type { Ask, Loan } from "../chain-types";
import * as text from "../copy";
import { askLink, useMarket } from "../market";
import {
  accountUrl,
  AmountField,
  assetUrl,
  Badge,
  Choice,
  CopyButton,
  FormPress,
  LoanView,
  OutLink,
  Press,
  Rows,
} from "../parts";
import {
  againTerms,
  askIsBack,
  borrowForm,
  borrowStage,
  clockTime,
  dollars,
  money,
  poolUse,
  shareCount,
  termLabel,
  typed,
  type BorrowForm,
} from "../view";

/** Which share, which dollar and which pool this tab is about. Above the form, or below a loan. */
function MarketBox() {
  const { chain, snapshot } = useMarket();
  const { share, cash, pool } = chain.market;
  const { supplied } = snapshot.pool;
  const read = supplied > 0n;
  return (
    <section className="app-card app-market" aria-labelledby="market">
      <header>
        <h2 id="market">
          {share.code} / {cash.code}
        </h2>
        <Badge label={text.marketBox.badge} tone="plain" />
      </header>
      <Rows
        rows={[
          { label: text.marketBox.price, value: text.marketBox.priceValue },
          { label: text.marketBox.most, value: text.marketBox.mostValue },
          {
            label: text.marketBox.pool,
            value: read
              ? formatUnits(supplied, { minFractionDigits: 0, maxFractionDigits: 0 })
              : text.marketBox.unread,
          },
          { label: text.marketBox.used, value: read ? poolUse(snapshot.pool) : text.marketBox.unread },
        ]}
      />
      <details>
        <summary>{text.marketBox.more}</summary>
        <p>{text.marketBox.text(share.code, cash.code)}</p>
        <p>{text.marketBox.receipt}</p>
        <p>{text.marketBox.one}</p>
        <div className="app-links">
          <OutLink href={assetUrl(share)}>{share.code}</OutLink>
          <OutLink href={assetUrl(cash)}>{cash.code}</OutLink>
          <OutLink href={accountUrl(pool)}>{text.marketBox.poolLink}</OutLink>
        </div>
      </details>
    </section>
  );
}

/** Without a loan that can be made, the same endings are told without amounts. */
function HowItEnds({ form, possible }: { form: BorrowForm; possible: boolean }) {
  const loan = dollars(form.loan ?? 0n);
  const shares = shareCount(form.shares ?? 0n);
  return (
    <section className="app-side app-ends" aria-labelledby="ends">
      <h2 id="ends">{text.outcomes.title}</h2>
      <dl>
        <div data-tone="good">
          <dt>{text.outcomes.repay}</dt>
          <dd>
            {possible
              ? text.outcomes.repayText(loan, shares, dollars(form.shares ?? 0n))
              : text.outcomes.repayPlain}
          </dd>
        </div>
        <div>
          <dt>{text.outcomes.default}</dt>
          <dd>{possible ? text.outcomes.defaultText(loan) : text.outcomes.defaultPlain}</dd>
        </div>
        <div data-tone="cold">
          <dt>{text.outcomes.freeze}</dt>
          <dd>{text.outcomes.freezeText}</dd>
        </div>
      </dl>
    </section>
  );
}

function AskCard({ ask }: { ask: Ask }) {
  const { chain, run, snapshot, viewer } = useMarket();
  const back = askIsBack(ask, snapshot);
  const link = askLink(location.origin, location.search, ask.borrower);
  return (
    <article className="app-card" aria-labelledby="my-ask">
      <h2 id="my-ask">{text.ask.title}</h2>
      {ask.short || ask.unlisted ? (
        <p className="app-note" data-tone="warn">
          {ask.short ? text.ask.short : text.ask.unlisted}
        </p>
      ) : back ? (
        <p className="app-note">{back}</p>
      ) : null}
      <p className="app-lead">{text.ask.text(money(ask.loan), shareCount(ask.shares))}</p>
      <Rows
        rows={[
          { label: text.FOR_HOW_LONG, value: termLabel(ask.term) },
          { label: text.termRows.fee, value: money(ask.fee) },
          ...(ask.unlisted ? [] : [{ label: text.ask.until, value: clockTime(ask.posted + 3_600, viewer.now) }]),
        ]}
      />
      <p>{text.ask.share}</p>
      <div className="app-actions">
        <CopyButton what={link} kind="main">
          {text.ask.copy}
        </CopyButton>
        <Press id="cancelAsk" onPress={() => void run("cancelAsk", () => chain.cancelAsk(), text.done.cancelAsk)}>
          {text.ask.cancel}
        </Press>
      </div>
      <p className="app-link-text">{link}</p>
    </article>
  );
}

export function Borrow() {
  const market = useMarket();
  const { chain, run, snapshot, viewer, signedIn, borrowInput: input, setBorrowInput, putAway, hide } = market;
  const [more, setMore] = useState(false);
  const stage = borrowStage(snapshot, putAway);
  const busyElsewhere = stage.live.length > 0 || stage.last !== null || stage.ask !== null;
  const form = borrowForm(input, snapshot, signedIn);
  const change = (part: Partial<typeof input>) => setBorrowInput({ ...input, ...part });
  /** The terms of a loan that cannot be made are not worked out. */
  const possible = form.problem === null || form.problem.field === "fee";
  const problemOn = (field: "loan" | "shares" | "fee") => (form.problem?.field === field ? form.problem : null);

  /** After a buyer withdrew or the time ran out: the same ask once more, or a new form. */
  const askAgain = (loan: Loan) => {
    const { shares, loan: amount, term, fee } = againTerms(loan);
    void run("again", () => chain.ask(shares, amount, term, fee), text.done.ask);
  };

  const send = async () => {
    const { shares, loan, fee } = form;
    if (shares === null || loan === null || fee === null) return;
    const ok = input.person
      ? await run("borrow", () => chain.ask(shares, loan, input.term, fee), text.done.ask)
      : await run("borrow", () => chain.borrow(shares, loan, input.term), text.done.borrow);
    if (ok) setMore(false);
  };

  return (
    <>
      {/* The newest loan's ending comes first, so that the message above it is about that loan. */}
      {stage.last && !stage.ask ? (
        <LoanView
          loan={stage.last}
          after={
            stage.last.state === "closed" ? (
              <button type="button" className="app-press app-press-main" onClick={() => hide(stage.last!.escrow)}>
                {text.BORROW_AGAIN}
              </button>
            ) : (
              <>
                <Press id="again" kind="main" onPress={() => askAgain(stage.last!)}>
                  {text.ASK_AGAIN}
                </Press>
                <button type="button" className="app-press app-press-plain" onClick={() => hide(stage.last!.escrow)}>
                  {text.LAPSED_AGAIN}
                </button>
              </>
            )
          }
        />
      ) : null}
      {stage.live.map((loan) => (
        <LoanView key={loan.escrow} loan={loan} />
      ))}
      {stage.ask ? <AskCard ask={stage.ask} /> : null}
      {busyElsewhere && !more ? (
        <>
          {stage.last ? null : (
            <p>
              <button type="button" className="app-press app-press-link" onClick={() => setMore(true)}>
                {text.BORROW_MORE}
              </button>
            </p>
          )}
          <MarketBox />
        </>
      ) : (
        <>
          <MarketBox />
          <div className="app-pair">
            <form className="app-card" aria-label={text.BORROW_TITLE} onSubmit={(event) => event.preventDefault()}>
              <AmountField
                id="borrow-loan"
                label={text.YOU_BORROW}
                unit={text.DOLLARS}
                value={input.loan}
                onChange={(loan) => change({ loan })}
                hint={text.borrowLimit(dollars(form.maxLoan))}
                max={typed(form.maxLoan)}
                problem={problemOn("loan")}
              />
              <AmountField
                id="borrow-shares"
                label={text.YOU_PUT_UP}
                unit={text.SHARES}
                value={form.sharesText}
                onChange={(shares) => change({ shares })}
                hint={input.shares === null ? text.sharesAuto : text.sharesHave(shareCount(form.maxShares))}
                max={typed(form.maxShares)}
                problem={problemOn("shares")}
              />
              <Choice
                label={text.FOR_HOW_LONG}
                options={text.TERMS.map(({ seconds, label }) => ({ value: seconds, label }))}
                value={input.term}
                onChange={(term) => change({ term })}
              />
              <p className="app-small">{text.TERM_NOTE}</p>
              <Choice
                label={text.WHO_LOCKS}
                options={[
                  { value: "program", label: text.PROGRAM_NOW },
                  { value: "person", label: text.PERSON_LATER },
                ]}
                value={input.person ? "person" : "program"}
                onChange={(who) => change({ person: who === "person" })}
              />
              {input.person ? (
                <>
                  <p className="app-small">{text.PERSON_NOTE}</p>
                  <AmountField
                    id="borrow-fee"
                    label={text.FEE_OFFER}
                    unit={text.DOLLARS}
                    value={form.feeText}
                    onChange={(fee) => change({ fee })}
                    hint={text.termRows.fee}
                    problem={problemOn("fee")}
                  />
                </>
              ) : null}
              <Rows
                rows={[
                  { label: text.termRows.locked, value: form.shares === null || !possible ? "" : money(form.shares) },
                  ...(input.person
                    ? []
                    : [{ label: text.termRows.fee, value: form.fee === null || !possible ? "" : money(form.fee) }]),
                  { label: text.termRows.interest, value: text.termRows.interestValue },
                  {
                    label: text.termRows.due,
                    value: input.person
                      ? text.personDue(termLabel(input.term))
                      : clockTime(viewer.now + input.term, viewer.now),
                  },
                ]}
              />
              <div className="app-actions">
                <FormPress
                  id="borrow"
                  press={form.press}
                  problemField={`borrow-${form.problem?.field ?? "loan"}`}
                  label={
                    input.person
                      ? text.POST_ASK
                      : form.loan === null || form.press === "blocked"
                        ? text.BORROW_PLAIN
                        : text.borrowButton(dollars(form.loan))
                  }
                  onPress={() => void send()}
                />
                {more ? (
                  <button type="button" className="app-press app-press-link" onClick={() => setMore(false)}>
                    {text.CLOSE_FORM}
                  </button>
                ) : null}
              </div>
            </form>
            <HowItEnds form={form} possible={possible} />
          </div>
        </>
      )}
    </>
  );
}
