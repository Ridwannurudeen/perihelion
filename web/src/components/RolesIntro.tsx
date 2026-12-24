import type { NetworkName } from "../lib/deployment";
import { sandboxPath } from "../lib/site-features";

/** What the role actions need, and what a new account can do at once. */
export function RolesIntro({
  network,
  networkLabel,
  sandbox,
  onStranger,
}: {
  network: NetworkName;
  networkLabel: string;
  sandbox: boolean;
  onStranger: () => void;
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
          New here?{" "}
          <a href="#role-console" onClick={onStranger}>
            Start as the Stranger
          </a>
          : make a key, add free test XLM and watch the chain refuse each try.
          To run a whole loan you also need test USDC, test shares and our
          issuer's approval, which a new account does not have.
          {sandbox ? (
            <>
              {" "}
              Or <a href={sandboxPath()}>play the issuer</a> in a loan that is
              set up for you.
            </>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
