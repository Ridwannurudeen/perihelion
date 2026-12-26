import * as text from "../copy";
import { useMarket } from "../market";
import { LoanRow, OutLink, TabLink, txUrl } from "../parts";
import { clockTime, sevenDecimals } from "../view";

export function Positions() {
  const { snapshot, history, viewer } = useMarket();
  const took = snapshot.mine.filter((loan) => loan.borrower === viewer.me);
  const backs = snapshot.mine.filter((loan) => loan.backer === viewer.me);
  const lent = snapshot.account?.lent ?? 0n;
  const empty = took.length === 0 && backs.length === 0 && lent === 0n;
  return (
    <div className="app-pair">
      <div>
        {empty ? (
          <section className="app-card">
            <p>{text.positions.empty}</p>
            <p className="app-links">
              <TabLink to="borrow">{text.TABS.borrow.label}</TabLink>
              <TabLink to="lend">{text.TABS.lend.label}</TabLink>
              <TabLink to="back">{text.TABS.back.label}</TabLink>
            </p>
          </section>
        ) : null}
        {[
          { title: text.positions.took, loans: took },
          { title: text.positions.backs, loans: backs },
        ].map(({ title, loans }) =>
          loans.length === 0 ? null : (
            <section key={title} className="app-list" aria-label={title}>
              <h2>{title}</h2>
              <ul>
                {loans.map((loan) => (
                  <LoanRow key={loan.escrow} loan={loan} />
                ))}
              </ul>
            </section>
          ),
        )}
        {lent > 0n ? (
          <section className="app-list" aria-label={text.positions.lent}>
            <h2>{text.positions.lent}</h2>
            <p className="app-line app-line-head">
              <strong>
                {sevenDecimals(lent)} {text.DOLLARS}
              </strong>
              <TabLink to="lend">{text.lend.outMode}</TabLink>
            </p>
          </section>
        ) : null}
      </div>
      <section className="app-side" aria-labelledby="activity">
        <h2 id="activity">{text.positions.activity}</h2>
        {history === undefined ? (
          <p>{text.READING}</p>
        ) : history === null ? (
          <p>{text.positions.historyFailed}</p>
        ) : history.length === 0 ? (
          <p>{text.positions.noHistory}</p>
        ) : (
          <ol className="app-activity">
            {history.map((entry) => (
              <li key={entry.hash}>
                <OutLink href={txUrl(entry.hash)}>{entry.label ?? text.positions.chainOnly}</OutLink>
                <time dateTime={new Date(entry.at * 1000).toISOString()}>{clockTime(entry.at, viewer.now)}</time>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
