import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeFetchFailure } from "../src/network";

const KEEPER_DIR = fileURLToPath(new URL("..", import.meta.url));
const TSC = path.join(KEEPER_DIR, "node_modules", "typescript", "bin", "tsc");
const ATTEMPT_TIMEOUT_FLAG = "--network-family-autoselection-attempt-timeout";

let tempDir = "";
let probe = "";

beforeAll(() => {
  execFileSync(process.execPath, [TSC, "-p", "tsconfig.json"], {
    cwd: KEEPER_DIR,
    stdio: "pipe",
  });
  tempDir = mkdtempSync(path.join(tmpdir(), "keeper-network-"));
  probe = path.join(tempDir, "probe.mjs");
  writeFileSync(
    probe,
    `import { getDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
process.on("exit", () => console.log("attemptTimeout=" + getDefaultAutoSelectFamilyAttemptTimeout()));
`,
    "utf8",
  );
}, 60_000);

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function runTool(tool: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(probe).href, path.join(KEEPER_DIR, "dist", tool), ...args],
    {
      cwd: KEEPER_DIR,
      env: { ...process.env, NODE_OPTIONS: "", ...env },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  return `${result.stdout}\n${result.stderr}`;
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("slow connections", () => {
  it.each(["cli.js", "verify-demo.js", "verify-keeper-loan.js", "export-evidence.js"])(
    "%s gives each connection attempt at least 4.5 seconds",
    (tool) => {
      expect(runTool(tool, ["--help"])).toContain("attemptTimeout=4500");
    },
  );

  it("keeps a larger value and raises a smaller one", () => {
    expect(
      runTool("cli.js", ["--help"], { NODE_OPTIONS: `${ATTEMPT_TIMEOUT_FLAG}=8000` }),
    ).toContain("attemptTimeout=8000");
    expect(
      runTool("cli.js", ["--help"], { NODE_OPTIONS: `${ATTEMPT_TIMEOUT_FLAG}=500` }),
    ).toContain("attemptTimeout=4500");
  });

  it("says why a read failed in the cycle's log line", async () => {
    const port = await closedPort();
    const output = runTool("cli.js", ["once", "--network", "testnet", "--watch-only"], {
      KEEPER_DEPLOYMENT: "config.testnet-fresh.example.json",
      KEEPER_RPC_URL: `http://127.0.0.1:${port}`,
    });
    expect(output).toContain(`fetch failed: connect ECONNREFUSED 127.0.0.1:${port}`);
  });

  it("lists every address that was tried and leaves other errors alone", () => {
    const cause = new AggregateError([
      new Error("connect ETIMEDOUT 192.0.2.1:443"),
      new Error("connect ENETUNREACH 2001:db8::1:443"),
    ]);
    const failure = describeFetchFailure(new TypeError("fetch failed", { cause }));
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as Error).message).toBe(
      "fetch failed: connect ETIMEDOUT 192.0.2.1:443; connect ENETUNREACH 2001:db8::1:443",
    );
    const timeout = new DOMException("timed out", "TimeoutError");
    expect(describeFetchFailure(timeout)).toBe(timeout);
  });
});
