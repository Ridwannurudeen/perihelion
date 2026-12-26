/** The auction drill: one test loan, one thing that goes wrong with its price, three steps to the end. */

import { useEffect, useMemo, useRef } from "react";
import type { Loan } from "../chain-types";
import * as app from "../copy";
import { Icon } from "../icons";
import { MarketProvider, useMarket, type Tab } from "../market";
import { LoanMap, LoanPress, OutLink, Press, StillOnItsWay, txUrl } from "../parts";
import { dollars } from "../view";
import type { DrillChain, DrillSnapshot, Path } from "./chain";
import * as text from "./copy";
import "./drill.css";
import { drillView, planOf, type DrillStep, type DrillView } from "./view";

const TABS: readonly Tab[] = ["borrow", "drill"];
const PATHS: readonly Path[] = ["falls", "stops"];

function useDrill() {
  const market = useMarket();
  // Both only ever come from the provider below, which is given a drill chain.
  return { ...market, chain: market.chain as DrillChain, snapshot: market.snapshot as DrillSnapshot };
}

function OpenLoan({ again = false, kind = "main" }: { again?: boolean; kind?: "main" | "plain" }) {
  const { chain, run, snapshot } = useDrill();
  return (
    <Press
      id="open-test-loan"
      kind={kind}
      onPress={() =>
        void run("open-test-loan", () => chain.openTestLoan(snapshot.account!.shares), text.open.done)
      }
    >
      {again ? text.open.again : text.open.button}
    </Press>
  );
}

function StepRow({ step, path, loan, main }: { step: DrillStep; path: Path; loan: Loan | null; main: boolean }) {
  const { chain, run } = useDrill();
  const send = (target: Loan) => {
    const { after } = text.paths[path][step.id];
    const said = typeof after === "string" ? after : step.button;
    void run(
      `${step.id}:${path}`,
      () =>
        step.id === "move"
          ? chain.move(target, path)
          : step.id === "auction"
            ? chain.auction(target, path)
            : chain.closeDrilled(target),
      said,
    );
  };
  return (
    <li data-state={step.state} aria-current={step.state === "next" ? "step" : undefined} tabIndex={-1}>
      <span className="drill-mark" aria-hidden="true">
        {step.state === "done" ? <Icon name="check" size={18} /> : null}
      </span>
      <div>
        {step.state === "next" && loan ? (
          <>
            <p>{step.say}</p>
            <Press id={`${step.id}:${path}`} kind={main ? "main" : "plain"} onPress={() => send(loan)}>
              {step.button}
            </Press>
          </>
        ) : (
          <>
            <h3>{step.button}</h3>
            <p>
              {step.say} {step.hash ? <OutLink href={txUrl(step.hash)}>{app.done.link}</OutLink> : null}
            </p>
          </>
        )}
      </div>
    </li>
  );
}

function PathCard({ path, steps, loan, note, main }: { path: Path; steps: DrillStep[]; loan: Loan | null; note?: string | null; main: boolean }) {
  const words = text.paths[path];
  return (
    <section className="app-card drill-card" aria-labelledby={`drill-${path}`}>
      <h2 id={`drill-${path}`}>{words.title}</h2>
      <p className="drill-real">{words.real}</p>
      <ol className="drill-steps">
        {steps.map((step) => (
          <StepRow key={step.id} step={step} path={path} loan={loan} main={main} />
        ))}
      </ol>
      {note ? <p className="app-small">{note}</p> : null}
    </section>
  );
}

function Failure() {
  const { notice, dismiss } = useDrill();
  const box = useRef<HTMLDivElement>(null);
  const failed = notice !== null && notice.tone !== "good";
  useEffect(() => {
    if (failed) box.current?.focus();
  }, [failed, notice]);
  if (!failed) return null;
  return (
    <div ref={box} className="app-notice" data-tone={notice.tone} tabIndex={-1}>
      <div>
        <p>
          <span>
            {notice.text} {notice.hash ? <OutLink href={txUrl(notice.hash)}>{app.done.link}</OutLink> : null}
          </span>
        </p>
        {notice.detail ? (
          <details>
            <summary>{app.WHAT_IT_SAID}</summary>
            <p className="app-mono">{notice.detail}</p>
          </details>
        ) : null}
      </div>
      <button type="button" className="app-dismiss" aria-label={app.DISMISS} onClick={dismiss}>
        <Icon name="cross" size={20} />
      </button>
    </div>
  );
}

