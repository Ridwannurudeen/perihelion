import { useState } from "react";
import { DIRECT_LOAN_PERCENT, PAID_EXAMPLE } from "../lib/paid-example";
import { REAL_ASSETS } from "../lib/real-assets";
import { sellOrBorrow } from "../lib/sell-or-borrow";

const money = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function AssetCheck({ fileUrl }: { fileUrl: (file: string) => string | null }) {
  const [code, setCode] = useState(REAL_ASSETS[0]!.code);
  const asset = REAL_ASSETS.find((one) => one.code === code)!;
  return (
    <div className="asset-check">
      <div className="asset-picks" role="group" aria-label="Pick a real asset">
        {REAL_ASSETS.map((one) => (
          <button
            key={one.code}
            type="button"
                       aria-pressed={one.code === code}
            onClick={() => setCode(one.code)}
          >
            {one.code}
          </button>
        ))}
      </div>
      <div className="asset-answer">
        <p className="asset-name">
          {asset.code}, {asset.name}
        </p>
        <h3 aria-live="polite">{asset.verdict}</h3>
        <p>{asset.why}</p>
        <dl>
          <dt>Cashing out</dt>
          <dd>
            {asset.cashOut}
            {asset.sources.map((source, index) => (
              <span key={source.url}>
                {index === 0 ? " " : ", "}
                <a href={source.url}>{source.label}</a>
              </span>
            ))}
          </dd>
          <dt>Issuer&apos;s powers</dt>
          <dd>{asset.controls}</dd>
          <dt>Who holds it</dt>
          <dd>{asset.holders}</dd>
          <dt>What stands in the way</dt>
          <dd>
            <ul>
              {asset.blockers.map((blocker) => (
                <li key={blocker}>{blocker}</li>
              ))}
            </ul>
          </dd>
          {asset.issuer ? (
            <>
              <dt>Check it</dt>
              <dd>
                <a href={`https://stellar.expert/explorer/public/asset/${asset.code}-${asset.issuer}`}>
                  Live record
                </a>
                {asset.files.map((file) => {
                  const url = fileUrl(file);
                  return url ? (
                    <span key={file}>
                      , <a href={url}>{file.startsWith("holder") ? "our holder scan" : "our sale check"}</a>
                    </span>
                  ) : null;
                })}
              </dd>
            </>
          ) : null}
        </dl>
      </div>
    </div>
  );
}

const ANSWERS = {
  sell: "Sell. It costs less than this loan.",
  borrow: "On cost alone, a loan comes out ahead.",
  wait: "Wait. Your cash arrives today.",
} as const;

export function SellOrBorrow() {
  const [dollars, setDollars] = useState("850");
  const [days, setDays] = useState("30");
  const [canSell, setCanSell] = useState(false);
  const [loss, setLoss] = useState("0");
  const amount = Number(dollars);
  const wait = Number(days);
  const lost = Number(loss);
  const valid =
    dollars !== "" && amount > 0 && amount <= 1e9 &&
    days !== "" && Number.isInteger(wait) && wait >= 0 && wait <= 365 &&
    (!canSell || (loss !== "" && lost >= 0 && lost < 100));
  const choice = valid ? sellOrBorrow(amount, wait, canSell ? lost : null) : null;
  return (
    <div className="asset-check">
      <div className="sell-form">
        <label>
          Dollars you need now
          <input type="number" inputMode="decimal" min="1" value={dollars} onChange={(event) => setDollars(event.target.value)} />
        </label>
        <label>
          Days until you would have the cash anyway
          <input type="number" inputMode="numeric" min="0" max="365" value={days} onChange={(event) => setDays(event.target.value)} />
        </label>
        <label className="sell-tick">
          <input type="checkbox" checked={canSell} onChange={(event) => setCanSell(event.target.checked)} />
          I can sell today
        </label>
        {canSell ? (
          <label>
            Percent lost by selling today
            <input type="number" inputMode="decimal" min="0" max="100" step="0.1" value={loss} onChange={(event) => setLoss(event.target.value)} />
          </label>
        ) : null}
      </div>
      <div className="asset-answer">
        {choice ? (
          <>
            <h3 aria-live="polite">{ANSWERS[choice.answer]}</h3>
            <p>
              {choice.sellCost === null
                ? "You cannot sell. "
                : `Selling costs about ${money(choice.sellCost)} USDC. `}
              Borrowing costs about {money(choice.borrowCost)} USDC.
            </p>
            {choice.answer === "borrow" ? (
              <p>
                You cannot take one yet: Perihelion runs only on testnet. It would also be a risk: if you do not repay, or the share price falls by about 0.6%, you can lose
                the shares.
              </p>
            ) : null}
          </>
        ) : (
          <p>Enter an amount, up to 365 whole days, and a loss from 0 to under 100.</p>
        )}
        <p>
          Our example terms, not market prices: {DIRECT_LOAN_PERCENT}% a year to the lender, and{" "}
          {PAID_EXAMPLE.rate} a year to the buyer on {PAID_EXAMPLE.reserve} USDC for every{" "}
          {PAID_EXAMPLE.loan} borrowed. Income the shares would earn, and tax, are left out.
        </p>
      </div>
    </div>
  );
}
