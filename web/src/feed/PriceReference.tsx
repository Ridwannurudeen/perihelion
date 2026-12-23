/**
 * Reference price panel for the page. It reads the price on mount and never
 * renders a saved or previous price as live. A failed or pending read shows a
 * plain message with no price.
 */

import { useEffect, useState } from "react";
import {
  formatPriceDisplay,
  readUspcReference,
  type ReferencePriceState,
} from "./reference";

export type ReferencePriceLoader = (
  signal: AbortSignal,
) => Promise<ReferencePriceState>;

const defaultLoader: ReferencePriceLoader = (signal) =>
  readUspcReference({ signal });

export function PriceReferencePanel({
  state,
}: {
  state: ReferencePriceState;
}) {
  if (state.status === "loading") {
    return (
      <section className="price-reference" aria-label="USPC reference price">
        <h2>USPC NAV reference price</h2>
        <p className="price-reference-message">
          Reading the USPC NAV from Chainlink on Stellar testnet.
        </p>
        <p className="price-reference-note">
          This is a reference price only. It is not the price our loans use.
        </p>
      </section>
    );
  }
  if (state.status === "unavailable") {
    return (
      <section className="price-reference" aria-label="USPC reference price">
        <h2>USPC NAV reference price</h2>
        <p className="price-reference-message">{state.message}</p>
        <p className="price-reference-note">
          This is a reference price only. It is not the price our loans use.
        </p>
      </section>
    );
  }
  return (
    <section className="price-reference" aria-label="USPC reference price">
      <h2>USPC NAV reference price</h2>
      <p className="price-reference-value">
        ${formatPriceDisplay(state.price)} USD
      </p>
      <dl className="price-reference-details">
        <div>
          <dt>Age</dt>
          <dd>{state.ageLabel}</dd>
        </div>
        <div>
          <dt>Source</dt>
          <dd>{state.source} on Stellar testnet</dd>
        </div>
        <div>
          <dt>Contract</dt>
          <dd>
            <code>{state.sourceContract}</code>
          </dd>
        </div>
      </dl>
      {state.fresh ? (
        <p className="price-reference-note">
          Read live from Stellar testnet by simulation. This is a reference
          price only. Test share. Its price is copied from USPC, a different
          fund, through one Chainlink source. It is not the price our loans use.
        </p>
      ) : (
        <>
          <p className="price-reference-warning">
            This price is older than 24 hours. The guarded feed would refuse it.
          </p>
          <p className="price-reference-note">
            Shown as a stale reference only, not a live price. Test share. Its
            price is copied from USPC, a different fund, through one Chainlink
            source. It is not the price our loans use.
          </p>
        </>
      )}
    </section>
  );
}

export const REFRESH_INTERVAL_MS = 60_000;

export function PriceReference({
  loader = defaultLoader,
}: {
  loader?: ReferencePriceLoader;
}) {
  const [state, setState] = useState<ReferencePriceState>({
    status: "loading",
  });
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const load = () => {
      loader(controller.signal)
        .then((next) => {
          if (active) setState(next);
        })
        .catch(() => {
          if (active) {
            setState({
              status: "unavailable",
              message:
                "Stellar testnet did not answer, so no live price is shown.",
            });
          }
        });
    };
    setState({ status: "loading" });
    load();
    const timer = setInterval(load, REFRESH_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
      controller.abort();
    };
  }, [loader]);
  return <PriceReferencePanel state={state} />;
}
