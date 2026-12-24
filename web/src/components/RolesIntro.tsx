import type { NetworkName } from "../lib/deployment";

/** What the role actions need, and what a new account can do at once. */
export function RolesIntro({
  network,
  networkLabel,
  strangerTry,
}: {
  network: NetworkName;
  networkLabel: string;
  /** The stranger's button without a key is on this page. */
  strangerTry: boolean;
}) {
  return (
    <div className="console-roles-intro">
      <h2 id="console-roles-title">Act in a loan yourself</h2>
      <p>
        Pick a role and give it an account: a wallet or a throwaway key made in
        this browser. Everything uses test money on {networkLabel}.
      </p>
      {network === "testnet" ? (
        <p>
          {strangerTry ? (
            <>
              New here? <a href="#stranger-try">Start as the Stranger</a>: press
              one button and watch the live contracts refuse. No key needed.{" "}
            </>
          ) : null}
          To run a whole loan you need test USDC, test shares and our
          issuer's approval, which a new account does not have.
        </p>
      ) : null}
    </div>
  );
}
