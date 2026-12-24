import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveLogLimit } from "../src/config";
import { limitLogSize, type Logger } from "../src/logger";
import { runWatch, type CycleReport } from "../src/runner";
import { StandInRpc } from "./stand-in-rpc";

let dir: string;
let file: string;
const warnings: string[] = [];
const logger: Logger = {
  info: () => undefined,
  warn: (message) => void warnings.push(message),
  error: () => undefined,
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "keeper-log-"));
  file = path.join(dir, "keeper.log");
  warnings.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("KEEPER_LOG_MAX_BYTES", () => {
  it("is off by default", () => {
    expect(resolveLogLimit({})).toBeNull();
    expect(resolveLogLimit({ KEEPER_LOG_FILE: "keeper.log" })).toBeNull();
  });

  it("limits the file that keeper-run.sh names", () => {
    expect(
      resolveLogLimit({
        KEEPER_LOG_MAX_BYTES: "50000000",
        KEEPER_LOG_FILE: "keeper.log",
      }),
    ).toEqual({ file: "keeper.log", maxBytes: 50_000_000 });
  });

  it.each(["50", "999999", "50MB", "-1", "1e9"])("refuses %s", (value) => {
    expect(() =>
      resolveLogLimit({
        KEEPER_LOG_MAX_BYTES: value,
        KEEPER_LOG_FILE: "keeper.log",
      }),
    ).toThrow(
      "KEEPER_LOG_MAX_BYTES must be a whole number of at least 1000000",
    );
  });

  it("refuses a limit without a log file", () => {
    expect(() => resolveLogLimit({ KEEPER_LOG_MAX_BYTES: "1000000" })).toThrow(
      "keeper-run.sh",
    );
  });
});

describe("limitLogSize", () => {
  it("leaves a log below the limit alone", () => {
    writeFileSync(file, "x".repeat(99));
    expect(limitLogSize({ file, maxBytes: 100 }, logger)).toBe(false);
    expect(readFileSync(file, "utf8")).toHaveLength(99);
    expect(existsSync(`${file}.1`)).toBe(false);
  });

  it("moves a full log to one old file and replaces the older one", () => {
    for (const text of ["first", "second"]) {
      writeFileSync(file, text.repeat(50));
      expect(limitLogSize({ file, maxBytes: 100 }, logger)).toBe(true);
      expect(readFileSync(`${file}.1`, "utf8")).toBe(text.repeat(50));
      expect(readFileSync(file, "utf8")).toBe("");
    }
    expect(existsSync(`${file}.2`)).toBe(false);
  });

  it("keeps every line and says so when the old file cannot be written", () => {
    writeFileSync(file, "x".repeat(200));
    mkdirSync(`${file}.1`);
    expect(limitLogSize({ file, maxBytes: 100 }, logger)).toBe(false);
    expect(readFileSync(file, "utf8")).toHaveLength(200);
    expect(warnings).toEqual([
      expect.stringContaining("the log keeps growing"),
    ]);
  });
});

describe("watch with a log limit", () => {
  it("moves the log only between cycles and then writes every loan again", async () => {
    writeFileSync(file, "x".repeat(200));
    const controller = new AbortController();
    const runtime = new StandInRpc().runtime([]);
    const seen: Array<[number, number]> = [];
    await runWatch(
      { ...runtime, logger, logLimit: { file, maxBytes: 100 } },
      controller.signal,
      async () => undefined,
      async (watched) => {
        watched.loggedLoans ??= new Map();
        seen.push([readFileSync(file).length, watched.loggedLoans.size]);
        watched.loggedLoans.set("CLOAN", "text");
        if (seen.length === 3) controller.abort();
        return {} as CycleReport;
      },
    );
    expect(seen).toEqual([
      [200, 0],
      [0, 0],
      [0, 1],
    ]);
  });
});
