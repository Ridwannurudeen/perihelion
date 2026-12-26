/** The practice app at /app: test money, five things to do with it, one step at a time. */

import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import type { AppChain, Loan, Snapshot } from "./chain-types";
import * as text from "./copy";
import { Icon } from "./icons";
import { MarketProvider, useMarket, type Tab } from "./market";
import { accountUrl, LoanPicture, OutLink, Press, TabLink, txUrl, waitingText } from "./parts";
import { Back } from "./tabs/Back";
import { Borrow } from "./tabs/Borrow";
import { Issuer } from "./tabs/Issuer";
import { Lend } from "./tabs/Lend";
import { Positions } from "./tabs/Positions";
import { backStage, borrowStage, dollars, issuerLoans, shareCount } from "./view";

const SCREENS: Record<Exclude<Tab, "drill">, { title: string; intro: string | null; Screen: ComponentType }> = {
  borrow: { title: text.BORROW_TITLE, intro: text.BORROW_INTRO, Screen: Borrow },
  lend: { title: text.lend.title, intro: text.lend.intro, Screen: Lend },
  back: { title: text.back.title, intro: text.back.intro, Screen: Back },
  issuer: { title: text.issuer.title, intro: text.issuer.intro, Screen: Issuer },
  positions: { title: text.positions.title, intro: null, Screen: Positions },
};

const FIVE: readonly Tab[] = ["borrow", "lend", "back", "issuer", "positions"];
const SIX: readonly Tab[] = [...FIVE, "drill"];

function Tabs({ tabs }: { tabs: readonly Tab[] }) {
  const { tab, hrefOf, goTo } = useMarket();
  return (
    <nav className="app-tabs" aria-label="App" data-count={tabs.length}>
      {tabs.map((name) => (
        <a
          key={name}
          href={hrefOf(name)}
          aria-current={name === tab ? "page" : undefined}
          onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
            event.preventDefault();
            goTo(name);
          }}
        >
          <Icon name={name} />
          <span className="app-tab-long">{text.TABS[name].label}</span>
          <span className="app-tab-short" aria-hidden="true">
            {text.TABS[name].short}
          </span>
        </a>
      ))}
    </nav>
  );
}

/** A balance, with what the last step did to it shown beside it for a moment. */
function Balance({ label, raw, show }: { label: string; raw: bigint; show: (raw: bigint) => string }) {
  const last = useRef(raw);
  const [change, setChange] = useState<bigint | null>(null);
  useEffect(() => {
    if (raw === last.current) return;
    const difference = raw - last.current;
    last.current = raw;
    setChange(difference);
    const timer = setTimeout(() => setChange(null), 9_000);
    return () => clearTimeout(timer);
  }, [raw]);
  const shown = change === null ? "" : show(change < 0n ? -change : change);
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {show(raw)}
        {change !== null && /[1-9]/.test(shown) ? (
          <span className="app-change" data-tone={change > 0n ? "good" : "plain"}>
            {change > 0n ? "+" : "−"}
            {shown}
          </span>
        ) : null}
      </dd>
    </div>
  );
}

function AccountBar() {
  const { chain, run, snapshot, forget } = useMarket();
  const [sure, setSure] = useState(false);
  const [copied, setCopied] = useState(false);
  const account = snapshot.account!;
  const wallet = chain.kind === "freighter";
  const low = account.cash < snapshot.limits.faucet || account.shares < snapshot.limits.faucet;
  return (
    <section className="app-account" aria-label={text.ACCOUNT}>
      <dl>
        <Balance label={text.TEST_DOLLARS} raw={account.cash} show={dollars} />
        <Balance label={text.TEST_SHARES} raw={account.shares} show={shareCount} />
        <Balance label={text.LENT} raw={account.lent} show={dollars} />
      </dl>
      <div className="app-account-actions">
        {low ? (
          <Press id="faucet" kind="small" onPress={() => void run("faucet", () => chain.faucet(), text.GOT_MONEY)}>
            {account.cash === 0n && account.shares === 0n ? text.GET_TEST_MONEY : text.TOP_UP}
          </Press>
        ) : null}
        <details>
          <summary>
            {text.ACCOUNT} <span className="app-mono">{`${account.address.slice(0, 4)}…${account.address.slice(-4)}`}</span>
          </summary>
          <div className="app-account-more">
            <p className="app-mono app-address">{account.address}</p>
            <p>
              <button
                type="button"
                className="app-press app-press-small"
                onClick={() => void navigator.clipboard.writeText(account.address).then(() => setCopied(true))}
              >
                {copied ? text.ask.copied : text.COPY_ADDRESS}
              </button>{" "}
              <OutLink href={accountUrl(account.address)}>{text.OPEN_IN_EXPLORER}</OutLink>
            </p>
            <p>{wallet ? text.FREIGHTER_NOTE : text.TEST_ACCOUNT_NOTE}</p>
            {wallet ? (
              <button type="button" className="app-press app-press-link" onClick={forget}>
                {text.DISCONNECT}
              </button>
            ) : sure ? (
              <div className="app-sure" role="group" aria-label={text.FORGET_TEST}>
                <p>{text.FORGET_TEST_SURE}</p>
                <button type="button" className="app-press app-press-small" onClick={forget}>
                  {text.FORGET_YES}
                </button>{" "}
                <button type="button" className="app-press app-press-small" onClick={() => setSure(false)}>
                  {text.FORGET_NO}
                </button>
              </div>
            ) : (
              <button type="button" className="app-press app-press-link" onClick={() => setSure(true)}>
                {text.FORGET_TEST}
              </button>
            )}
          </div>
        </details>
      </div>
    </section>
  );
}

