import { pathToFileURL } from "node:url";
import {
  describeConfig,
  resolveConfig,
  resolveLogLimit,
  type ConfigOverrides,
} from "./config.js";
import { loadKeeperKeypair } from "./key.js";
import { consoleLogger, errorMessage, type Logger } from "./logger.js";
import { limitRequestTime, prepareNetwork } from "./network.js";
import { runReconcileCli } from "./reconciliation.js";
import { runCycle, runWatch, type CycleReport, type KeeperRuntime } from "./runner.js";

/** Time one watch cycle gives to redemptions before it looks at the loans again. */
const OPTIONAL_WORK_MS = 20_000;

export type RunMode = "once" | "watch" | "reconcile";

export interface ReconcileArgs {
  outputDir: string | null;
  holders: string[];
  savedEventsPath: string | null;
}

export interface ParsedArgs {
  mode: RunMode | null;
  overrides: ConfigOverrides;
  help: boolean;
  reconcile?: ReconcileArgs;
}

const VALUE_FLAGS: Record<string, keyof ConfigOverrides> = {
  "--network": "network",
  "--rpc-url": "rpcUrl",
  "--deployment": "deploymentPath",
  "--identity": "identity",
  "--interval-ms": "intervalMs",
  "--max-topup": "maxTopup",
  "--restart-auctions": "restartAuctions",
};

const RECONCILE_VALUE_FLAGS: Record<string, keyof ConfigOverrides> = {
  "--network": "network",
  "--rpc-url": "rpcUrl",
  "--deployment": "deploymentPath",
};

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let mode: RunMode | null = null;
  if (argv.length > 0 && !argv[0].startsWith("-")) {
    const candidate = argv[0];
    if (candidate !== "once" && candidate !== "watch" && candidate !== "reconcile") {
      throw new Error(
        `unknown mode "${candidate}"; expected "once", "watch" or "reconcile"`,
      );
    }
    mode = candidate;
  }
  const overrides: ConfigOverrides = {};
  let help = false;
  let reconcile: ReconcileArgs | undefined;
  if (mode === "reconcile") {
    reconcile = { outputDir: null, holders: [], savedEventsPath: null };
  }
  for (let i = mode === null ? 0 : 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (mode === "reconcile") {
      if (arg === "--out") {
        if (i + 1 >= argv.length) throw new Error(`option "${arg}" needs a value`);
        if (reconcile) reconcile.outputDir = argv[i + 1];
        i += 1;
        continue;
      }
      if (arg === "--holder") {
        if (i + 1 >= argv.length) throw new Error(`option "${arg}" needs a value`);
        if (reconcile) reconcile.holders.push(argv[i + 1]);
        i += 1;
        continue;
      }
      if (arg === "--saved-events") {
        if (i + 1 >= argv.length) throw new Error(`option "${arg}" needs a value`);
        if (reconcile) reconcile.savedEventsPath = argv[i + 1];
        i += 1;
        continue;
      }
      const reconcileKey = RECONCILE_VALUE_FLAGS[arg];
      if (!reconcileKey) throw new Error(`unknown option "${arg}"`);
      if (i + 1 >= argv.length) throw new Error(`option "${arg}" needs a value`);
      overrides[reconcileKey] = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--watch-only") {
      overrides.watchOnly = "true";
      continue;
    }
    const key = VALUE_FLAGS[arg];
    if (!key) throw new Error(`unknown option "${arg}"`);
    if (i + 1 >= argv.length) throw new Error(`option "${arg}" needs a value`);
    overrides[key] = argv[i + 1];
    i += 1;
  }
  if (reconcile !== undefined) return { mode, overrides, help, reconcile };
  return { mode, overrides, help };
}

export const USAGE = `Usage: perihelion-keeper <once|watch> [options]

Options:
  --network <local|testnet>    Network (default: KEEPER_NETWORK or local)
  --rpc-url <url>              Soroban RPC URL (default: project or deployment value)
  --deployment <path>          deployments/<network>.json path
  --identity <name>            stellar-cli identity (default: KEEPER_IDENTITY)
  --interval-ms <ms>           watch interval (default: KEEPER_INTERVAL_MS or 15000)
  --max-topup <stroops>        max own USDC top-up per loan settlement, in stroops; total spending is limited only by the keeper's balance (default: 0)
  --restart-auctions <bool>    start a new 100% auction after a stale delete (default: false)
  --watch-only                 read, decide and log actions without a key or sending

Keeper secret: KEEPER_SECRET (S...) or KEEPER_IDENTITY / --identity; not needed with --watch-only
or KEEPER_WATCH_ONLY=true.
Redeemer candidates: deployment redeemers/roles plus KEEPER_REDEEMERS (comma-separated).

Read-only reconciliation report:
  perihelion-keeper reconcile --deployment <path> [--out <directory>] [--holder <address>] [--saved-events <path>]`;

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = consoleLogger,
  signal?: AbortSignal,
): Promise<CycleReport | null> {
  const parsed = parseArgs(argv);
  if (parsed.mode === "reconcile") {
    await runReconcileCli(
      {
        mode: "reconcile",
        overrides: {
          network: parsed.overrides.network,
          rpcUrl: parsed.overrides.rpcUrl,
          deploymentPath: parsed.overrides.deploymentPath,
        },
        outputDir: parsed.reconcile?.outputDir ?? null,
        holders: parsed.reconcile?.holders ?? [],
        savedEventsPath: parsed.reconcile?.savedEventsPath ?? null,
        help: parsed.help,
      },
      env,
      logger,
    );
    return null;
  }
  if (parsed.help || parsed.mode === null) {
    console.log(USAGE);
    if (parsed.help) return null;
    throw new Error("choose a run mode: once, watch or reconcile");
  }
  const config = resolveConfig(parsed.overrides, env);
  const logLimit = parsed.mode === "watch" ? resolveLogLimit(env) : null;
  const keeper = config.watchOnly ? null : loadKeeperKeypair(config.key);
  const runtime: KeeperRuntime = {
    config,
    keypair: keeper ? keeper.keypair : null,
    address: keeper ? keeper.address : "none",
    logger,
  };
  logger.info(
    `keeper start ${describeConfig(config)} address=${runtime.address}${config.watchOnly ? " watchOnly=true" : ""}`,
  );
  if (parsed.mode === "once") {
    const report = await runCycle(runtime);
    if (report.errors.length > 0) {
      throw new Error(`cycle completed with errors: ${report.errors.join("; ")}`);
    }
    return report;
  }
  await runWatch({ ...runtime, optionalWorkMs: OPTIONAL_WORK_MS, logLimit }, signal);
  return null;
}

async function main(): Promise<void> {
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runCli(process.argv.slice(2), process.env, consoleLogger, controller.signal);
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  prepareNetwork();
  if (process.argv[2] !== "reconcile") limitRequestTime();
  void main();
}
