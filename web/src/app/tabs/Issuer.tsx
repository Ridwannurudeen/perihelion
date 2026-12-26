import * as text from "../copy";
import { useMarket } from "../market";
import { LoanView, Press } from "../parts";
import { dollars, issuerLoans, shareCount, untouchedLoan } from "../view";

const UNIT = 10_000_000n;

export function Issuer() {
  const { chain, run, snapshot, signedIn, start, putAway, hide } = useMarket();
  const loans = issuerLoans(snapshot, putAway);
  const ordered = loans.find((loan) => loan.shareState !== "free");
  const other = ordered ? untouchedLoan(snapshot, ordered) : null;
  return (
    <div className={loans.length === 0 ? "app-pair" : "app-stack"}>
      <div>
        {loans.length === 0 ? (
          <section className="app-card">
            <p>{text.issuer.none}</p>
            <div className="app-actions">
              {signedIn ? (
                <Press
                  id="practice"
                  kind="main"
                  onPress={() =>
                    void run(
                      "practice",
                      () => chain.borrow(1_000n * UNIT, 800n * UNIT, 300),
                      text.done.borrow,
                    )
                  }
                >
                  {text.issuer.open}
                </Press>
              ) : (
                <Press id="start" kind="main" onPress={start}>
                  {text.START}
                </Press>
              )}
            </div>
          </section>
        ) : (
          loans.map((loan) => (
            <LoanView
              key={loan.escrow}
              loan={loan}
              after={
                loan.state === "closed" ? (
                  <button type="button" className="app-press app-press-main" onClick={() => hide(loan.escrow)}>
                    {text.issuer.again}
                  </button>
                ) : undefined
              }
            />
          ))
        )}
      </div>
      <div>
        {other ? (
          <section className="app-side app-untouched" aria-labelledby="untouched">
            <h2 id="untouched">{text.issuer.untouched}</h2>
            <p>{text.issuer.untouchedText(shareCount(other.shares), dollars(other.reserve))}</p>
          </section>
        ) : null}
        <section className="app-side app-ends" aria-labelledby="orders">
          <h2 id="orders">{text.issuer.steps}</h2>
          <dl>
            {text.issuer.orders.map(({ name, text: what }) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{what}</dd>
              </div>
            ))}
          </dl>
        </section>
      </div>
    </div>
  );
}
