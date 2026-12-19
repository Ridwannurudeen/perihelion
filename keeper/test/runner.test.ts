import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { ResolvedConfig } from "../src/config";
import type { Logger } from "../src/logger";
import { runWatch, type CycleReport, type KeeperRuntime } from "../src/runner";

const REPORT = { txHashes: [], errors: [] } as unknown as CycleReport;

function loggerInto(lines: string[]): Logger {
  return {
    info: (message) => lines.push(`INFO ${message}`),
    warn: (message) => lines.push(`WARN ${message}`),
    error: (message) => lines.push(`ERROR ${message}`),
  };
}

function runtime(lines: string[], intervalMs = 1234): KeeperRuntime {
  const pair = Keypair.random();
  return {
    config: { intervalMs } as ResolvedConfig,
    keypair: pair,
    address: pair.publicKey(),
    logger: loggerInto(lines),
  };
}

describe("watch loop", () => {
  it("runs one cycle, waits the configured interval, and stops on abort", async () => {
    const controller = new AbortController();
    const lines: string[] = [];
    const sleeps: number[] = [];
    let cycles = 0;
    await runWatch(
      runtime(lines),
      controller.signal,
      async (ms) => {
        sleeps.push(ms);
        controller.abort();
      },
      async () => {
        cycles += 1;
        return REPORT;
      },
    );
    expect(cycles).toBe(1);
    expect(sleeps).toEqual([1234]);
    expect(lines.join("\n")).toContain("waiting intervalMs=1234");
    expect(lines.join("\n")).toContain("watch stopped");
  });

  it("logs a failed cycle and keeps watching", async () => {
    const controller = new AbortController();
    const lines: string[] = [];
    let cycles = 0;
    let sleeps = 0;
    await runWatch(
      runtime(lines),
      controller.signal,
      async () => {
        sleeps += 1;
        if (sleeps === 2) controller.abort();
      },
      async () => {
        cycles += 1;
        if (cycles === 1) throw new Error("rpc unavailable");
        return REPORT;
      },
    );
    expect(cycles).toBe(2);
    expect(sleeps).toBe(2);
    expect(lines.join("\n")).toContain("cycle failed: rpc unavailable");
  });

  it("does not run a cycle when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const lines: string[] = [];
    let cycles = 0;
    await runWatch(
      runtime(lines),
      controller.signal,
      async () => undefined,
      async () => {
        cycles += 1;
        return REPORT;
      },
    );
    expect(cycles).toBe(0);
    expect(lines).toContain("INFO watch stopped");
  });
});
