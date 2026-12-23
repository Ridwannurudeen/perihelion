/**
 * Reference price panel for the page. It reads the price on mount and never
 * renders a saved or previous price as live. A failed or pending read shows a
 * plain message with no price.
 */

import { useEffect, useState } from "react";
import {
  formatPriceDisplay,
  readUspcReference,
  UNAVAILABLE_MESSAGE,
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
export const REQUEST_TIMEOUT_MS = 15_000;

export function PriceReference({
  loader = defaultLoader,
}: {
  loader?: ReferencePriceLoader;
}) {
  const [state, setState] = useState<ReferencePriceState>({
    status: "loading",
  });
  useEffect(() => {
    let active = true;
    let latestRequest = 0;
    let controller: AbortController | null = null;
    let requestTimeout: ReturnType<typeof setTimeout> | null = null;
    const load = () => {
      if (controller) controller.abort();
      if (requestTimeout !== null) clearTimeout(requestTimeout);
      const request = ++latestRequest;
      const next = new AbortController();
      controller = next;
      const timeout = setTimeout(() => {
        if (!active || request !== latestRequest) return;
        next.abort();
        setState({ status: "unavailable", message: UNAVAILABLE_MESSAGE });
      }, REQUEST_TIMEOUT_MS);
      requestTimeout = timeout;
      loader(next.signal)
        .then((result) => {
          if (!active || request !== latestRequest) return;
          clearTimeout(timeout);
          if (requestTimeout === timeout) requestTimeout = null;
          setState(result);
        })
        .catch(() => {
          if (!active || request !== latestRequest) return;
          clearTimeout(timeout);
          if (requestTimeout === timeout) requestTimeout = null;
          setState({ status: "unavailable", message: UNAVAILABLE_MESSAGE });
        });
    };
    setState({ status: "loading" });
    load();
    const timer = setInterval(load, REFRESH_INTERVAL_MS);
    return () => {
      active = false;
      clearInterval(timer);
      if (requestTimeout !== null) clearTimeout(requestTimeout);
      if (controller) controller.abort();
    };
  }, [loader]);
  return <PriceReferencePanel state={state} />;
}
