import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeConfig,
  NETWORK_DEFAULTS,
  parseBooleanOption,
  parseIntervalMs,
  parseListedLoans,
  parseNetworkName,
  parseNonNegativeBigInt,
  resolveConfig,
} from "../src/config";
import { loadKeeperKeypair } from "../src/key";
import { parseArgs } from "../src/cli";

const COVER = "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW";
const POOL = "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2";
const GATED = "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB";
const ESCROW = "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX";

let tempDir: string | null = null;
afterEach(() => {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function writeDeployment(data: unknown): string {
  tempDir = mkdtempSync(path.join(tmpdir(), "keeper-config-"));
  const file = path.join(tempDir, "deployment.json");
  writeFileSync(file, JSON.stringify(data), "utf8");
  return file;
}

function deployment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    network: "local",
    rpcUrl: "http://127.0.0.1:8100/soroban/rpc",
    networkPassphrase: "Standalone Network ; February 2017",
    contracts: { cover: COVER, pool: POOL, gated: GATED },
    loans: [],
    ...overrides,
  };
}

describe("config primitives", () => {
  it("validates networks, intervals, top-ups, and loan lists", () => {
    expect(parseNetworkName("local")).toBe("local");
    expect(parseNetworkName("testnet")).toBe("testnet");
    expect(() => parseNetworkName("pubnet")).toThrow(/local.*testnet/);
    expect(parseIntervalMs("2500")).toBe(2500);
    expect(() => parseIntervalMs("0")).toThrow();
    expect(() => parseIntervalMs("1.5")).toThrow();
    expect(parseNonNegativeBigInt("0", "x")).toBe(0n);
    expect(parseBooleanOption("true", "x")).toBe(true);
    expect(parseBooleanOption(" FALSE ", "x")).toBe(false);
    expect(() => parseBooleanOption("yes", "x")).toThrow(/true.*false/);
    expect(parseNonNegativeBigInt("170141183460469231731687303715884105727", "x")).toBe(
      (1n << 127n) - 1n,
    );
    expect(() => parseNonNegativeBigInt("-1", "x")).toThrow();
    expect(() => parseNonNegativeBigInt("1.2", "x")).toThrow();
    expect(() =>
      parseNonNegativeBigInt("170141183460469231731687303715884105728", "x"),
    ).toThrow();

    expect(parseListedLoans(undefined)).toEqual([]);
    expect(parseListedLoans([ESCROW, { escrow: ESCROW, label: "dup" }])).toEqual([ESCROW]);
    expect(() => parseListedLoans("nope")).toThrow();
    expect(() => parseListedLoans([{ address: ESCROW }])).toThrow();
    expect(() => parseListedLoans([{ escrow: "not-a-contract" }])).toThrow();
    expect(StrKey.isValidContract(ESCROW)).toBe(true);
  });
});

