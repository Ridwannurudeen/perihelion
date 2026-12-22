import { embeddedEvidence, parseEvidence, verifiedTestnetLoanCount } from "../lib/evidence";

export default function NotFound({
  evidence,
}: {
  evidence?: unknown;
}) {
  const view =
    evidence === undefined ? parseEvidence(embeddedEvidence()) : parseEvidence(evidence);
  const loansHaveRun = verifiedTestnetLoanCount(view) > 0;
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
          <a href="/status#trace">See the recorded loans</a>
        ) : (
          <a href="/status">Testnet status</a>
        )}
        <a href="/how-it-works">How it works</a>
        <a href="/docs">Docs</a>
      </div>
    </main>
  );
}
