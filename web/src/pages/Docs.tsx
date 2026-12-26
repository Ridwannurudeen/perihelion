import { useEffect, useState, type ReactNode } from "react";
import { readContractPresence } from "../lib/contractPresence";
import {
  deploymentFileDisplay,
  embeddedMarketFile,
  type MarketFile,
} from "../lib/market-file";
import { drillHere, practiceAppHere } from "../lib/practice-app";

const CONTRACT_LABELS: Array<[string, string]> = [
  ["note", "NOTE"],
  ["pool", "Blend pool"],
  ["oracle", "Mock oracle"],
  ["gated", "GATED (testnet asset code TGATE)"],
  ["usdc", "USDC"],
  ["cover", "Cover"],
  ["governor", "Pool governor"],
  ["titleDesk", "Title desk"],
  ["titleProbe", "TPROBE"],
  ["titleCash", "TCASH"],
  ["factory", "Pool factory v2"],
  ["backstop", "Backstop v2"],
  ["comet", "Comet LP"],
  ["blnd", "BLND"],
];

const LOCAL_ACCOUNT_LABELS: Array<[string, string]> = [
  ["issuer", "TGATE issuer"],
  ["admin", "Pool and oracle admin"],
  ["titleAdmin", "Desk admin"],
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deploymentAddressRows(raw: unknown): Array<[string, string]> {
  if (!isRecord(raw)) return [];
  const contracts = isRecord(raw.contracts) ? raw.contracts : raw;
  const rows: Array<[string, string]> = [];
  const seen = new Set<string>();
  const push = (name: string, value: unknown, prefix: string) => {
    if (typeof value !== "string") return;
    const id = value.trim();
    if (!id.match(new RegExp(`^${prefix}[A-Z2-7]{55}$`))) return;
    if (seen.has(name)) return;
    seen.add(name);
    rows.push([name, id]);
  };
  for (const [key, label] of CONTRACT_LABELS) {
    push(label, contracts[key], "C");
  }
  for (const [key, label] of LOCAL_ACCOUNT_LABELS) {
    push(label, raw[key], "G");
  }
  const escrows = Array.isArray(raw.titleEscrows)
    ? raw.titleEscrows
    : [];
  for (const entry of escrows) {
    if (typeof entry === "string") {
      push("Title escrow", entry, "C");
    } else if (isRecord(entry)) {
      const label =
        typeof entry.label === "string" && entry.label.trim() !== ""
          ? entry.label.trim()
          : "title escrow";
      push(`Title escrow (${label})`, entry.escrow, "C");
    }
  }
  return rows;
}

export interface DeploymentAddressEntry {
  label: string;
  id: string;
  state: "live" | "planned" | "not checked";
}

interface DeployedState {
  cover: boolean;
  governor: boolean;
}

export function deploymentAddressEntries(
  raw: unknown,
  deployed?: DeployedState,
): DeploymentAddressEntry[] {
  return deploymentAddressRows(raw).map(([label, id]) => {
    const key =
      label === "Cover" ? "cover" : label === "Pool governor" ? "governor" : null;
    if (key === null) return { label, id, state: "live" };
    if (!deployed) return { label, id, state: "not checked" };
    return { label, id, state: deployed[key] ? "live" : "planned" };
  });
}

export default function Docs({
  rawDeployment,
  deployed,
  marketFile = embeddedMarketFile(),
  app = practiceAppHere,
  drill = drillHere,
}: {
  rawDeployment?: unknown;
  deployed?: DeployedState;
  marketFile?: MarketFile;
  app?: boolean;
  drill?: boolean;
}) {
  const [raw, setRaw] = useState<unknown>(
    rawDeployment === undefined ? null : rawDeployment,
  );
  const [loading, setLoading] = useState(rawDeployment === undefined);
  const [readError, setReadError] = useState<string | null>(null);
  const [liveDeployed, setLiveDeployed] = useState<DeployedState | undefined>(
    deployed,
  );

  useEffect(() => {
    if (rawDeployment !== undefined) return;
    let cancelled = false;
    fetch("/deployments/testnet.json", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`the deployment file returned ${response.status}`);
        }
        return (await response.json()) as unknown;
      })
      .then((value) => {
        if (cancelled) return;
        setRaw(value);
        setLoading(false);
        const record = isRecord(value) ? value : null;
        const contracts = record && isRecord(record.contracts) ? record.contracts : null;
        const cover = contracts && typeof contracts.cover === "string" ? contracts.cover : null;
        const governor =
          contracts && typeof contracts.governor === "string"
            ? contracts.governor
            : null;
        const rpcUrl =
          record && typeof record.rpcUrl === "string" && record.rpcUrl.trim() !== ""
            ? record.rpcUrl.trim()
            : "https://soroban-testnet.stellar.org";
        if (!cover) return;
        const ids = [cover, ...(governor ? [governor] : [])];
        void Promise.race([
          readContractPresence(rpcUrl, ids),
          new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), 15_000);
          }),
        ])
          .then((presence) => {
            if (cancelled || !presence) return;
            setLiveDeployed({
              cover: presence[cover] === true,
              governor: governor ? presence[governor] === true : false,
            });
          })
          .catch(() => {
            // The rows stay labelled "not checked" when the live read fails.
          });
      })
      .catch(() => {
        if (cancelled) return;
        setReadError(
          "The testnet deployment file could not be read, so no contract addresses are shown.",
        );
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [rawDeployment]);

  const rows = deploymentAddressEntries(raw, liveDeployed);

  let addressBody: ReactNode;
  if (loading) {
    addressBody = <p>Reading the deployment file…</p>;
  } else if (readError) {
    addressBody = <p>{readError}</p>;
  } else if (rows.length === 0) {
    addressBody = (
      <p>
        The deployment file has no contract addresses yet. No placeholder ids
        are shown.
      </p>
    );
  } else {
    addressBody = (
      <table>
        <thead>
          <tr>
            <th>Contract or account</th>
            <th>Address</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ label, id, state }) => (
            <tr key={`${label}-${id}`}>
              <th scope="row">{label}</th>
              <td>
                {state === "planned" ? (
                  <>
                    <code>{id}</code>{" "}
                    <span className="deployment-planned">
                      planned address, not deployed yet
                    </span>
                  </>
                ) : (
                  <>
                    <a
                      href={`https://stellar.expert/explorer/testnet/${id.startsWith("C") ? "contract" : "account"}/${id}`}
                    >
                      <code>{id}</code>
                    </a>
                    {state === "not checked" ? (
                      <span className="deployment-planned"> not checked</span>
                    ) : null}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <>
      <section id="architecture">
        <h2>Contract architecture</h2>
        <p>
          Each loan has its own Soroban escrow. The escrow holds GATED and posts
          a restricted receipt, NOTE, to an unmodified Blend v2 pool. One cover
          manages issuance and redemption across the market.
        </p>
        <table>
          <thead>
            <tr>
              <th>Contract</th>
              <th>Role</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Cover</th>
              <td>
                Creates and registers escrows, mints and burns NOTE, and holds
                the shared redemption pool.
              </td>
            </tr>
            <tr>
              <th scope="row">Covered escrow</th>
              <td>
                Holds the buyer’s USDC reserve and the borrower’s GATED. Owns
                the Blend position and handles repayment, settlement and claims.
              </td>
            </tr>
            <tr>
              <th scope="row">NOTE</th>
              <td>
                Implements the SEP-41 token functions, without the standard
                token events. Transfers can only move between the pool and a
                registered holder.
              </td>
            </tr>
            <tr>
              <th scope="row">Pool governor</th>
              <td>
                Administers Blend within fixed bounds. Keeps NOTE’s liability
                factor at zero and cannot transfer the admin role.
              </td>
            </tr>
            <tr>
              <th scope="row">Issuer controller</th>
              <td>
                Optionally takes over asset administration so anyone can
                authorize a new escrow registered by an approved cover once.
                After an issuer freeze, only the issuer can lift it, and the
                loan can still be settled.{" "}
                {marketFile === "fresh.json"
                  ? "Its first testnet run used an earlier build and a stand-in cover. The current build runs on our testnet market and has approved the real cover."
                  : "Its testnet run used an earlier build, before that rule, and a stand-in cover; the current build runs on our newer testnet market."}
              </td>
            </tr>
            <tr>
              <th scope="row">Title desk</th>
              <td>
                Creates title escrows and classifies failed share deliveries by
                probing the cause in the same call.
              </td>
            </tr>
            <tr>
              <th scope="row">Title escrow</th>
              <td>
                Uses the sender’s allowance to send shares directly to a fixed
                receiver.
              </td>
            </tr>
          </tbody>
        </table>
        <p>
          Two separate contracts support tests. <code>loan-escrow</code> puts
          GATED directly in the pool for comparison. <code>cover-standin</code>{" "}
          supplies a test registry for the issuer controller.
        </p>
        <p>
          Share delivery is a separate experiment, and no loan flow uses the
          title escrow&apos;s payment method. The title desk trusts its admin to
          open escrows and deliver, so its answer is a record and not a neutral
          verdict. It blocks the asset issuer and the current
          asset contract admin from underwriting. An open sell offer on
          Stellar&apos;s exchange can lock shares even while the balance looks
          sufficient.
        </p>
      </section>
      {app ? (
        <section id="app-contracts">
          <h2>The app&apos;s demo contracts</h2>
          <p>
            <a href="/app">The app</a> uses the contracts above on a market of
            its own. Demo contracts around them let a visitor play every side.
            They have no owner and no withdraw function.
          </p>
          <ul>
            <li>
              <code>open-desk</code> gives out test money, keeps the asks,
              approves each loan&apos;s escrow, carries out a visitor&apos;s
              issuer orders and plays the side that is missing.
            </li>
            {drill ? (
              <li>
                <code>drill-desk</code> and <code>drill-oracle</code> lower or
                stop the price for one loan, only inside that loan&apos;s own
                transactions.
              </li>
            ) : null}
          </ul>
          <p>
            <code>MARKET=open NETWORK=local bash scripts/open/deploy.sh</code>{" "}
            starts the same market on your computer, and{" "}
            <code>cargo test -p sandbox-gates</code> runs its tests.
          </p>
        </section>
      ) : null}
      <section id="addresses">
        <h2>Testnet addresses</h2>
        <p>
          These are our testnet addresses, from{" "}
          <a href="/deployments/testnet.json">{deploymentFileDisplay("testnet")}</a>
          . The{" "}
          <a href="/status">testnet status page</a> keeps the recorded run
          history.
        </p>
        {addressBody}
      </section>
      <section id="toolchain">
        <h2>Toolchain</h2>
        <p>
          Use Linux or Ubuntu under WSL. The workspace pins Soroban SDK 30.0.0.
          Match CI with Rust 1.99.1 and Stellar CLI 30.0.1. Use Node.js 24 and
          npm 11 for the app and keeper.
        </p>
        <p>
          Install GNU Make, Git, a C compiler, Python 3, Bash, curl and GNU
          utilities including <code>sha256sum</code> and <code>cmp</code>. Start
          Docker for the local network. Run these commands from the repository
          root.
        </p>
        <pre>
          <code>{`rustup toolchain install 1.99.1 --target wasm32v1-none --component rustfmt
rustup override set 1.99.1
export CARGO_TARGET_DIR="$HOME/perihelion-target"
make fmt
make verify
make build
make test`}</code>
        </pre>
        <p>
          These targets check formatting, verify the pinned Blend hashes and
          rebuilt fixtures, build the contracts and run the gate and unit tests.
          Run one Cargo test command at a time per target directory. Use{" "}
          <code>make clean-clone</code> to check the committed branch in a
          temporary clone.
        </p>
      </section>
      <section id="local">
        <h2>Local deployment</h2>
        <p>
          Start a protocol 30 network on port 8000, deploy the market and fund
          the test accounts. The script writes{" "}
          <code>deployments/local.json</code> for both the app and keeper. The
          scripts also need Python&apos;s <code>cryptography</code> package.
        </p>
        <pre>
          <code>{`python3 -m pip install -r scripts/requirements.txt
bash scripts/local/deploy.sh`}</code>
        </pre>
        <p>
          When finished, run <code>bash scripts/local/stop.sh</code> from the
          root. For a separate, scripted rehearsal on port 8020, use{" "}
          <code>make demo NETWORK=local</code>. You must name the network, local
          or testnet; without it the command stops.
        </p>
      </section>
      <section id="web">
        <h2>Web app</h2>
        <pre>
          <code>{`cd web
npm ci
npm test
npm run typecheck
npm run build
npm run dev`}</code>
        </pre>
        <p>
          Open <code>http://localhost:5173/app?network=local</code> and switch
          between borrower, buyer, issuer, liquidator and stranger. Append{" "}
          <code>#title</code> for delivery verdicts. The{" "}
          <a href="/app?network=testnet">testnet preview</a> reads pool
          reserves, NOTE metadata and oracle prices without signing.
        </p>
        <p>
          To exercise the browser flows, start from a fresh local deployment. In{" "}
          <code>web/</code>, run <code>npx playwright install chromium</code>{" "}
          once and then <code>npm run e2e</code>.
        </p>
      </section>
      <section id="keeper">
        <h2>Keeper</h2>
        <p>
          From the repository root, run one pass against the same local
          deployment with the funded stranger identity. Replace{" "}
          <code>once</code> with <code>watch</code> for continuous operation.
        </p>
        <pre>
          <code>{`cd keeper
npm ci
npm test
KEEPER_NETWORK=local KEEPER_IDENTITY=perihelion-local-stranger npm run once`}</code>
        </pre>
        <p>
          The keeper syncs left-over NOTE, settles eligible loans, removes stale
          auctions and completes ready redemptions. It simulates every action
          before signing. It skips rejected calls, retries blocked syncs on
          later passes and defaults to zero USDC top-up. It only looks at covered
          loans and does not protect the pool&apos;s lenders from a{" "}
          <a href="/security#limits">planned default</a>.
        </p>
      </section>
    </>
  );
}