describe("resolveConfig", () => {
  it("resolves the default deployments/<network>.json path in ESM without --deployment", () => {
    const testnet = resolveConfig(
      { network: "testnet" },
      { KEEPER_SECRET: "Sdefault-path-secret" },
    );
    expect(testnet.network).toBe("testnet");
    expect(testnet.deploymentPath.replace(/\\/g, "/")).toMatch(/\/deployments\/testnet\.json$/);
    expect(testnet.cover).toBe(COVER);
    expect(testnet.pool).toBe(POOL);
    expect(testnet.gated).toBe(GATED);

    expect(() =>
      resolveConfig({ network: "local" }, { KEEPER_SECRET: "Sdefault-path-secret" }),
    ).toThrow(/deployments[\\/]local\.json/);
  });

  it("reads contracts, RPC, passphrase, listed loans, and defaults from the deployment file", () => {
    const file = writeDeployment(
      deployment({ loans: [ESCROW, { escrow: COVER }] }),
    );
    const config = resolveConfig(
      { deploymentPath: file },
      { KEEPER_SECRET: "Ssecret-value-not-real" },
    );
    expect(config.network).toBe("local");
    expect(config.rpcUrl).toBe("http://127.0.0.1:8100/soroban/rpc");
    expect(config.networkPassphrase).toBe(NETWORK_DEFAULTS.local.networkPassphrase);
    expect(config.cover).toBe(COVER);
    expect(config.pool).toBe(POOL);
    expect(config.gated).toBe(GATED);
    expect(config.listedLoans).toEqual([ESCROW, COVER]);
    expect(config.maxTopup).toBe(0n);
    expect(config.restartAuctions).toBe(false);
    expect(config.intervalMs).toBe(15_000);
    expect(config.key).toEqual({ kind: "secret", secret: "Ssecret-value-not-real" });
  });

  it("infers testnet from an explicit deployment file and uses testnet defaults when needed", () => {
    const file = writeDeployment(
      deployment({
        network: "testnet",
        rpcUrl: undefined,
        networkPassphrase: undefined,
      }),
    );
    const config = resolveConfig(
      { deploymentPath: file },
      { KEEPER_IDENTITY: "perihelion-keeper" },
    );
    expect(config.network).toBe("testnet");
    expect(config.rpcUrl).toBe(NETWORK_DEFAULTS.testnet.rpcUrl);
    expect(config.networkPassphrase).toBe(NETWORK_DEFAULTS.testnet.networkPassphrase);
    expect(config.key).toEqual({
      kind: "identity",
      identity: "perihelion-keeper",
      stellarBin: "stellar",
    });
  });

  it("lets CLI flags and env override RPC, interval, max top-up, identity, and stellar binary", () => {
    const file = writeDeployment(deployment());
    const config = resolveConfig(
      {
        deploymentPath: file,
        rpcUrl: "https://rpc.example.org",
        intervalMs: "2500",
        maxTopup: "77",
        identity: "flag-id",
      },
      { STELLAR_BIN: "/opt/stellar", KEEPER_MAX_TOPUP: "99", KEEPER_INTERVAL_MS: "10" },
    );
    expect(config.rpcUrl).toBe("https://rpc.example.org");
    expect(config.intervalMs).toBe(2500);
    expect(config.maxTopup).toBe(77n);
    expect(config.key).toEqual({
      kind: "identity",
      identity: "flag-id",
      stellarBin: "/opt/stellar",
    });
  });

  it("defaults restart auctions off and accepts only an explicit opt-in", () => {
    const file = writeDeployment(deployment());
    const off = resolveConfig({ deploymentPath: file }, { KEEPER_SECRET: "Sx" });
    expect(off.restartAuctions).toBe(false);
    const envOn = resolveConfig(
      { deploymentPath: file },
      { KEEPER_SECRET: "Sx", KEEPER_RESTART_AUCTIONS: "true" },
    );
    expect(envOn.restartAuctions).toBe(true);
    const flagOff = resolveConfig(
      { deploymentPath: file, restartAuctions: "false" },
      { KEEPER_SECRET: "Sx", KEEPER_RESTART_AUCTIONS: "true" },
    );
    expect(flagOff.restartAuctions).toBe(false);
    expect(() =>
      resolveConfig(
        { deploymentPath: file },
        { KEEPER_SECRET: "Sx", KEEPER_RESTART_AUCTIONS: "sometimes" },
      ),
    ).toThrow(/restart auctions must be/);
  });

  it("acts on every loan unless KEEPER_ONLY_ESCROWS names some, and refuses an empty list", () => {
    const file = writeDeployment(deployment());
    const resolve = (only?: string) =>
      resolveConfig(
        { deploymentPath: file },
        { KEEPER_SECRET: "Sx", ...(only === undefined ? {} : { KEEPER_ONLY_ESCROWS: only }) },
      );
    expect(resolve().onlyEscrows).toBeNull();
    expect(resolve(` ${ESCROW} , ${ESCROW}`).onlyEscrows).toEqual([ESCROW]);
    expect(describeConfig(resolve(ESCROW))).toContain(`onlyEscrows=${ESCROW}`);
    expect(describeConfig(resolve())).toContain("onlyEscrows=all");
    expect(() => resolve(" ")).toThrow(/names no escrow/);
    expect(() => resolve("loanK")).toThrow(/not a valid contract id/);
  });

  it("prefers KEEPER_SECRET over KEEPER_IDENTITY", () => {
    const file = writeDeployment(deployment());
    const config = resolveConfig(
      { deploymentPath: file },
      { KEEPER_SECRET: "Senv-secret", KEEPER_IDENTITY: "ignored-id" },
    );
    expect(config.key).toEqual({ kind: "secret", secret: "Senv-secret" });
  });

  it("rejects missing keys, mismatched networks, missing files, and bad contracts", () => {
    const file = writeDeployment(deployment());
    expect(() => resolveConfig({ deploymentPath: file }, {})).toThrow(
      /KEEPER_SECRET or KEEPER_IDENTITY/,
    );
    expect(() =>
      resolveConfig({ deploymentPath: file, network: "testnet" }, { KEEPER_SECRET: "Sx" }),
    ).toThrow(/is for network "local"/);
    expect(() =>
      resolveConfig({ deploymentPath: path.join(tmpdir(), "missing-keeper.json") }, { KEEPER_SECRET: "Sx" }),
    ).toThrow(/cannot read deployment file/);
    const bad = writeDeployment(deployment({ contracts: { cover: "nope", pool: POOL } }));
    expect(() => resolveConfig({ deploymentPath: bad }, { KEEPER_SECRET: "Sx" })).toThrow(
      /contracts.cover/,
    );
    const badGated = writeDeployment(
      deployment({ contracts: { cover: COVER, pool: POOL, gated: "nope" } }),
    );
    expect(() => resolveConfig({ deploymentPath: badGated }, { KEEPER_SECRET: "Sx" })).toThrow(
      /contracts.gated/,
    );
    const noContracts = writeDeployment({ network: "local" });
    expect(() => resolveConfig({ deploymentPath: noContracts }, { KEEPER_SECRET: "Sx" })).toThrow(
      /missing contracts/,
    );
  });

  it("allows watch-only mode without a key and refuses a keeper top-up", () => {
    const file = writeDeployment(deployment());
    const config = resolveConfig(
      { deploymentPath: file, watchOnly: "true" },
      {},
    );
    expect(config.watchOnly).toBe(true);
    expect(config.key).toEqual({ kind: "none" });
    const text = describeConfig(config);
    expect(text).toContain("key=none(watch-only)");
    expect(text).toContain("watchOnly=true");
    expect(() =>
      resolveConfig(
        { deploymentPath: file, watchOnly: "true", maxTopup: "1" },
        {},
      ),
    ).toThrow(/watch-only.*top-up/i);
    expect(() =>
      resolveConfig({ deploymentPath: file }, {}),
    ).toThrow(/KEEPER_SECRET or KEEPER_IDENTITY/);
  });

  it("accepts KEEPER_WATCH_ONLY=true from the environment", () => {
    const file = writeDeployment(deployment());
    const config = resolveConfig(
      { deploymentPath: file },
      { KEEPER_WATCH_ONLY: "true" },
    );
    expect(config.watchOnly).toBe(true);
    expect(config.key).toEqual({ kind: "none" });
    expect(() =>
      resolveConfig({ deploymentPath: file }, { KEEPER_WATCH_ONLY: "maybe" }),
    ).toThrow(/watch only/);
  });

  it("never prints the keeper secret in its description", () => {
    const file = writeDeployment(deployment());
    const config = resolveConfig(
      { deploymentPath: file },
      { KEEPER_SECRET: "Snever-print-this-secret" },
    );
    const text = describeConfig(config);
    expect(text).not.toContain("Snever-print-this-secret");
    expect(text).toContain("key=env:KEEPER_SECRET");
    expect(text).toContain(`cover=${COVER}`);
    expect(text).toContain("redeemers=0");
  });

  it("never prints RPC credentials, paths or query tokens in its description", () => {
    const file = writeDeployment(
      deployment({
        rpcUrl: "https://user:password@rpc.example.com:8443/v1/secret-key-path?api_key=SECRET123",
      }),
    );
    const config = resolveConfig(
      { deploymentPath: file },
      { KEEPER_SECRET: "Senv-secret" },
    );
    const text = describeConfig(config);
    expect(text).not.toContain("SECRET123");
    expect(text).not.toContain("secret-key-path");
    expect(text).not.toContain("password");
    expect(text).not.toContain("user");
    expect(text).toContain("rpc=https://rpc.example.com:8443");
  });

  it("collects redeemer candidates from deployment redeemers, roles, and KEEPER_REDEEMERS", () => {
    const roleAddress = Keypair.random().publicKey();
    const explicitAddress = Keypair.random().publicKey();
    const envAddress = Keypair.random().publicKey();
    const file = writeDeployment(
      deployment({
        redeemers: [explicitAddress, explicitAddress],
        roles: { admin: roleAddress, label: "not-an-address", cover: COVER },
      }),
    );
    const config = resolveConfig(
      { deploymentPath: file },
      {
        KEEPER_SECRET: "Sx",
        KEEPER_REDEEMERS: ` ${envAddress}, ${explicitAddress} ,,`,
      },
    );
    expect(config.redeemers).toEqual([explicitAddress, roleAddress, COVER, envAddress]);
  });

  it("accepts an empty or missing KEEPER_REDEEMERS list", () => {
    const file = writeDeployment(deployment());
    expect(
      resolveConfig({ deploymentPath: file }, { KEEPER_SECRET: "Sx", KEEPER_REDEEMERS: " , " })
        .redeemers,
    ).toEqual([]);
  });

  it("rejects malformed redeemer addresses in the deployment file and environment", () => {
    const badFile = writeDeployment(deployment({ redeemers: ["GNOT-VALID"] }));
    expect(() =>
      resolveConfig({ deploymentPath: badFile }, { KEEPER_SECRET: "Sx" }),
    ).toThrow(/deployment redeemer is not a valid address/);

    const badList = writeDeployment(deployment({ redeemers: "nope" }));
    expect(() => resolveConfig({ deploymentPath: badList }, { KEEPER_SECRET: "Sx" })).toThrow(
      /deployment redeemers must be an array/,
    );

    const goodFile = writeDeployment(deployment());
    expect(() =>
      resolveConfig(
        { deploymentPath: goodFile },
        { KEEPER_SECRET: "Sx", KEEPER_REDEEMERS: "GNOT-VALID" },
      ),
    ).toThrow(/KEEPER_REDEEMERS entry is not a valid address/);
  });
});

