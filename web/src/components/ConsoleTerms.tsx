import { embeddedMarketFile } from "../lib/market-file";

/** The words the role actions use, explained before the first action. */
export function ConsoleTerms() {
  return (
    <dl className="console-terms">
      <div>
        <dt>Shares (GATED)</dt>
        <dd>Test fund shares. Only accounts the issuer approves can hold them.</dd>
      </div>
      <div>
        <dt>Loan receipt (NOTE)</dt>
        <dd>What Blend holds in place of the shares while a loan runs.</dd>
      </div>
      <div>
        <dt>Escrow</dt>
        <dd>The contract that keeps one loan's cash and shares.</dd>
      </div>
      <div>
        <dt>Cover</dt>
        <dd>
          The contract that opens loans. After an auction it swaps receipts for
          shares.
        </dd>
      </div>
      <div>
        <dt>Blend</dt>
        <dd>
          The lending pool that lends the USDC. Its code is not changed.
          {embeddedMarketFile() === "fresh.json"
            ? " We deployed this copy ourselves."
            : null}
        </dd>
      </div>
    </dl>
  );
}
