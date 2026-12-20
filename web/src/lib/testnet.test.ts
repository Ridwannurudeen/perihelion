import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatOraclePrice } from "./format";
import type { Deployment } from "./deployment";
import { NetworkProvider } from "./network";
import { TestnetPreview } from "../components/TestnetPreview";
import {
  deriveMarketReadiness,
  formatShortDate,
  oracleAssetKey,
  parseQueuedReserveNative,
  unlockCountdown,
  type TestnetOverview,
} from "./testnet";

const QUEUED = {
  new_config: {
    c_factor: 9000000,
    decimals: 7,
    enabled: true,
    index: 2,
    l_factor: 0,
    max_util: 1,
    r_base: 100000,
    r_one: 500000,
    r_three: 15000000,
    r_two: 5000000,
    reactivity: 20,
    supply_cap: 170141183460469231731687303715884105727n,
    util: 0,
  },
  unlock_time: 1798292875n,
};

describe("queued reserve decoding", () => {
  it("parses Blend's QueuedReserveInit struct", () => {
    const parsed = parseQueuedReserveNative(QUEUED);
    expect(parsed.unlockTime).toBe(1798292875);
    expect(parsed.newConfig).toEqual({
      index: 2,
      decimals: 7,
      enabled: true,
      cFactor: 9000000,
      lFactor: 0,
      util: 0,
      maxUtil: 1,
      rBase: 100000,
      rOne: 500000,
      rTwo: 5000000,
      rThree: 15000000,
    });
  });

  it("rejects malformed entries instead of inventing numbers", () => {
    expect(() => parseQueuedReserveNative(null)).toThrow();
    expect(() =>
      parseQueuedReserveNative({ new_config: {}, unlock_time: 1n }),
    ).toThrow();
    expect(() =>
      parseQueuedReserveNative({ new_config: QUEUED.new_config }),
    ).toThrow();
  });
});

describe("testnet read-only formatting", () => {
  it("formats oracle prices by decimals", () => {
    expect(formatOraclePrice(10_000_000n, 7)).toBe("1.00");
    expect(formatOraclePrice(12_345_670n, 7)).toBe("1.234567");
    expect(formatOraclePrice(1_500_000n, 6)).toBe("1.50");
    expect(formatOraclePrice(0n, 7)).toBe("0.00");
    expect(formatOraclePrice(-25_000_000n, 7)).toBe("-2.50");
  });

  it("labels the unlock countdown", () => {
    expect(unlockCountdown(1000, 1000)).toEqual({
      unlocked: true,
      secondsLeft: 0,
      label: "timelock passed",
    });
    expect(unlockCountdown(1000 + 604_800, 1000)).toEqual({
      unlocked: false,
      secondsLeft: 604_800,
      label: "in 7d",
    });
    expect(unlockCountdown(1000 + 3720, 1000).label).toBe("in 1h 2m");
  });

  it("formats the unlock day", () => {
    expect(formatShortDate(1798292875)).toBe("26 Dec");
  });

  it("keys oracle assets by their union tag", () => {
    expect(
      oracleAssetKey({
        tag: "Stellar",
        values: ["CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU"],
      }),
    ).toBe("CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU");
    expect(oracleAssetKey({ tag: "Other", values: ["USD"] })).toBe("Other:USD");
  });
});

const DEPLOYMENT: Deployment = {
  network: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: "Test SDF Network ; September 2015",
  friendbotUrl: "https://friendbot.stellar.org",
  contracts: {
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    cover: "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
    oracle: "CDXAJLARN654GDOULJBIDXNSCPJRCWW2JNMKUA6R5WQUSMI74O2ID22B",
    titleDesk: "CCPAXTFSD2RVCKYVGNY6BKFHY2D2AMB2F3IU44DIGKGLNYE4HMO6YKEQ",
  },
  loans: [],
  titleEscrows: [],
  noteReserve: { unlockAt: "2026-12-26T13:47:55Z" },
};

function overview(overrides: Partial<TestnetOverview> = {}): TestnetOverview {
  const queued = parseQueuedReserveNative(QUEUED);
  return {
    ledger: 6_400_000,
    ledgerTime: 1_798_000_000, // before the 1,798,292,875 unlock
    deployed: {
      pool: true,
      note: true,
      cover: false,
      governor: false,
      oracle: true,
      titleDesk: true,
    },
    pool: {
      config: {
        bstop_rate: 2_000_000,
        max_positions: 4,
        min_collateral: 5_000_000n,
        oracle: DEPLOYMENT.contracts.oracle ?? "",
        status: 0,
      },
      reserves: [],
    },
    note: { name: "Note", symbol: "NOTE", decimals: 7 },
    noteReserve: { applied: null, queued },
    oracle: { base: null, decimals: 7, resolution: 300, prices: [] },
    coverAuthorized: null,
    fetchedAt: 1,
    rpcUrl: DEPLOYMENT.rpcUrl,
    ...overrides,
  };
}

function appliedReserve(): NonNullable<TestnetOverview["noteReserve"]["applied"]> {
  return {
    asset: DEPLOYMENT.contracts.note,
    config: {
      index: 2,
      decimals: 7,
      enabled: true,
      c_factor: 9_000_000,
      l_factor: 0,
      util: 0,
      max_util: 1,
      r_base: 100_000,
      r_one: 500_000,
      r_two: 5_000_000,
      r_three: 15_000_000,
      reactivity: 20,
      supply_cap: 170141183460469231731687303715884105727n,
    },
    data: {
      b_rate: 1_000_000_000_000n,
      d_rate: 1_000_000_000_000n,
      b_supply: 0n,
      d_supply: 0n,
      backstop_credit: 0n,
      ir_mod: 0n,
      last_time: 0n,
    },
    scalar: 10_000_000n,
  };
}