const UNIT = 10_000_000n;

/** The loan the form starts with, after a freeze. */
const EXAMPLE: Loan = {
  escrow: "",
  quote: null,
  borrower: "",
  backer: "",
  shares: 1_000n * UNIT,
  loan: 800n * UNIT,
  reserve: 1_000n * UNIT,
  fee: 0n,
  maturity: 0,
  drawBy: 0,
  state: "open",
  ending: null,
  shareState: "frozen",
  debt: 800n * UNIT,
  paid: null,
  borrowerShares: 0n,
  backerCash: 0n,
  backerShares: 0n,
};

function Welcome() {
  const { start, connect } = useMarket();
  return (
    <header className="app-hero">
      <div>
        <h1>{text.HEADING}</h1>
        <p>{text.LEAD}</p>
        <div className="app-actions">
          <Press id="start" kind="main" onPress={start}>
            {text.START}
          </Press>
          <Press id="connect" kind="link" onPress={connect}>
            {text.USE_FREIGHTER}
          </Press>
        </div>
        <p className="app-small">{text.START_NOTE}</p>
      </div>
      <figure className="app-example">
        <figcaption>
          <strong>{text.example.title}</strong>
          <span>{text.example.text}</span>
        </figcaption>
        <LoanPicture loan={EXAMPLE} backer={text.end.buyer.toLowerCase()} />
      </figure>
    </header>
  );
}

function NoticeBox() {
  const { notice, dismiss } = useMarket();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!notice || !box.current) return;
    box.current.focus({ preventScroll: true });
    // The balances above it changed too, so show them together.
    window.scrollTo({ top: 0 });
  }, [notice]);
  if (!notice) return null;
  return (
    <div ref={box} className="app-notice" data-tone={notice.tone} tabIndex={-1}>
      <div>
        <p>
          {notice.tone === "good" ? <Icon name="check" size={20} /> : null}
          {notice.text}
        </p>
        {notice.detail ? (
          <details>
            <summary>{text.WHAT_IT_SAID}</summary>
            <p className="app-mono">{notice.detail}</p>
          </details>
        ) : null}
        {notice.hash ? <OutLink href={txUrl(notice.hash)}>{text.done.link}</OutLink> : null}
      </div>
      <button type="button" className="app-press app-press-link" onClick={dismiss}>
        {text.DISMISS}
      </button>
    </div>
  );
}

function Page({ tabs, drill, stale, retry }: { tabs: readonly Tab[]; drill: ReactNode; stale: boolean; retry: () => void }) {
  const { signedIn, tab, busy, notice, chain, viewer, snapshot, putAway } = useMarket();
  const open = snapshot.recent.filter((loan) => loan.state === "open").length;
  // Once there is a loan to look at, it takes the place of the tab's own title.
  const underWay =
    tab === "borrow"
      ? borrowStage(snapshot, putAway)
      : tab === "back"
        ? backStage(snapshot, putAway)
        : null;
  const hasLoan =
    (underWay !== null && (underWay.live.length > 0 || underWay.last !== null)) ||
    (tab === "issuer" && issuerLoans(snapshot).length > 0);
  const { title, intro, Screen } =
    tab === "drill" ? { ...text.drill, Screen: () => drill } : SCREENS[tab];
  const Heading = signedIn ? "h1" : "h2";
  return (
    <main id="content" tabIndex={-1} className="app">
      <p className="app-said" role="status">
        {busy ? waitingText(busy, chain.kind === "freighter") : (notice?.text ?? "")}
      </p>
      {stale ? (
        <p className="app-note" data-tone="warn">
          {text.READ_FAILED}{" "}
          <button type="button" className="app-press app-press-link" onClick={retry}>
            {text.RETRY}
          </button>
        </p>
      ) : null}
      {signedIn ? <AccountBar key={viewer.me} /> : <Welcome />}
      <Tabs tabs={tabs} />
      <NoticeBox />
      <div className="app-screen" key={tab}>
        <div className={hasLoan ? "app-said" : "app-title"}>
          <Heading>{title}</Heading>
          {intro ? <p>{intro}</p> : null}
        </div>
        <Screen />
      </div>
      <p className="app-foot">
        {text.FOOT} {text.rightNow(open, snapshot.asks.length)}{" "}
        {tab === "positions" ? null : <TabLink to="positions">{text.TABS.positions.label}</TabLink>}
      </p>
    </main>
  );
}

export function PracticeApp({
  chain,
  initial,
  drill = null,
}: {
  chain: AppChain;
  /** A state to draw at once, for tests. */
  initial?: Snapshot;
  /** The auction drill's own screen, once its market exists. */
  drill?: ReactNode;
}) {
  const tabs = drill ? SIX : FIVE;
  return (
    <MarketProvider
      chain={chain}
      tabs={tabs}
      initial={initial}
      loading={(failed, retry) => (
        <main id="content" tabIndex={-1} className="app app-loading" aria-busy={!failed}>
          <h1>{text.HEADING}</h1>
          <p>{text.LEAD}</p>
          <p role="status">{failed ? text.READ_NEVER : text.READING}</p>
          {failed ? (
            <button type="button" className="app-press app-press-plain" onClick={retry}>
              {text.RETRY}
            </button>
          ) : null}
        </main>
      )}
    >
      {({ stale, retry }) => <Page tabs={tabs} drill={drill} stale={stale} retry={retry} />}
    </MarketProvider>
  );
}
