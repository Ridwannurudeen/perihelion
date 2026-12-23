import { embeddedEvidence, parseEvidence } from "../lib/evidence";
import { embeddedLoanEvidence, parseLoanEvidence } from "../lib/loan-evidence";
import { coveredLoanCount } from "../lib/loan-count";

export default function NotFound({
  evidence,
  loanEvidence,
}: {
  evidence?: unknown;
  loanEvidence?: unknown;
}) {
  const view =
    evidence === undefined ? parseEvidence(embeddedEvidence()) : parseEvidence(evidence);
  const loanView = parseLoanEvidence(
    loanEvidence === undefined ? embeddedLoanEvidence() : loanEvidence,
  );
  const counts = coveredLoanCount(loanView, view);
  const loansHaveRun = counts.publicLoans > 0;
  const hasLoanEndings = counts.source === "loan-evidence";
  return (
    <main className="not-found" id="content" tabIndex={-1}>
      <p className="not-found-kicker">404 · Page not found</p>
      <h1>That page is not on this site.</h1>
      <p>
        The address may be mistyped, or the page may not be published. Start
        from one of these instead.
      </p>
      <div className="not-found-links">
        <a className="launch" href="/">
          Return home
        </a>
        {loansHaveRun ? (
          <a href={hasLoanEndings ? "/app?loan=frozen" : "/status#trace"}>
            {hasLoanEndings ? "See the four loan endings" : "See the recorded loans"}
          </a>
        ) : (
          <a href="/status">Testnet status</a>
        )}
        <a href="/how-it-works">How it works</a>
        <a href="/docs">Docs</a>
      </div>
    </main>
  );
}
