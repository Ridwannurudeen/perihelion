import { siteMeta } from "./site-meta.ts";
import { defineConfig, runnerImport, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDeploymentText } from "./src/lib/deployment.ts";
import type { LandingReads } from "./src/LandingStats";

const DEPLOYMENT_ROUTES: Record<string, string> = {
  "/deployments/testnet.json": fileURLToPath(
    new URL("../deployments/testnet.json", import.meta.url),
  ),
  "/deployments/local.json": fileURLToPath(
    new URL("../deployments/local.json", import.meta.url),
  ),
  "/deployments/evidence.json": fileURLToPath(
    new URL("../deployments/evidence.json", import.meta.url),
  ),
  "/deployments/title-history.json": fileURLToPath(
    new URL("../deployments/title-history.json", import.meta.url),
  ),
};

function readDeployment(route: string): Buffer | null {
  const file = DEPLOYMENT_ROUTES[route];
  if (!file) return null;
  return existsSync(file) ? readFileSync(file) : null;
}

/**
 * Read the generated two-loan evidence file at build time. Missing or
 * unreadable evidence stays `null`, which renders the honest pending state.
 */
function readEvidence(): unknown {
  const file = DEPLOYMENT_ROUTES["/deployments/evidence.json"];
  if (!file || !existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function readTitleHistory(): unknown {
  const file = DEPLOYMENT_ROUTES["/deployments/title-history.json"];
  if (!file || !existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/**
 * Serve `../deployments/testnet.json` (written by `make demo NETWORK=testnet`) and
 * `../deployments/local.json` (written by `scripts/local/deploy.sh`) in dev
 * and preview, and copy each into the build when it exists. A missing file
 * answers 404 so the app can show its honest "not deployed yet" screen.
 */
function deploymentFilePlugin(): Plugin {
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
        const body = readDeployment(route);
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

// Pre-encode only unsigned getter calls. The browser simulates them against
// the current ledger without downloading the SDK or a snapshot of prices.
async function landingReads(): Promise<LandingReads | null> {
  const state = parseDeploymentText(
    readDeployment("/deployments/testnet.json")?.toString(),
  );
  if (state.status !== "ready" || state.deployment.network !== "testnet")
    return null;
  const {
    module: { previewClients },
  } = await runnerImport<typeof import("./src/lib/testnet")>(
    "./src/lib/testnet.ts",
  );
  const { pool, oracle } = previewClients(state.deployment);
  if (!oracle) return null;
  const { contracts, rpcUrl } = state.deployment;
  const options = { simulate: false, timeoutInSeconds: 0 };
  const price = (id: string) =>
    oracle.lastprice({ asset: { tag: "Stellar", values: [id] } }, options);
  const [list, base, scale, usdc, gated, notePrice] = await Promise.all([
    pool.get_reserve_list(options),
    oracle.base(options),
    oracle.decimals(options),
    price(contracts.usdc),
    price(contracts.gated),
    price(contracts.note),
  ]);
  return {
    rpcUrl,
    note: contracts.note,
    queries: [list, base, scale, usdc, gated, notePrice].map((call) =>
      call.raw!.build().toXDR(),
    ),
  };
}

export default defineConfig(async ({ command }) => ({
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
    __TESTNET_READS__: JSON.stringify(await landingReads()),
    __EVIDENCE__: JSON.stringify(readEvidence()),
    __TITLE_HISTORY__: JSON.stringify(readTitleHistory()),
    __SITE_REPO_URL__: JSON.stringify(sourceRepoUrl()),
  },
  plugins: [
    react(),
    deploymentFilePlugin(),
    siteMeta({
      command,
      release: process.env.RELEASE_BUILD === "1" || process.env.CF_PAGES === "1",
    }),
  ],
}));
