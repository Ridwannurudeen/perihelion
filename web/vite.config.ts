import { siteMeta } from "./site-meta.ts";
import { defineConfig, runnerImport, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import type { Deployment } from "./src/lib/deployment.ts";
import type { LiveProofReads, ProofQuery } from "./src/lib/liveProof.ts";
import { runLoansForBuild, type RunLoans } from "./src/lib/run-loans.ts";
import {
  appMarketNetwork,
  deploymentFileOverride,
  localDeploymentForBuild,
  marketFileForBuild,
  parseEarnLoansForBuild,
  parseEvidenceForBuild,
  parseLoanEvidenceForBuild,
  parseReleaseBuildFlag,
  parseSavedEventsForBuild,
  parseTitleHistoryForBuild,
  requireEvidenceOnMarket,
  sandboxMarketsForBuild,
  testnetDeploymentForBuild,
} from "./src/lib/site-build.ts";

const LOAN_EVIDENCE_PATH = process.env.LOAN_EVIDENCE_FILE
  ? path.resolve(process.env.LOAN_EVIDENCE_FILE)
  : fileURLToPath(new URL("../deployments/loan-evidence.json", import.meta.url));
const sandboxPath = (file: string) =>
  fileURLToPath(new URL(`./src/sandbox/${file}`, import.meta.url));
const deploymentPath = (file: string) =>
  fileURLToPath(new URL(`../deployments/${file}`, import.meta.url));
const RELEASE =
  parseReleaseBuildFlag(process.env.RELEASE_BUILD) ||
  process.env.CF_PAGES === "1";
const MARKET_FILE = marketFileForBuild(
  process.env.MARKET,
  (file) => existsSync(deploymentPath(file)),
  RELEASE,
);
const deploymentOverride = deploymentFileOverride(
  process.env.DEPLOYMENT_FILE,
  RELEASE,
);

const DEPLOYMENT_ROUTES: Record<string, string> = {
  // The site always loads this route, whichever market the build is for.
  "/deployments/testnet.json": deploymentOverride
    ? path.resolve(deploymentOverride)
    : deploymentPath(MARKET_FILE),
  "/deployments/local.json": fileURLToPath(
    new URL("../deployments/local.json", import.meta.url),
  ),
  "/deployments/evidence.json": fileURLToPath(
    new URL("../deployments/evidence.json", import.meta.url),
  ),
  "/deployments/loan-evidence.json": LOAN_EVIDENCE_PATH,
  "/deployments/earn-loans.json": deploymentPath("earn-loans.json"),
  "/deployments/title-history.json": fileURLToPath(
    new URL("../deployments/title-history.json", import.meta.url),
  ),
  // The sandbox has its own contracts; the release check reads them here.
  "/deployments/sandbox.json": sandboxPath("market.testnet.json"),
  // The record of the app's two practice markets, for the same check.
  "/deployments/open.json": deploymentPath("open.json"),
};

function readDeployment(route: string): Buffer | null {
  const file = DEPLOYMENT_ROUTES[route];
  if (!file) return null;
  return existsSync(file) ? readFileSync(file) : null;
}

/**
 * Read the generated two-loan evidence file at build time. A missing file
 * stays `null` (the honest pending state); a malformed file fails a release
 * build instead of silently shipping as pending.
 */
function readEvidence(release: boolean): unknown {
  const file = DEPLOYMENT_ROUTES["/deployments/evidence.json"];
  const raw = file && existsSync(file) ? readFileSync(file, "utf8") : null;
  return parseEvidenceForBuild(raw, release);
}

function readLoanEvidence(release: boolean, deployment: Deployment | null): unknown {
  const file = DEPLOYMENT_ROUTES["/deployments/loan-evidence.json"];
  const raw = file && existsSync(file) ? readFileSync(file, "utf8") : null;
  const manifest = deploymentPath("release.json");
  return parseLoanEvidenceForBuild(
    raw,
    release,
    deployment,
    existsSync(manifest) ? readFileSync(manifest, "utf8") : null,
  );
}

/** The market's committed run records: runs-fresh for fresh.json, otherwise runs. */
function readRunLoans(deployment: Deployment | null): RunLoans {
  const runs = deploymentPath(MARKET_FILE === "fresh.json" ? "runs-fresh" : "runs");
  const records = (existsSync(runs) ? readdirSync(runs).sort() : []).flatMap((name) => {
    const file = ["run.json", "repay.json"]
      .map((candidate) => path.join(runs, name, candidate))
      .find((candidate) => existsSync(candidate));
    if (!file) return [];
    return {
      name,
      text: readFileSync(file, "utf8"),
      receipt: (txHash: string) => {
        const receipt = path.join(runs, name, "receipts", `${txHash}.json`);
        return existsSync(receipt) ? readFileSync(receipt, "utf8") : null;
      },
    };
  });
  return runLoansForBuild(records, deployment?.contracts ?? null);
}

function readTitleHistory(release: boolean, deployment: Deployment | null): unknown {
  const file = DEPLOYMENT_ROUTES["/deployments/title-history.json"];
  const raw = file && existsSync(file) ? readFileSync(file, "utf8") : null;
  return parseTitleHistoryForBuild(raw, release, deployment);
}

/** The covered market's events saved from the RPC before it dropped them; embedded, not served. */
function readSavedEvents(release: boolean, deployment: Deployment | null): unknown {
  const file = deploymentPath("rpc-events-fresh.json");
  return parseSavedEventsForBuild(existsSync(file) ? readFileSync(file, "utf8") : null, release, deployment);
}

/**
 * Serve the market's deployment file (`../deployments/testnet.json`, or
 * `fresh.json` with MARKET=fresh, written by the demo scripts) and
 * `../deployments/local.json` (written by `scripts/local/deploy.sh`) in dev
 * and preview, and copy each into the build when it exists. A missing file
 * answers 404 so the app can show its honest "not deployed yet" screen.
 */
function deploymentFilePlugin(leftOut: readonly string[]): Plugin {
  const middleware = (
    req: { url?: string },
    res: {
      statusCode: number;
      setHeader: (name: string, value: string) => void;
      end: (body: string | Buffer) => void;
    },
    next: () => void,
  ) => {
    const route = (req.url ?? "").split("?")[0] ?? "";
    if (!(route in DEPLOYMENT_ROUTES)) {
      next();
      return;
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const body = readDeployment(route);
    if (body === null) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_deployed" }));
      return;
    }
    res.statusCode = 200;
    res.end(body);
  };

  return {
    name: "perihelion-deployment-files",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
    generateBundle() {
      let emitted = 0;
      for (const route of Object.keys(DEPLOYMENT_ROUTES)) {
        const body = leftOut.includes(route) ? null : readDeployment(route);
        if (body === null) continue;
        emitted += 1;
        this.emitFile({
          type: "asset",
          fileName: route.replace(/^\//, ""),
          source: body,
        });
      }
      if (emitted === 0) {
        this.warn(
          `no deployment files exist yet under ../deployments (${Object.values(
            DEPLOYMENT_ROUTES,
          )
            .map((path) => path.split(/[\\/]/).pop())
            .join(", ")}); the build will show the not-deployed state.`,
        );
      }
    },
  };
}

/** APP_MARKET=local: the practice app reads market.local.json, market.drill.local.json and market.working.local.json. */
function localAppMarketPlugin(): Plugin {
  return {
    name: "perihelion-local-app-market",
    enforce: "pre",
    transform(code, id) {
      return id.split("?")[0]!.endsWith("/src/app/available.ts")
        ? code.replace("./market.testnet.json", "./market.local.json")
            .replace("./market.drill.testnet.json", "./market.drill.local.json")
            .replace("./market.working.testnet.json", "./market.working.local.json")
        : undefined;
    },
  };
}

function sourceRepoUrl(): string {
  const raw = process.env.SITE_REPO_URL?.trim() ?? "";
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.toString().replace(/\/$/, "") : "";
  } catch {
    return "";
  }
}

function deploymentSourceLabel(filePath: string): string {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const relative = path
    .relative(repoRoot, filePath)
    .split(path.sep)
    .join("/");
  if (relative && !relative.startsWith("..")) return relative;
  return path.basename(filePath);
}

// Pre-encode unsigned simulations for the live proof. The browser posts each
// transaction to simulateTransaction without downloading the SDK.
function proofTransaction(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
  networkPassphrase: string,
): string {
  const source = Keypair.random().publicKey();
  return new TransactionBuilder(new Account(source, "0"), {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(0)
    .build()
    .toXDR();
}

async function testnetProofs(
  deployment: Deployment | null,
  release: boolean,
): Promise<LiveProofReads | null> {
  if (!deployment || deployment.network !== "testnet") return null;
  const { contracts, rpcUrl, networkPassphrase } = deployment;
  const stranger = Keypair.random().publicKey();
  const queries: ProofQuery[] = [
    {
      id: "note-transfer",
      kind: "note-transfer",
      label: "Try to send it",
      contractName: "NOTE",
      contractId: contracts.note,
      transaction: proofTransaction(
        contracts.note,
        "transfer",
        [
          new Address(contracts.pool).toScVal(),
          new Address(stranger).toScVal(),
          nativeToScVal(10_000_000n, { type: "i128" }),
        ],
        networkPassphrase,
      ),
    },
  ];
  const deskId = contracts.titleDesk;
  if (deskId) {
    const {
      module: { parseTitleHistory, recordedFailingEscrows },
    } = await runnerImport<typeof import("./src/lib/title.ts")>(
      "./src/lib/title.ts",
    );
    const history = parseTitleHistory(readTitleHistory(release, deployment));
    for (const item of recordedFailingEscrows(history, deskId)) {
      queries.push({
        id: `title-case-${item.caseId}`,
        kind: "title-deliver",
        label: item.label,
        contractName: "TitleDesk",
        contractId: deskId,
        escrow: item.escrow,
        transaction: proofTransaction(
          deskId,
          "deliver",
          [new Address(item.escrow).toScVal()],
          networkPassphrase,
        ),
        recorded: {
          verdict: item.verdict,
          pull: item.pull,
          probe: item.probe,
          ...(item.date ? { date: item.date } : {}),
        },
      });
    }
  }
  return {
    rpcUrl,
    queries,
    noteBalance: {
      contractId: contracts.note,
      pool: contracts.pool,
      transaction: proofTransaction(
        contracts.note,
        "balance",
        [new Address(contracts.pool).toScVal()],
        networkPassphrase,
      ),
    },
  };
}

function currentGitCommit(): string {
  const webDir = fileURLToPath(new URL(".", import.meta.url));
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: webDir,
      encoding: "utf8",
    }).trim();
  } catch {
    // Fall through to reading the .git pointer, for a linked worktree whose
    // .git file holds a Windows gitdir path while building under WSL or Linux.
  }
  try {
    let dir = webDir;
    for (;;) {
      const dotGit = path.join(dir, ".git");
      if (existsSync(dotGit)) {
        if (statSync(dotGit).isDirectory()) {
          return execFileSync("git", ["--git-dir", dotGit, "rev-parse", "HEAD"], {
            encoding: "utf8",
          }).trim();
        }
        const match = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)\s*$/m);
        if (!match) return "";
        let gitDir = match[1].trim();
        const drive = gitDir.match(/^([A-Za-z]):\/(.*)$/);
        if (drive && process.platform !== "win32") {
          gitDir = `/mnt/${drive[1].toLowerCase()}/${drive[2]}`;
        } else if (!path.isAbsolute(gitDir)) {
          gitDir = path.resolve(dir, gitDir);
        }
        return execFileSync("git", ["--git-dir", gitDir, "rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
      }
      const parent = path.dirname(dir);
      if (parent === dir) return "";
      dir = parent;
    }
  } catch {
    return "";
  }
}

