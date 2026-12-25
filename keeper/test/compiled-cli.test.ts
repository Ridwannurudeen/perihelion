import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { COVER, POOL, StandInRpc, contractId } from "./stand-in-rpc";

const KEEPER_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(KEEPER_DIR, "dist", "cli.js");
const TSC = path.join(KEEPER_DIR, "node_modules", "typescript", "bin", "tsc");
const RUN_SCRIPT = fileURLToPath(
  new URL("../../scripts/testnet/keeper-run.sh", import.meta.url),
);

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

describe("a limited log", () => {
  it.skipIf(process.platform === "win32")(
    "loses no line of a process whose output is appended to the file",
    () => {
      const dir = (tempDir = mkdtempSync(path.join(tmpdir(), "keeper-log-")));
      const file = path.join(dir, "keeper.log");
      const loggerUrl = new URL("../dist/logger.js", import.meta.url).href;
      const script = path.join(dir, "writer.mjs");
      writeFileSync(
        script,
        `import { appendFileSync, readFileSync } from "node:fs";
import { consoleLogger, limitLogSize } from ${JSON.stringify(loggerUrl)};
const file = ${JSON.stringify(file)};
for (let i = 0; i < 3000; i += 1) {
  if (limitLogSize({ file, maxBytes: 20000 }, consoleLogger)) {
    appendFileSync(file + ".all", readFileSync(file + ".1"));
  }
  consoleLogger[i % 2 ? "info" : "error"]("line=" + i);
}
appendFileSync(file + ".all", readFileSync(file));
`,
      );
      const run = spawnSync("bash", [
        "-c",
        '"$0" "$1" >>"$2" 2>&1',
        process.execPath,
        script,
        file,
      ]);
      expect(run.status).toBe(0);
      const all = readFileSync(`${file}.all`, "utf8");
      expect(all).not.toContain("\0");
      expect(
        [...all.matchAll(/ line=(\d+)\n/g)].map((match) => Number(match[1])),
      ).toEqual(Array.from({ length: 3000 }, (_, n) => n));
      expect(readFileSync(file, "utf8").length).toBeLessThan(21_000);
    },
  );
});

// keeper-run.sh needs flock and /proc.
describe.skipIf(process.platform !== "linux")(
  "the compiled keeper under keeper-run.sh",
  () => {
    let rpc: StandInRpc;
    let dir: string;
    let log: string;
    let env: NodeJS.ProcessEnv;

    /** The stand-in RPC answers from this process, so the script must not block it. */
    const run = (
      command: string,
    ): Promise<{ status: number; output: string }> =>
      new Promise((resolve) => {
        execFile(
          "bash",
          [RUN_SCRIPT, command],
          { env },
          (error, stdout, stderr) =>
            resolve({
              status: error ? Number(error.code) : 0,
              output: `${stdout}${stderr}`,
            }),
        );
      });

    beforeEach(async () => {
      rpc = new StandInRpc();
      await rpc.start();
      rpc.loans = [
        { escrow: contractId(1), status: "Open", maturity: rpc.now() - 5 },
      ];
      dir = mkdtempSync(path.join(tmpdir(), "keeper-run-"));
      mkdirSync(path.join(dir, "run"));
      log = path.join(dir, "run", "keeper.log");
      const deployment = path.join(dir, "deployment.json");
      writeFileSync(
        deployment,
        JSON.stringify({
          network: "local",
          contracts: { cover: COVER, pool: POOL, gated: contractId(5, 200) },
        }),
      );
      env = {
        ...process.env,
        KEEPER_RUN_DIR: path.join(dir, "run"),
        KEEPER_NODE: process.execPath,
        KEEPER_DEPLOYMENT: deployment,
        KEEPER_RPC_URL: rpc.url,
        KEEPER_SECRET: Keypair.random().secret(),
        KEEPER_INTERVAL_MS: "1000",
      };
    });

    afterEach(async () => {
      await run("stop");
      await rpc.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    it("keeps running when its first send is refused because an earlier one is on its way", async () => {
      rpc.sendFault = () => {
        // The earlier transaction closes the loan a moment later.
        setTimeout(() => (rpc.loans[0].status = "Settled"), 500);
        return "try-again-later";
      };
      const started = await run("start");
      expect(started).toMatchObject({
        status: 0,
        output: expect.stringContaining("first_cycle=ok"),
      });
      await vi.waitFor(
        () =>
          expect(readFileSync(log, "utf8")).toContain(
            `loan ${contractId(1)} status=Settled`,
          ),
        { timeout: 20_000 },
      );
      expect((await run("stop")).status).toBe(0);
      const text = readFileSync(log, "utf8");
      expect(text).toContain("status=not_accepted");
      expect(text).not.toContain(" ERROR ");
    }, 60_000);

    it("moves a full log to keeper.log.1 without losing a line", async () => {
      rpc.loans[0].status = "Funded";
      const older = Array.from(
        { length: 20_000 },
        (_, n) => `an older line ${n} ${"x".repeat(40)}\n`,
      );
      writeFileSync(log, older.join(""));
      env.KEEPER_LOG_MAX_BYTES = "1000000";
      expect((await run("start")).status).toBe(0);
      await vi.waitFor(
        () =>
          expect(readFileSync(log, "utf8")).toMatch(
            /^\S+ INFO log limit reached[^]* waiting /,
          ),
        { timeout: 20_000 },
      );
      expect((await run("stop")).status).toBe(0);

      const old = readFileSync(`${log}.1`, "utf8");
      expect(old.startsWith(older.join(""))).toBe(true);
      const text = `${old}${readFileSync(log, "utf8")}`;
      const count = (part: string): number => text.split(part).length - 1;
      expect(count("keeper start ")).toBe(1);
      expect(count("cycle start ")).toBe(rpc.count("getHealth"));
      expect(count("cycle done ")).toBe(rpc.count("getHealth"));
      expect(text.trimEnd().endsWith("watch stopped")).toBe(true);
      // The new log names the unchanged loan again.
      expect(readFileSync(log, "utf8")).toContain(
        `loan ${contractId(1)} status=Funded`,
      );
      expect(existsSync(`${log}.next`)).toBe(false);
    }, 60_000);
  },
);

describe("compiled check of the public records", () => {
  const check = (keeper: string, ...args: string[]) =>
    spawnSync(process.execPath, [path.join(keeper, "dist", "check-public.js"), ...args], { encoding: "utf8" });

  it("runs from a folder that is reached through a link", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "check-public-link-"));
    const link = path.join(tempDir, "keeper");
    symlinkSync(KEEPER_DIR, link, "junction");
    const { status, stdout } = check(link, "--help");
    expect(stdout).toContain("Usage: check-public");
    expect(status).toBe(0);
  });

  it("says in one line that it could not check when a file of this copy is damaged", () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "check-public-damaged-"));
    mkdirSync(path.join(tempDir, "deployments"));
    writeFileSync(path.join(tempDir, "deployments", "fresh.json"), "{");
    const { status, stdout, stderr } = check(KEEPER_DIR, "--root", tempDir);
    expect(stdout).toMatch(/^COULD NOT CHECK: deployments\/fresh\.json cannot be read: .+\n$/);
    expect(stderr).toBe("");
    expect(status).toBe(75);
  });
});