describe("market readiness states", () => {
  it("shows the queued reserve before its timelock", () => {
    const readiness = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview(),
      market: null,
    });
    expect(readiness.reserve.stage).toBe("queued");
    expect(readiness.reserve.unlocked).toBe(false);
    expect(readiness.reserve.unlockTime).toBe(1_798_292_875);
    expect(readiness.deployment.allCore).toBe(false);
    expect(readiness.authorization).toBe("unknown");
    expect(readiness.origination.ready).toBe(false);
    expect(readiness.nextCondition).toContain("queued");
    expect(readiness.demo.status).toBe("pending");
    expect(readiness.demo.detail).toContain("pending, runs 26");
  });

  it("distinguishes unlocked-but-not-applied, applied and partially deployed states", () => {
    const unlocked = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({ ledgerTime: 1_798_300_000 }),
      market: null,
    });
    expect(unlocked.reserve.stage).toBe("ready-to-apply");
    expect(unlocked.nextCondition).toContain("still needs to be applied");

    const applied = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ledgerTime: 1_798_300_000,
        noteReserve: { applied: appliedReserve(), queued: null },
      }),
      market: null,
    });
    expect(applied.reserve.stage).toBe("applied");
    expect(applied.origination.blockers).toContain("Cover is not deployed");
    expect(applied.origination.blockers).toContain("Pool governor is not deployed");

    const partial = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        deployed: {
          pool: true,
          note: true,
          cover: true,
          governor: false,
          oracle: true,
          titleDesk: true,
        },
        noteReserve: { applied: appliedReserve(), queued: null },
        coverAuthorized: false,
      }),
      market: null,
    });
    expect(partial.deployment.cover).toBe(true);
    expect(partial.deployment.governor).toBe(false);
    expect(partial.authorization).toBe("not-authorized");
    expect(partial.origination.ready).toBe(false);
    expect(partial.nextCondition).toBe("Pool governor is not deployed");
  });

  it("marks an operational market ready and keeps unknown reads unknown", () => {
    const operational = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        deployed: {
          pool: true,
          note: true,
          cover: true,
          governor: true,
          oracle: true,
          titleDesk: true,
        },
        noteReserve: { applied: appliedReserve(), queued: null },
        coverAuthorized: true,
      }),
      market: null,
    });
    expect(operational.origination.ready).toBe(true);
    expect(operational.nextCondition).toBeNull();
    expect(operational.authorization).toBe("authorized");

    const unavailable = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: null,
      market: null,
    });
    expect(unavailable.reserve.stage).toBe("unknown");
    expect(unavailable.deployment.allCore).toBeNull();
    expect(unavailable.authorization).toBe("unknown");
    expect(unavailable.origination.ready).toBe(false);
    expect(unavailable.demo.status).toBe("pending");
  });
});

function renderPreview(overview: TestnetOverview): string {
  const scene = createElement(TestnetPreview, {
    overview,
    deployment: DEPLOYMENT,
  });
  return renderToStaticMarkup(
    createElement(NetworkProvider, { deployment: DEPLOYMENT, children: scene }),
  );
}

describe("deterministic preview fixtures", () => {
  const applied = appliedReserve();

  it("renders queued, unlocked, applied and partially deployed fixtures distinctly", () => {
    const queued = renderPreview(overview());
    expect(queued).toContain("Market opens after the 26 Dec reserve unlock");
    expect(queued).toContain("queued");
    expect(queued).toContain("This preview is read only");
    expect(queued).toContain("Cover authorization");
    expect(queued).toContain("unknown");

    const unlocked = renderPreview(overview({ ledgerTime: 1_798_300_000 }));
    expect(unlocked).toContain("NOTE reserve unlocked and ready to apply");
    expect(unlocked).toContain("still needs to be applied");

    const appliedOnly = renderPreview(
      overview({
        ledgerTime: 1_798_300_000,
        noteReserve: { applied, queued: null },
      }),
    );
    expect(appliedOnly).toContain("NOTE reserve applied; cover and governor pending");

    const partial = renderPreview(
      overview({
        deployed: {
          pool: true,
          note: true,
          cover: true,
          governor: false,
          oracle: true,
          titleDesk: true,
        },
        noteReserve: { applied, queued: null },
        coverAuthorized: false,
      }),
    );
    expect(partial).toContain("Pool governor is not deployed");
    expect(partial).toContain("not authorized");
  });

  it("renders the operational fixture with origination ready and NOTE price guidance", () => {
    const operational = renderPreview(
      overview({
        deployed: {
          pool: true,
          note: true,
          cover: true,
          governor: true,
          oracle: true,
          titleDesk: true,
        },
        noteReserve: { applied, queued: null },
        coverAuthorized: true,
        oracle: {
          base: { tag: "Other", values: ["USD"] },
          decimals: 7,
          resolution: 300,
          prices: [
            {
              asset: { tag: "Stellar", values: [DEPLOYMENT.contracts.note] },
              price: {
                price: 9_000_000n,
                timestamp: 1_798_000_000n,
              },
            },
          ],
        },
      }),
    );
    expect(operational).toContain("Market contracts are deployed");
    expect(operational).toContain("NOTE");
    expect(operational).toContain(">0.90</strong> USD");
    expect(operational).toContain("observed 23 Dec 2026");
    expect(operational).toContain("ready");
  });
});
