import { describe, expect, it } from "vitest";
import { formatOraclePrice } from "./format";
import type { Deployment } from "./deployment";
import { parseEvidence } from "./evidence";
import { parseLoanEvidence } from "./loan-evidence";
import loanEvidenceFixture from "./fixtures/loan-evidence-local.json";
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
    expect(formatOraclePrice(100_000_000_000_000n, 14)).toBe("1.00");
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
    governor: "CAV65UVWOSUBTY3FOKTKTZD3AJ3XYCQXPCV32WRUSMILME3OVN3HV6OS",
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
      admin: DEPLOYMENT.contracts.governor ?? null,
    },
    governor: {
      note: DEPLOYMENT.contracts.note,
      cash: DEPLOYMENT.contracts.usdc,
    },
    note: { name: "Note", symbol: "NOTE", decimals: 7 },
    noteReserve: { applied: null, queued },
    oracle: { base: null, decimals: 14, resolution: 300, prices: [] },
    coverAuthorized: null,
    coverConfig: {
      pool: DEPLOYMENT.contracts.pool,
      gated: DEPLOYMENT.contracts.gated,
      note: DEPLOYMENT.contracts.note,
      cash: DEPLOYMENT.contracts.usdc,
      governor: DEPLOYMENT.contracts.governor ?? "",
    },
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
    expect(readiness.demo.detail).toContain("pending:");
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

  it("counts the demo as recorded from public loan evidence, never from a local file", () => {
    const demo = (raw: unknown) =>
      deriveMarketReadiness({
        deployment: DEPLOYMENT,
        overview: null,
        market: null,
        loanEvidence: parseLoanEvidence(raw),
      }).demo;
    const { fixtureNote: _note, ...withoutNote } = loanEvidenceFixture;
    expect(demo({ ...withoutNote, network: "testnet" })).toEqual({
      status: "recorded",
      detail: "4 covered loans have run on Stellar testnet.",
      redemptionPending: false,
    });
    expect(demo(loanEvidenceFixture).status).toBe("pending");
    expect(demo(null).status).toBe("pending");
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
    expect(operational.origination.blockers).toEqual([]);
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

  it("blocks origination on mismatched or unknown governor wiring and stale authorization", () => {
    const base = {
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
    };
    const wrongAdmin = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ...base,
        pool: { ...overview(base).pool, admin: "COTHER" },
      }),
      market: null,
    });
    expect(wrongAdmin.origination.ready).toBe(false);
    expect(wrongAdmin.origination.blockers).toContain(
      "Pool admin is not the pool governor",
    );

    const wrongGovernor = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ...base,
        governor: {
          note: DEPLOYMENT.contracts.usdc,
          cash: DEPLOYMENT.contracts.note,
        },
      }),
      market: null,
    });
    expect(wrongGovernor.origination.blockers).toContain(
      "Governor NOTE configuration does not match the cover's NOTE",
    );
    expect(wrongGovernor.origination.blockers).toContain(
      "Governor cash configuration does not match the cover's cash",
    );

    const unknownWiring = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ...base,
        pool: { ...overview(base).pool, admin: null },
        governor: { note: null, cash: null },
      }),
      market: null,
    });
    expect(unknownWiring.origination.blockers).toEqual(
      expect.arrayContaining([
        "Pool admin is unknown",
        "Governor NOTE configuration is unknown",
        "Governor cash configuration is unknown",
      ]),
    );

    // The dashboard's current authorization read failing stays unknown instead
    // of falling back to the older preview's true value.
    const stale = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview(base),
      market: {
        ledger: 1,
        ledgerTime: 1,
        pooledNotes: 0n,
        pooledGated: 0n,
        pendingNotes: 0n,
        secondsPerLedger: 5,
        poolStatus: 0,
        noteReserve: appliedReserve(),
        usdcReserve: appliedReserve(),
        gatedAdmin: null,
        coverAuthorized: null,
        poolAdmin: DEPLOYMENT.contracts.governor ?? null,
        governorNote: DEPLOYMENT.contracts.note,
        governorCash: DEPLOYMENT.contracts.usdc,
        coverConfig: {
          pool: DEPLOYMENT.contracts.pool,
          gated: DEPLOYMENT.contracts.gated,
          note: DEPLOYMENT.contracts.note,
          cash: DEPLOYMENT.contracts.usdc,
          governor: DEPLOYMENT.contracts.governor ?? "",
        },
      },
    });
    expect(stale.authorization).toBe("unknown");
    expect(stale.origination.ready).toBe(false);
    expect(stale.origination.blockers).toContain(
      "Cover authorization on GATED is unknown",
    );
  });

  it("does not call the contracts deployed when neither read reached the governor", () => {
    const read = (governorNote: string | null) =>
      deriveMarketReadiness({
        deployment: DEPLOYMENT,
        overview: null,
        market: {
          ledger: 1,
          ledgerTime: 1,
          pooledNotes: 0n,
          pooledGated: 0n,
          pendingNotes: 0n,
          secondsPerLedger: 5,
          poolStatus: 0,
          noteReserve: appliedReserve(),
          usdcReserve: appliedReserve(),
          gatedAdmin: null,
          coverAuthorized: true,
          poolAdmin: DEPLOYMENT.contracts.governor ?? null,
          governorNote,
          governorCash: governorNote === null ? null : DEPLOYMENT.contracts.usdc,
          coverConfig: null,
        },
      });
    const unread = read(null);
    expect(unread.deployment.governor).toBeNull();
    expect(unread.deployment.allCore).toBeNull();
    expect(unread.origination.blockers).toContain("Pool governor state is unknown");
    expect(unread.origination.blockers).not.toContain("Pool governor is not deployed");
    expect(read(DEPLOYMENT.contracts.note).deployment.allCore).toBe(true);
  });

  it("requires structured verified completion outcomes tied to matching transactions", () => {
    const listed = deriveMarketReadiness({
      deployment: { ...DEPLOYMENT, loans: [{ escrow: "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU" }] },
      overview: null,
      market: null,
    });
    expect(listed.demo.status).toBe("pending");

    const repayHash = "a".repeat(64);
    const exitHash = "b".repeat(64);
    const redeemHash = "c".repeat(64);
    const openHash = "d".repeat(64);
    function demoEvidence(options: {
      aOutcome?: unknown;
      aTransactionKind?: string;
      bOutcome?: unknown;
      bTransactionKind?: string;
      redemptionOutcome?: unknown;
      redemptionKind?: string;
      redemptionTx?: string;
    } = {}) {
      return parseEvidence({
        network: "testnet",
        loans: {
          A: {
            status: "recorded",
            verified: true,
            cells: { exit: "Repayment", borrowed: "17 USDC" },
            transactions: [
              {
                label: options.aTransactionKind === "open" ? "Open loan" : "Repay",
                txHash: options.aTransactionKind === "open" ? openHash : repayHash,
                network: "testnet",
                verified: true,
                kind: options.aTransactionKind ?? "repayment",
              },
            ],
            outcomes: {
              repayment: options.aOutcome ?? {
                status: "completed",
                txHash: repayHash,
                verified: true,
              },
            },
          },
          B: {
            status: "recorded",
            verified: true,
            cells: {
              exit: "Liquidation and settlement",
              redemption: "Completed: 17.5 GATED paid",
            },
            transactions: [
              {
                label: "Exit",
                txHash: exitHash,
                network: "testnet",
                verified: true,
                kind: options.bTransactionKind ?? "liquidation",
              },
              {
                label: "Redeem",
                txHash: options.redemptionTx ?? redeemHash,
                network: "testnet",
                verified: true,
                kind: options.redemptionKind ?? "redemption",
              },
            ],
            outcomes: {
              liquidation: options.bOutcome ?? {
                status: "completed",
                txHash: exitHash,
                verified: true,
              },
              redemption: options.redemptionOutcome ?? {
                status: "completed",
                txHash: redeemHash,
                verified: true,
              },
            },
          },
        },
      });
    }
    const statusOf = (raw: ReturnType<typeof parseEvidence>) =>
      deriveMarketReadiness({
        deployment: DEPLOYMENT,
        overview: null,
        market: null,
        evidence: raw,
      });

    const evidence = demoEvidence();
    expect(evidence.loaded).toBe(true);
    expect(statusOf(evidence).demo.status).toBe("recorded");

    const wrongNetwork = deriveMarketReadiness({
      deployment: {
        ...DEPLOYMENT,
        network: "local",
        networkPassphrase: "Standalone Network ; February 2017",
      },
      overview: null,
      market: null,
      evidence,
    });
    expect(wrongNetwork.demo.status).toBe("pending");

    const settlement = parseEvidence({
      network: "testnet",
      loans: {
        A: {
          status: "recorded",
          verified: true,
          transactions: [
            { label: "Repay", txHash: repayHash, kind: "repayment", verified: true },
          ],
          outcomes: {
            repayment: { status: "completed", txHash: repayHash, verified: true },
          },
        },
        B: {
          status: "recorded",
          verified: true,
          transactions: [
            { label: "Settle", txHash: exitHash, kind: "settlement", verified: true },
            { label: "Redeem", txHash: redeemHash, kind: "redemption", verified: true },
          ],
          outcomes: {
            settlement: { status: "completed", txHash: exitHash, verified: true },
            redemption: { status: "completed", txHash: redeemHash, verified: true },
          },
        },
      },
    });
    expect(statusOf(settlement).demo.status).toBe("recorded");

    expect(
      statusOf(demoEvidence({ redemptionOutcome: { status: "failed", txHash: redeemHash, verified: true } })).demo.status,
    ).toBe("pending");
    expect(
      statusOf(demoEvidence({ redemptionOutcome: { status: "cancelled", txHash: redeemHash, verified: true } })).demo.status,
    ).toBe("pending");
    expect(
      statusOf(demoEvidence({ aOutcome: { status: "pending", verified: true } })).demo.status,
    ).toBe("pending");
    expect(
      statusOf(demoEvidence({ redemptionOutcome: { status: "completed", txHash: redeemHash } })).demo.status,
    ).toBe("recorded");
    // A repayment outcome pointing at an opening transaction does not count.
    expect(
      statusOf(
        demoEvidence({
          aOutcome: { status: "completed", txHash: openHash, verified: true },
          aTransactionKind: "open",
        }),
      ).demo.status,
    ).toBe("pending");
    // A completed outcome whose hash does not match any transaction does not count.
    expect(
      statusOf(
        demoEvidence({
          redemptionTx: "e".repeat(64),
        }),
      ).demo.status,
    ).toBe("pending");
    expect(
      statusOf(demoEvidence({ redemptionOutcome: { status: "completed", verified: true } })).demo.status,
    ).toBe("pending");
    expect(
      statusOf(demoEvidence({ bOutcome: { status: "failed", txHash: exitHash, verified: true } })).demo.status,
    ).toBe("pending");
  });

  it("blocks origination when the cover instance configuration is unknown or mismatched", () => {
    const base = {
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
    };
    const matching = {
      pool: DEPLOYMENT.contracts.pool,
      gated: DEPLOYMENT.contracts.gated,
      note: DEPLOYMENT.contracts.note,
      cash: DEPLOYMENT.contracts.usdc,
      governor: DEPLOYMENT.contracts.governor ?? "",
    };
    const unknown = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({ ...base, coverConfig: null }),
      market: null,
    });
    expect(unknown.origination.ready).toBe(false);
    expect(unknown.origination.blockers).toContain(
      "Cover configuration is unknown",
    );

    const wrongPool = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ...base,
        coverConfig: { ...matching, pool: "COTHERPOOL" },
      }),
      market: null,
    });
    expect(wrongPool.origination.blockers).toContain(
      "Cover pool configuration does not match the deployment pool",
    );

    const wrongWiring = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ...base,
        coverConfig: {
          ...matching,
          governor: "COTHERGOV",
          note: DEPLOYMENT.contracts.usdc,
          cash: DEPLOYMENT.contracts.note,
          gated: DEPLOYMENT.contracts.usdc,
        },
      }),
      market: null,
    });
    expect(wrongWiring.origination.blockers).toEqual(
      expect.arrayContaining([
        "Cover GATED configuration does not match the deployment GATED",
        "Cover governor configuration does not match the deployment governor",
        "Cover NOTE configuration does not match the deployment NOTE",
        "Cover cash configuration does not match the deployment USDC",
        "Cover governor configuration does not match the current pool admin",
        "Cover NOTE configuration does not match the governor's NOTE",
        "Cover cash configuration does not match the governor's cash",
      ]),
    );

    // A current market read with an unknown cover configuration stays blocked.
    const currentUnknown = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview(base),
      market: {
        ledger: 1,
        ledgerTime: 1,
        pooledNotes: 0n,
        pooledGated: 0n,
        pendingNotes: 0n,
        secondsPerLedger: 5,
        poolStatus: 0,
        noteReserve: appliedReserve(),
        usdcReserve: appliedReserve(),
        gatedAdmin: null,
        coverAuthorized: true,
        poolAdmin: DEPLOYMENT.contracts.governor ?? null,
        governorNote: DEPLOYMENT.contracts.note,
        governorCash: DEPLOYMENT.contracts.usdc,
        coverConfig: null,
      },
    });
    expect(currentUnknown.origination.ready).toBe(false);
    expect(currentUnknown.origination.blockers).toContain(
      "Cover configuration is unknown",
    );
  });

  it("blocks origination when the NOTE lending factor is unknown", () => {
    const readiness = deriveMarketReadiness({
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
        noteReserve: { applied: null, queued: null },
        coverAuthorized: true,
      }),
      market: null,
    });
    expect(readiness.origination.ready).toBe(false);
    expect(readiness.origination.blockers).toContain(
      "NOTE lending factor is unknown",
    );
  });

  it("blocks origination when the price feed has fewer than 14 decimals or is unknown", () => {
    const base = {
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
    };
    const seven = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ...base,
        oracle: { base: null, decimals: 7, resolution: 300, prices: [] },
      }),
      market: null,
    });
    expect(seven.origination.ready).toBe(false);
    expect(seven.origination.blockers).toContain(
      "Pool oracle has 7 decimals; the cover needs at least 14",
    );

    const unknown = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ...base,
        oracle: { base: null, decimals: null, resolution: 300, prices: [] },
      }),
      market: null,
    });
    expect(unknown.origination.ready).toBe(false);
    expect(unknown.origination.blockers).toContain(
      "Pool oracle decimals are unknown",
    );

    const fourteen = deriveMarketReadiness({
      deployment: DEPLOYMENT,
      overview: overview({
        ...base,
        oracle: { base: null, decimals: 14, resolution: 300, prices: [] },
      }),
      market: null,
    });
    expect(fourteen.origination.ready).toBe(true);
  });
});
