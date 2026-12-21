export default function NotFound() {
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
        <a href="/status#trace">Recorded run</a>
        <a href="/how-it-works">How it works</a>
        <a href="/docs">Docs</a>
      </div>
    </main>
  );
}
