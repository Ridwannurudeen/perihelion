import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const KEEPER_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(KEEPER_DIR, "dist", "cli.js");
const TSC = path.join(KEEPER_DIR, "node_modules", "typescript", "bin", "tsc");

let tempDir: string | null = null;

beforeAll(() => {
  execFileSync(process.execPath, [TSC, "-p", "tsconfig.json"], {
    cwd: KEEPER_DIR,
    stdio: "pipe",
  });
}, 60_000);

afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function runCli(args: readonly string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: KEEPER_DIR,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
}

describe("compiled keeper CLI", () => {
  it("prints usage with --help", () => {
    const result = runCli(["--help"], {});
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Usage: perihelion-keeper");
  }, 30_000);

  it("uses the default deployments/testnet.json path without --deployment", () => {
    const result = runCli(["once", "--network", "testnet"], {
      KEEPER_SECRET: Keypair.random().secret(),
      KEEPER_RPC_URL: "http://127.0.0.1:9/soroban/rpc",
    });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain("keeper start");
    expect(output.replace(/\\/g, "/")).toContain("deployments/testnet.json");
    expect(output).not.toContain("__dirname");
    expect(output).not.toContain("not defined");
  }, 30_000);

  it("reconcile uses the default deployments/testnet.json path without --deployment", () => {
    const result = runCli(["reconcile", "--network", "testnet"], {
      KEEPER_RPC_URL: "http://127.0.0.1:9/soroban/rpc",
    });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).not.toContain("__dirname");
    expect(output).not.toContain("not defined");
  }, 30_000);

  it("uses an explicit deployment file when --deployment is passed", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "keeper-cli-"));
    const deploymentPath = path.join(tempDir, "deployment.json");
    writeFileSync(
      deploymentPath,
      JSON.stringify({
        network: "local",
        rpcUrl: "http://127.0.0.1:9/soroban/rpc",
        networkPassphrase: "Standalone Network ; February 2017",
        contracts: {
          cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
          pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
          gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
        },
        loans: [],
      }),
      "utf8",
    );
    const result = runCli(["once", "--deployment", deploymentPath], {
      KEEPER_SECRET: Keypair.random().secret(),
    });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain("keeper start");
    expect(output).toContain(deploymentPath);
    expect(output).toContain("network=local");
  }, 30_000);
});
