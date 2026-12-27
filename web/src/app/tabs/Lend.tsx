import { useState } from "react";
import { formatUnits } from "../../lib/format";
import * as text from "../copy";
import { useMarket } from "../market";
import { AmountField, Choice, FormPress, Rows } from "../parts";
import { dollars, exact, lendForm, poolUse, sevenDecimals, takeOutForm, typed, yearlyInterest } from "../view";

export function Lend() {
  const { chain, run, snapshot, signedIn } = useMarket();
  const [mode, setMode] = useState<"lend" | "out">("lend");
  const [amounts, setAmounts] = useState({ lend: "1,000", out: "" });
  const lent = signedIn ? (snapshot.account?.lent ?? 0n) : 0n;
  const taking = mode === "out" && lent > 0n;
  const outText = amounts.out === "" ? typed(lent) : amounts.out;
  const form = taking ? takeOutForm(outText, lent) : lendForm(amounts.lend, snapshot, signedIn);

  const send = async () => {
    const { amount } = form;
    if (amount === null) return;
    if (taking) {
      const all = amount === lent;
      const ok = await run(
        "lend",
        () => chain.takeOut(all ? "all" : amount),
        text.done.takeOut(dollars(amount)),
      );
      if (ok) {
        setAmounts({ ...amounts, out: "" });
        if (all) setMode("lend");
      }
    } else await run("lend", () => chain.lend(amount), text.done.lend(dollars(amount)));
  };

  return (
    <div className="app-pair">
      <div>
        {lent > 0n ? (
          <section className="app-card app-deposit" aria-labelledby="deposit">
            <h2 id="deposit">{text.lend.deposit}</h2>
            <p className="app-figure">
              {sevenDecimals(lent)} <span>{text.DOLLARS}</span>
            </p>
            <p className="app-small">{text.lend.depositNote}</p>
          </section>
        ) : null}
        <form className="app-card" aria-label={text.lend.title} onSubmit={(event) => event.preventDefault()}>
          {lent > 0n ? (
            <Choice
              label={text.lend.title}
              options={[
                { value: "lend", label: text.lend.lendMode },
                { value: "out", label: text.lend.outMode },
              ]}
              value={mode}
              onChange={setMode}
            />
          ) : null}
          <AmountField
            id="lend-amount"
            label={taking ? text.lend.out : text.lend.amount}
            unit={text.DOLLARS}
            value={taking ? outText : amounts.lend}
            onChange={(value) => setAmounts({ ...amounts, [taking ? "out" : "lend"]: value })}
            hint={taking ? text.lend.lent(exact(form.max)) : text.lend.have(exact(form.max))}
            max={typed(form.max)}
            problem={form.problem}
          />
          {taking ? null : (
            <Rows
              rows={[
                { label: text.lend.rate, value: text.lend.rateValue },
                { label: text.lend.earn, value: yearlyInterest(form.amount ?? 0n, snapshot.pool) },
                { label: text.lend.pool, value: text.lend.poolValue(formatUnits(snapshot.pool.supplied, { minFractionDigits: 0, maxFractionDigits: 0 })) },
                { label: text.lend.used, value: poolUse(snapshot.pool) },
                { label: text.lend.out_, value: text.lend.outValue },
              ]}
            />
          )}
          {taking ? null : <p className="app-small">{text.lend.poolNote}</p>}
          <div className="app-actions">
            <FormPress
              id="lend"
              press={form.press}
              problemField="lend-amount"
              label={
                form.amount === null || form.press === "blocked"
                  ? text.lend.plain
                  : taking
                    ? text.lend.outButton(dollars(form.amount))
                    : text.lend.button(dollars(form.amount))
              }
              onPress={() => void send()}
            />
          </div>
        </form>
      </div>
      <section className="app-side" aria-labelledby="lend-why">
        <h2 id="lend-why">{text.lend.why}</h2>
        <ul className="app-plain">
          {text.lend.whySteps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ul>
        <p>
          <a href={text.LIMITS.href}>{text.LIMITS.text}</a>
        </p>
      </section>
    </div>
  );
}
