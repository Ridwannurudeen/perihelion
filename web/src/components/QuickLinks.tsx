export type QuickLink = "evidence" | "security" | "docs";

export function QuickLinks({ current }: { current?: QuickLink }) {
  return (
    <nav className="quick-links" aria-label="Key pages">
      <a
        href="/app?loan=frozen"
        aria-current={current === "evidence" ? "page" : undefined}
      >
        Loan evidence
      </a>
      <a
        href="/security"
        aria-current={current === "security" ? "page" : undefined}
      >
        Security
      </a>
      <a
        href="/docs"
        aria-current={current === "docs" ? "page" : undefined}
      >
        Docs
      </a>
    </nav>
  );
}
