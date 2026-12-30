/** The practice app at /app: test money, five things to do with it, one step at a time. */

import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import type { AppChain, Loan, Snapshot } from "./chain-types";
import { FREIGHTER_INSTALL_URL } from "../lib/wallet";
import * as text from "./copy";
import { Icon } from "./icons";
import { MarketProvider, scrollToBalances, useMarket, type Tab } from "./market";
import { accountUrl, CopyButton, LoanMap, OutLink, Press, StillOnItsWay, TabLink, txUrl, waitingText } from "./parts";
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

/** A balance, with what the last step did to it under it until the next one. */
function Balance({
  label,
  raw,
  show,
  spare = false,
}: {
  label: string;
  raw: bigint;
  show: (raw: bigint) => string;
  /** Leave it out while it is zero and nothing has just happened to it. */
  spare?: boolean;
}) {
  const { busy, tab } = useMarket();
  const last = useRef(raw);
  const [change, setChange] = useState(0n);
  const step = busy?.key;
  useEffect(() => {
    if (step) setChange(0n);
  }, [step]);
  useEffect(() => setChange(0n), [tab]);
  useEffect(() => {
    const difference = raw - last.current;
    last.current = raw;
    if (difference !== 0n) setChange(difference);
  }, [raw]);
  if (spare && raw === 0n && change === 0n) return null;
  const size = show(change < 0n ? -change : change);
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {show(raw)}
        <span className="app-change" data-tone={change > 0n ? "good" : "plain"}>
          {/[1-9]/.test(size) ? `${change > 0n ? "+" : "\u2212"}${size}` : null}
        </span>
      </dd>
    </div>
  );
}

/** The test account's secret key: a button until it is pressed, and nothing of the key is on the page before. */
export function SecretKey({ secret, onShow, onHide }: { secret: string | null; onShow(): void; onHide(): void }) {
  return secret === null ? (
    <button type="button" className="app-press app-press-link" onClick={onShow}>
      {text.SHOW_KEY}
    </button>
  ) : (
    <div className="app-sure" role="group" aria-label={text.KEY_LABEL}>
      <p className="app-note" data-tone="warn">
        {text.KEY_WARNING}
      </p>
      <p className="app-mono app-address">{secret}</p>
      <CopyButton what={secret} kind="small">
        {text.COPY_KEY}
      </CopyButton>{" "}
      <button type="button" className="app-press app-press-small" onClick={onHide}>
        {text.HIDE_KEY}
      </button>
    </div>
  );
}

function AccountBar() {
  const { chain, run, snapshot, forget } = useMarket();
  const [sure, setSure] = useState(false);
  const [shown, setShown] = useState(false);
  const account = snapshot.account!;
  const wallet = chain.kind === "freighter";
  const topUp = () => void run("faucet", () => chain.faucet(), text.GOT_MONEY);
  const low = account.cash < snapshot.limits.faucet || account.shares < snapshot.limits.faucet;
  return (
    <section className="app-account" aria-label={text.ACCOUNT}>
      <dl>
        <Balance label={text.TEST_DOLLARS} raw={account.cash} show={dollars} />
        <Balance label={text.TEST_SHARES} raw={account.shares} show={shareCount} />
        <Balance label={text.LENT} raw={account.lent} show={dollars} spare />
      </dl>
      {account.cash === 0n && account.shares === 0n ? (
        <Press id="faucet" kind="small" onPress={topUp}>
          {text.GET_TEST_MONEY}
        </Press>
      ) : null}
      <details>
        <summary>
          {text.ACCOUNT}{" "}
          <span className="app-mono">{`${account.address.slice(0, 4)}\u2026${account.address.slice(-4)}`}</span>
        </summary>
        <div className="app-account-more">
            <p className="app-mono app-address">{account.address}</p>
            <div className="app-links">
              {low ? (
                <Press id="top-up" kind="small" onPress={topUp}>
                  {text.TOP_UP}
                </Press>
              ) : null}
              <CopyButton what={account.address} kind="small">
                {text.COPY_ADDRESS}
              </CopyButton>
              <OutLink href={accountUrl(account.address)}>{text.OPEN_IN_EXPLORER}</OutLink>
            </div>
            <p>{wallet ? text.FREIGHTER_NOTE : text.TEST_ACCOUNT_NOTE}</p>
            {wallet ? (
              <button type="button" className="app-press app-press-link" onClick={forget}>
                {text.DISCONNECT}
              </button>
            ) : (
              <>
                <SecretKey secret={shown ? chain.testKey() : null} onShow={() => setShown(true)} onHide={() => setShown(false)} />
                {sure ? (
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
              </>
            )}
        </div>
      </details>
    </section>
  );
}

const UNIT = 10_000_000n;

/** The loan the form starts with, after the fund takes the shares back. */
const EXAMPLE: Loan = {
  escrow: "",
  quote: null,
  borrower: "you",
  backer: "program",
  shares: 1_000n * UNIT,
  loan: 800n * UNIT,
  reserve: 1_000n * UNIT,
  fee: 1_643_836n,
  maturity: 0,
  drawBy: 0,
  state: "open",
  ending: null,
  shareState: "taken-back",
  debt: 800n * UNIT,
  paid: null,
  closerFee: 0n,
  borrowerShares: 0n,
  backerCash: 0n,
  inPool: 0n,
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
        <figcaption>{text.EXAMPLE_CAPTION}</figcaption>
        <LoanMap loan={EXAMPLE} viewer={{ me: "you", program: "program", now: 0, working: false }} />
      </figure>
    </header>
  );
}

function NoticeBox() {
  const { notice, dismiss, signedIn } = useMarket();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!notice || !box.current) return;
    box.current.focus({ preventScroll: true });
    // Without an account the long intro is above the message, not the balances.
    if (signedIn) scrollToBalances();
    else box.current.scrollIntoView({ block: "center" });
  }, [notice]);
  if (!notice) return null;
  return (
    <div ref={box} className="app-notice" data-tone={notice.tone} tabIndex={-1}>
      <div>
        <p>
          {notice.tone === "good" ? <Icon name="check" size={20} /> : null}
          <span>
            {notice.text} {notice.hash ? <OutLink href={txUrl(notice.hash)}>{text.done.link}</OutLink> : null}
            {notice.install ? <OutLink href={FREIGHTER_INSTALL_URL}>{text.INSTALL_WALLET}</OutLink> : null}
          </span>
        </p>
        {notice.detail ? (
          <details>
            <summary>{text.WHAT_IT_SAID}</summary>
            <p className="app-mono">{notice.detail}</p>
          </details>
        ) : null}
      </div>
      <button type="button" className="app-dismiss" aria-label={text.DISMISS} onClick={dismiss}>
        <Icon name="cross" size={20} />
      </button>
    </div>
  );
}

