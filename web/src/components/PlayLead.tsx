import { practiceAppHere } from "../lib/practice-app";
import { sandboxPath } from "../lib/site-features";

/** The loan a visitor can play, first on the loans tab once its market is public. */
export function PlayLead() {
  return (
    <section className="panel try-card" aria-label="Play the issuer">
      <p>
        <strong>Play the issuer.</strong> Freeze the shares and try to stop a
        loan from closing. No wallet needed.
      </p>
      {practiceAppHere ? (
        <p>
          Only our accounts can open loans in this console. To open your own, use{" "}
          <a href="/app">the app</a>.
        </p>
      ) : null}
      <a className="btn btn-primary" href={sandboxPath()}>
        Try to stop a loan
      </a>
    </section>
  );
}