describe("key loading", () => {
  it("loads a keypair from a secret env value", () => {
    const expected = Keypair.random();
    const pair = loadKeeperKeypair({ kind: "secret", secret: expected.secret() });
    expect(pair.address).toBe(expected.publicKey());
  });

  it("loads a keypair through stellar-cli identity lookup", () => {
    const expected = Keypair.random();
    let called: { bin: string; args: readonly string[] } | null = null;
    const pair = loadKeeperKeypair(
      { kind: "identity", identity: "keeper-one", stellarBin: "/usr/local/bin/stellar" },
      (bin, args) => {
        called = { bin, args };
        return `${expected.secret()}\n`;
      },
    );
    expect(called).toEqual({
      bin: "/usr/local/bin/stellar",
      args: ["keys", "secret", "keeper-one"],
    });
    expect(pair.address).toBe(expected.publicKey());
  });

  it("rejects invalid secrets without echoing them", () => {
    const bogus = "Snot-a-valid-secret-value";
    let message = "";
    try {
      loadKeeperKeypair({ kind: "secret", secret: bogus });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("not a valid Stellar secret key");
    expect(message).not.toContain(bogus);
  });

  it("reports identity lookup failures and empty values", () => {
    expect(() => loadKeeperKeypair({ kind: "secret", secret: "  " })).toThrow(/empty/);
    expect(() =>
      loadKeeperKeypair({ kind: "identity", identity: "  ", stellarBin: "stellar" }),
    ).toThrow(/identity name is empty/);
    expect(() =>
      loadKeeperKeypair(
        { kind: "identity", identity: "missing", stellarBin: "stellar" },
        () => {
          throw new Error("no identity");
        },
      ),
    ).toThrow(/could not read stellar-cli identity "missing"/);
    expect(() =>
      loadKeeperKeypair(
        { kind: "identity", identity: "blank", stellarBin: "stellar" },
        () => "\n",
      ),
    ).toThrow(/empty secret/);
  });
});

describe("CLI argument parsing", () => {
  it("parses mode and value flags", () => {
    expect(
      parseArgs([
        "once",
        "--network",
        "testnet",
        "--rpc-url",
        "https://rpc",
        "--deployment",
        "d.json",
        "--identity",
        "id",
        "--interval-ms",
        "1000",
        "--max-topup",
        "5",
        "--restart-auctions",
        "true",
      ]),
    ).toEqual({
      mode: "once",
      overrides: {
        network: "testnet",
        rpcUrl: "https://rpc",
        deploymentPath: "d.json",
        identity: "id",
        intervalMs: "1000",
        maxTopup: "5",
        restartAuctions: "true",
      },
      help: false,
    });
    expect(parseArgs(["watch"]).mode).toBe("watch");
    expect(parseArgs(["--help"])).toEqual({ mode: null, overrides: {}, help: true });
  });

  it("rejects unknown modes, unknown options, and missing values", () => {
    expect(() => parseArgs(["loop"])).toThrow(/unknown mode/);
    expect(() => parseArgs(["once", "--bogus", "1"])).toThrow(/unknown option/);
    expect(() => parseArgs(["once", "--network"])).toThrow(/needs a value/);
  });
});