/** Says at the top of /app?market=working that this is the separate working-cash test. */
export function WorkingNote() {
  return (
    <section className="app-note app-working" data-tone="warn" aria-label={text.working.title}>
      <h2>{text.working.title}</h2>
      <p>{text.working.lead}</p>
      <p>{text.working.risk}</p>
      <p>
        <a href={text.working.back.href}>{text.working.back.text}</a>
      </p>
    </section>
  );
}

function Page({
  tabs,
  drill,
  working,
  stale,
  reading,
  retry,
}: {
  tabs: readonly Tab[];
  drill: ReactNode;
  working: boolean;
  stale: boolean;
  reading: boolean;
  retry: () => void;
}) {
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
    (tab === "issuer" && issuerLoans(snapshot, putAway).length > 0);
  // The drill is one element from the start: a component made here would start over on every tick.
  const shown = tab === "drill" ? null : SCREENS[tab];
  const { title, intro } = shown ?? text.drill;
  const Heading = signedIn ? "h1" : "h2";
  return (
    <main id="content" tabIndex={-1} className="app">
      <p className="app-said" role="status">
        {busy ? waitingText(busy, chain.kind === "freighter") : (notice?.text ?? "")}
      </p>
      {stale || snapshot.stale ? (
        <p className="app-note" data-tone="warn">
          {reading ? text.READ_NEVER : stale ? text.READ_FAILED : text.PART_STALE}{" "}
          <button type="button" className="app-press app-press-link" onClick={retry}>
            {text.RETRY}
          </button>
        </p>
      ) : null}
      {working ? <WorkingNote /> : null}
      {signedIn ? <AccountBar key={viewer.me} /> : <Welcome />}
      <Tabs tabs={tabs} />
      <NoticeBox />
      {tab === "drill" ? null : <StillOnItsWay />}
      <div className="app-screen" key={tab}>
        <div className={hasLoan ? "app-said" : "app-title"}>
          <Heading>{title}</Heading>
          {intro ? <p>{intro}</p> : null}
        </div>
        {shown ? <shown.Screen /> : drill}
      </div>
      <p className="app-foot">
        {text.FOOT} {reading ? `${text.READING}.` : text.rightNow(open, snapshot.asks.length)}{" "}
        {tab === "positions" ? null : <TabLink to="positions">{text.TABS.positions.label}</TabLink>}
      </p>
    </main>
  );
}

export function PracticeApp({
  chain,
  initial,
  drill = null,
  working = false,
}: {
  chain: AppChain;
  /** A state to draw at once, for tests. */
  initial?: Snapshot;
  /** The auction drill's own screen, once its market exists. */
  drill?: ReactNode;
  /** The chain is the working-cash test market, shown as a page of its own. */
  working?: boolean;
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
      {({ stale, reading, retry }) => (
        <Page tabs={tabs} drill={drill} working={working} stale={stale} reading={reading} retry={retry} />
      )}
    </MarketProvider>
  );
}
