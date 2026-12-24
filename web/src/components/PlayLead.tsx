import { sandboxPath } from "../lib/site-features";

/** The loan a visitor can play, first on the loans tab once its market is public. */
export function PlayLead() {
  return (
    <section className="panel play-lead" aria-label="Play a loan yourself">
      <p>
        <strong>
          Play the issuer: freeze the shares and see if you can stop the loan
          from closing.
        </strong>{" "}
        No wallet needed.
      </p>
      <a className="btn btn-primary" href={sandboxPath()}>
        Try to stop a loan
      </a>
    </section>
  );
}