function Others({ view }: { view: DrillView }) {
  const { chain, run } = useDrill();
  return (
    <>
      {view.path && view.still > 0 ? <p className="app-small">{text.others.still(view.still)}</p> : null}
      {view.auctions.length > 0 ? (
        <section className="app-side" aria-labelledby="drill-others">
          <h2 id="drill-others">{text.others.title}</h2>
          <p>{text.others.text}</p>
          <ul className="drill-others">
            {view.auctions.slice(0, 5).map((loan) => (
              <li key={loan.escrow}>
                <span>{text.others.row(dollars(loan.loan))}</span>
                <Press
                  id={`other:${loan.escrow}`}
                  kind="small"
                  onPress={() => void run(`other:${loan.escrow}`, () => chain.closeDrilled(loan), text.others.done)}
                >
                  {text.others.button}
                </Press>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function DrillPage({ stale, retry, onSaid }: { stale: boolean; retry: () => void; onSaid: () => void }) {
  const { snapshot, history, viewer, notice } = useDrill();
  const view = drillView(snapshot, history ?? null);
  const { loan, path, steps, closed, note } = view;
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!notice) return;
    // What the app said before belongs to its other market.
    onSaid();
    // The pressed button is gone, so go on from the step that took its place.
    if (notice.tone === "good")
      page.current?.querySelector<HTMLElement>(".drill-steps > [aria-current], .drill-steps > :last-child")?.focus();
  }, [notice]);
  const said = notice?.tone === "good" ? notice : null;
  // The steps carry their own words. Only what happened elsewhere is said here.
  const elsewhere = said && [text.others.done, app.done.collectShares, app.PENDING_DONE].includes(said.text) ? said : null;
  return (
    <div ref={page} className="app-stack drill">
      <p className="app-said" role="status">
        {notice?.text ?? ""}
      </p>
      {stale || snapshot.stale ? (
        <p className="app-note" data-tone="warn">
          {stale ? app.READ_FAILED : app.PART_STALE}{" "}
          <button type="button" className="app-press app-press-link" onClick={retry}>
            {app.RETRY}
          </button>
        </p>
      ) : null}
      <Failure />
      <StillOnItsWay />
      {elsewhere ? (
        <p className="app-note">
          {elsewhere.text} {elsewhere.hash ? <OutLink href={txUrl(elsewhere.hash)}>{app.done.link}</OutLink> : null}
        </p>
      ) : null}
      {loan === null ? (
        <>
          <section className="app-card">
            <h2>{text.open.title}</h2>
            <p>{text.open.text}</p>
            <div className="app-actions">
              <OpenLoan />
            </div>
          </section>
          <Plans loan={null} />
        </>
      ) : path === null ? (
        closed ? (
          <section className="app-card">
            <p>{note}</p>
            <div className="app-actions">
              <OpenLoan again />
            </div>
          </section>
        ) : (
          <>
            <div className="drill-choose">
              <h2>{text.choose.title}</h2>
              <p>{text.choose.text}</p>
            </div>
            <Plans loan={loan} />
          </>
        )
      ) : (
        <div className="app-pair">
          <div>
            <PathCard path={path} steps={steps} loan={loan} note={note} main />
            <div className="app-actions">
              {closed && loan.borrowerShares > 0n ? (
                <LoanPress loan={loan} kind="plain" button={{ action: "collectShares", label: app.act.collectShares }} />
              ) : null}
              <OpenLoan again kind={closed ? "main" : "plain"} />
            </div>
          </div>
          {/* The map says the shares can be sold, which is not so while there is no price. */}
          {path === "falls" || closed ? <LoanMap loan={loan} viewer={viewer} /> : null}
        </div>
      )}
      <p className="app-small">{text.feed}</p>
      <Others view={view} />
    </div>
  );
}

/** Both paths side by side, while nothing has gone wrong yet. */
function Plans({ loan }: { loan: Loan | null }) {
  return (
    <div className="drill-plans">
      {PATHS.map((path) => (
        <PathCard key={path} path={path} steps={planOf(path)} loan={loan} main={path === "falls"} />
      ))}
    </div>
  );
}

export default function Drill({ connect }: { connect: () => DrillChain }) {
  const { signedIn, viewer, dismiss } = useMarket();
  const { me } = viewer;
  // A new account needs a client that signs with it.
  const chain = useMemo(connect, [connect, me]);
  return (
    <div className="app-stack">
      {signedIn ? (
        <MarketProvider
          key={me}
          chain={chain}
          tabs={TABS}
          loading={(failed, retry) => (
            <div aria-busy={!failed}>
              <p role="status">{failed ? app.READ_NEVER : app.READING}</p>
              {failed ? (
                <button type="button" className="app-press app-press-plain" onClick={retry}>
                  {app.RETRY}
                </button>
              ) : null}
            </div>
          )}
        >
          {(state) => <DrillPage {...state} onSaid={dismiss} />}
        </MarketProvider>
      ) : (
        <div className="drill-plans">
          {PATHS.map((path) => (
            <section className="app-card drill-card" key={path} aria-labelledby={`plan-${path}`}>
              <h2 id={`plan-${path}`}>{text.paths[path].title}</h2>
              <p>{text.paths[path].real}</p>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
