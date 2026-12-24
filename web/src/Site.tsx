import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  availableRoutes,
  pages,
  routes,
  type Article,
  type Route,
} from "./routes";
import { LogoMark } from "./components/icons";
import { sandboxAvailable } from "./lib/site-features";
import { embeddedEvidence, parseEvidence } from "./lib/evidence";
import {
  embeddedLoanEvidence,
  loanEvidenceHref,
  parseLoanEvidence,
} from "./lib/loan-evidence";
import { mainLink } from "./lib/main-link";
import { Inline } from "./Inline";
import "./landing.css";

function sourceRepoUrl(): string {
  return typeof __SITE_REPO_URL__ === "string" ? __SITE_REPO_URL__ : "";
}

function Reader({ route, children }: { route: Article; children: ReactNode }) {
  const [, title, intro] = pages[route];
  const [expanded, setExpanded] = useState(false);
  const article = useRef<HTMLElement>(null);
  const [sections, setSections] = useState<{ id: string; title: string }[]>([]);
  useLayoutEffect(() => {
    setSections(
      Array.from(
        article.current!.querySelectorAll("section[id] > h2"),
        (h) => ({ id: h.parentElement!.id, title: h.textContent! }),
      ),
    );
  }, []);
  return (
    <main className="reader" id="content" tabIndex={-1}>
      <header>
        <svg className="reader-orbit" viewBox="0 0 360 220" aria-hidden="true">
          <g transform="translate(180 110) rotate(-23)">
            <circle r="61" fill="#ed491c" />
            {[36, 52, 68, 84].map((ry) => (
              <ellipse
                className="rail"
                pathLength="1"
                key={ry}
                rx="179"
                ry={ry}
                stroke="#958c7c"
                fill="none"
              />
            ))}
            <path
              d="M-59 34 Q0 38 59 34 M-59 49 Q0 55 59 49"
              stroke="#fff4dd"
              fill="none"
            />
            <circle r="16" cx="118" cy="51" fill="#201e1b" />
            <circle r="6" cx="-135" cy="-55" fill="#be3516" />
          </g>
        </svg>
        <h1>{title}</h1>
        <p>
          <Inline text={intro} />
        </p>
      </header>
      <aside aria-label="On this page">
        <button
          type="button"
          aria-controls="contents"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          On this page
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M2 5l6 6 6-6"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
            />
          </svg>
        </button>
        <div id="contents" className={expanded ? "open" : ""}>
          {sections.map(({ id, title }) => (
            <a href={"#" + id} key={id}>
              {title}
            </a>
          ))}
        </div>
      </aside>
      <article ref={article}>{children}</article>
    </main>
  );
}

interface NavLink {
  href: string;
  label: string;
}

const MAIN_MENU_ORDER = [
  "loan-evidence",
  "/how-it-works",
  "/security",
  "/economics",
  "/docs",
  "/try",
  "/market",
  "/status",
] as const;

function navLinks(sandbox: boolean): NavLink[] {
  const routeLinks = Object.entries(availableRoutes(sandbox))
    .filter(([url]) => url !== "/app" && url !== "/")
    .map(([url, [label]]) => ({ href: url, label }));
  const evidence: NavLink = {
    href: loanEvidenceHref(),
    label: "Loan evidence",
  };
  const all: NavLink[] = [evidence, ...routeLinks];
  const orderKey = (href: string) =>
    href === "/app?loan=frozen" || href === "/security#measured"
      ? "loan-evidence"
      : href;
  const order = new Map<string, number>(
    MAIN_MENU_ORDER.map((href, index) => [href, index]),
  );
  return all.sort(
    (a, b) =>
      (order.get(orderKey(a.href)) ?? MAIN_MENU_ORDER.length) -
      (order.get(orderKey(b.href)) ?? MAIN_MENU_ORDER.length),
  );
}

export function Site({
  route,
  children,
  sandbox = sandboxAvailable(),
}: {
  route: Exclude<Route, "/app" | "/try"> | null;
  children: ReactNode;
  sandbox?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // Reapply the fragment once the lazy page has mounted its targets.
    if (location.hash) location.replace(location.hash);
    const reveal = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.intersectionRatio >= 0.6) {
            entry.target.classList.add("tracing");
            reveal.unobserve(entry.target);
          }
        }
      },
      {
        rootMargin: `0px 0px -${Math.round(innerHeight * 0.3)}px`,
        threshold: 0.6,
      },
    );
    const visibility = new IntersectionObserver((entries) => {
      for (const entry of entries)
        entry.target.toggleAttribute("data-paused", !entry.isIntersecting);
    });
    const steps = ".lifecycle, #mechanism li + li h3";
    document.querySelectorAll(steps).forEach((item) => reveal.observe(item));
    document
      .querySelectorAll(steps + ", .reader-orbit")
      .forEach((item) => visibility.observe(item));
    return () => {
      reveal.disconnect();
      visibility.disconnect();
    };
  }, []);
  const links = navLinks(sandbox);
  const main = mainLink(
    parseLoanEvidence(embeddedLoanEvidence()),
    parseEvidence(embeddedEvidence()),
    sandbox,
  );
  const menuLinks = links.filter(({ href }) => href !== main.href).slice(0, 6);
  const current = (href: string) => route === href;
  return (
    <>
      <a className="skip-link" href="#content">
        Skip to content
      </a>
      <header className="mast">
        <nav
          aria-label="Main"
          onKeyDown={(event) => {
            if (event.key === "Escape" && open) {
              setOpen(false);
              toggle.current?.focus();
            }
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              setOpen(false);
          }}
        >
          <a
            className="wordmark"
            href="/"
            aria-current={current("/") ? "page" : undefined}
          >
            <LogoMark size={42} />
            Perihelion
          </a>
          <button
            ref={toggle}
            type="button"
            aria-expanded={open}
            aria-controls="menu"
            onClick={() => setOpen(!open)}
          >
            {open ? "Close" : "Menu"}
          </button>
          <div id="menu" className={open ? "open" : ""}>
            {menuLinks.map(({ href, label }) => (
              <a
                key={href}
                href={href}
                aria-current={current(href) ? "page" : undefined}
                onClick={() => setOpen(false)}
              >
                {label}
              </a>
            ))}
          </div>
          <a className="launch" href={main.href}>
            {main.label}
          </a>
        </nav>
      </header>
      {route && route !== "/" ? (
        <Reader route={route as Article}>{children}</Reader>
      ) : (
        children
      )}
      <footer>
        <a className="wordmark" href="/">
          <LogoMark />
          Perihelion
        </a>
        {links.map(({ href, label }) => (
          <a
            key={href}
            href={href}
            aria-current={current(href) ? "page" : undefined}
          >
            {label}
          </a>
        ))}
        <a href="/app?network=testnet">{routes["/app"][0]}</a>
        {sourceRepoUrl() ? (
          <a href={sourceRepoUrl()}>Source</a>
        ) : null}
      </footer>
    </>
  );
}