export default defineConfig(async ({ command }) => {
  const release = RELEASE;
  const publicBuild = release || Boolean(process.env.SITE_URL || process.env.CF_PAGES_URL);
  const sandboxMarkets = sandboxMarketsForBuild(
    (file) =>
      existsSync(sandboxPath(file)) ? readFileSync(sandboxPath(file), "utf8") : null,
    publicBuild,
  );
  const sandboxAvailable =
    "market.testnet.json" in sandboxMarkets ||
    ("market.local.json" in sandboxMarkets && "local");
  const localDeployment = localDeploymentForBuild(
    existsSync(DEPLOYMENT_ROUTES["/deployments/local.json"]!),
    release,
  );
  const deploymentText = readDeployment("/deployments/testnet.json")?.toString() ?? null;
  const deploymentSource = deploymentSourceLabel(
    deploymentOverride
      ? path.resolve(deploymentOverride)
      : deploymentPath(MARKET_FILE),
  );
  const testnetDeployment = testnetDeploymentForBuild(deploymentText, release, MARKET_FILE);
  const evidence = readEvidence(release);
  const loanEvidence = readLoanEvidence(release, testnetDeployment);
  if (release) requireEvidenceOnMarket(evidence, loanEvidence, deploymentText);
  const titleHistory = readTitleHistory(release, testnetDeployment);
  const earnLoans = parseEarnLoansForBuild(
    readDeployment("/deployments/earn-loans.json")?.toString() ?? null,
    release,
  );
  const buildInfo = release
    ? {
        commit: currentGitCommit(),
        market: MARKET_FILE === "fresh.json" ? "fresh" : "testnet",
        poolId: testnetDeployment?.contracts.pool ?? "",
        coverId: testnetDeployment?.contracts.cover ?? "",
        builtAt: new Date().toISOString(),
      }
    : undefined;
  const pricePanelFixture =
    !release && process.env.PRICE_PANEL_FILE
      ? JSON.parse(
          readFileSync(path.resolve(process.env.PRICE_PANEL_FILE), "utf8"),
        )
      : null;
  return {
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "xdr",
              test: /node_modules[\\/](@stellar[\\/]js-xdr|bignumber\.js)[\\/]/,
            },
          ],
        },
      },
    },
  },
  define: {
    __TESTNET_PROOFS__: JSON.stringify(
      await testnetProofs(testnetDeployment, release),
    ),
    __EVIDENCE__: JSON.stringify(evidence),
    __LOAN_EVIDENCE__: JSON.stringify(loanEvidence),
    __EARN_LOANS__: JSON.stringify(earnLoans),
    __RUN_LOANS__: JSON.stringify(readRunLoans(testnetDeployment)),
    __TITLE_HISTORY__: JSON.stringify(titleHistory),
    __SAVED_EVENTS__: JSON.stringify(readSavedEvents(release, testnetDeployment)),
    __SITE_REPO_URL__: JSON.stringify(sourceRepoUrl()),
    __LOCAL_DEPLOYMENT__: JSON.stringify(
      command === "serve" || localDeployment,
    ),
    __SANDBOX_AVAILABLE__: JSON.stringify(sandboxAvailable),
    __SANDBOX_MARKETS__: JSON.stringify(sandboxMarkets),
    __PRICE_PANEL_FIXTURE__: JSON.stringify(pricePanelFixture),
    __MARKET_FILE__: JSON.stringify(MARKET_FILE),
    __DEPLOYMENT_FILE__: JSON.stringify(deploymentSource),
  },
  plugins: [
    ...(appMarketNetwork(process.env.APP_MARKET, publicBuild) === "local" ? [localAppMarketPlugin()] : []),
    react(),
    deploymentFilePlugin([
      ...(titleHistory === null ? ["/deployments/title-history.json"] : []),
      ...(earnLoans === null ? ["/deployments/earn-loans.json"] : []),
    ]),
    siteMeta({
      command,
      release,
      buildInfo,
      sandbox: sandboxAvailable !== false,
    }),
  ],
  };
});
