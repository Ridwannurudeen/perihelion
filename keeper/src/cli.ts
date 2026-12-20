import { pathToFileURL } from "node:url";
import { describeConfig, resolveConfig, type ConfigOverrides } from "./config.js";
import { loadKeeperKeypair } from "./key.js";
import { consoleLogger, errorMessage, type Logger } from "./logger.js";
import { runCycle, runWatch, type CycleReport, type KeeperRuntime } from "./runner.js";

export type RunMode = "once" | "watch";

export interface ParsedArgs {
  mode: RunMode | null;
  overrides: ConfigOverrides;
  help: boolean;
}

const VALUE_FLAGS: Record<string, keyof ConfigOverrides> = {
  "--network": "network",
  "--rpc-url": "rpcUrl",
  "--deployment": "deploymentPath",
  "--identity": "identity",
  "--interval-ms": "intervalMs",
  "--max-topup": "maxTopup",
};

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let mode: RunMode | null = null;
  if (argv.length > 0 && !argv[0].startsWith("-")) {
    const candidate = argv[0];
    if (candidate !== "once" && candidate !== "watch") {
      throw new Error(`unknown mode "${candidate}"; expected "once" or "watch"`);
    }
    mode = candidate;
  }
  const overrides: ConfigOverrides = {};
  let help = false;
  for (let i = mode === null ? 0 : 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    const key = VALUE_FLAGS[arg];
    if (!key) throw new Error(`unknown option "${arg}"`);
    if (i + 1 >= argv.length) throw new Error(`option "${arg}" needs a value`);
    overrides[key] = argv[i + 1];
    i += 1;
  }
  return { mode, overrides, help };
}

export const USAGE = `Usage: perihelion-keeper <once|watch> [options]

Options:
  --network <local|testnet>    Network (default: KEEPER_NETWORK or local)
  --rpc-url <url>              Soroban RPC URL (default: project or deployment value)
  --deployment <path>          deployments/<network>.json path
  --identity <name>            stellar-cli identity (default: KEEPER_IDENTITY)
  --interval-ms <ms>           watch interval (default: KEEPER_INTERVAL_MS or 15000)
  --max-topup <stroops>        max own USDC top-up for settle (default: 0)

Keeper secret: KEEPER_SECRET (S...) or KEEPER_IDENTITY / --identity.
Redeemer candidates: deployment redeemers/roles plus KEEPER_REDEEMERS (comma-separated).`;

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  logger: Logger = consoleLogger,
  signal?: AbortSignal,
): Promise<CycleReport | null> {
  const parsed = parseArgs(argv);
  if (parsed.help || parsed.mode === null) {
    console.log(USAGE);
    if (parsed.help) return null;
    throw new Error("choose a run mode: once or watch");
  }
  const config = resolveConfig(parsed.overrides, env);
  const keeper = loadKeeperKeypair(config.key);
  const runtime: KeeperRuntime = {
    config,
    keypair: keeper.keypair,
    address: keeper.address,
    logger,
  };
  logger.info(`keeper start ${describeConfig(config)} address=${keeper.address}`);
  if (parsed.mode === "once") {
    const report = await runCycle(runtime);
    if (report.errors.length > 0) {
      throw new Error(`cycle completed with errors: ${report.errors.join("; ")}`);
    }
    return report;
  }
  await runWatch(runtime, signal);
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
  void main();
}
