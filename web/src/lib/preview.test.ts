import { describe, expect, it } from "vitest";
import {
  drawPreviewKey,
  previewOpenEscrow,
  shownDrawPreview,
} from "./actions";
import type { Deployment } from "./deployment";

const DEPLOYMENT: Deployment = {
  network: "local",
  rpcUrl: "http://127.0.0.1:9/soroban/rpc",
  networkPassphrase: "Standalone Network ; February 2017",
  friendbotUrl: "http://127.0.0.1:9/friendbot",
  contracts: {
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    cover: "CDQMT2ZPNYGIA5THSBTP52QV7AYKX7NPAXKJRRAJ5MMQKTBW5ZJY3ICX",
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  },
  loans: [],
  titleEscrows: [],
};

const ESCROW = "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU";
const args = { collateral: 20_0000000n, borrow: 17_0000000n };

describe("draw preview identity and availability", () => {
  it("keys the preview by deployment, escrow, amounts and observation ledger", () => {
    const base = drawPreviewKey(DEPLOYMENT, ESCROW, args, 100);
    expect(drawPreviewKey(DEPLOYMENT, ESCROW, { ...args }, 100)).toBe(base);
    expect(drawPreviewKey(DEPLOYMENT, ESCROW, args, 101)).not.toBe(base);
    expect(
      drawPreviewKey(DEPLOYMENT, ESCROW, { ...args, borrow: 16_0000000n }, 100),
    ).not.toBe(base);
    expect(
      drawPreviewKey(
        DEPLOYMENT,
        "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO",
        args,
        100,
      ),
    ).not.toBe(base);
    expect(
      drawPreviewKey(
        {
          ...DEPLOYMENT,
          contracts: {
            ...DEPLOYMENT.contracts,
            cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
          },
        },
        ESCROW,
        args,
        100,
      ),
    ).not.toBe(base);
  });

  it("removes a stored result synchronously when the preview key changes", () => {
    const accepted = { status: "ok" as const };
    const stored = { key: "old-key", preview: accepted };
    expect(shownDrawPreview("new-key", stored)).toEqual({ status: "pending" });
    expect(shownDrawPreview("old-key", stored)).toBe(accepted);
    expect(shownDrawPreview(null, stored)).toBeNull();
  });

  it("distinguishes an unavailable RPC read from a simulation rejection", async () => {
    const preview = await previewOpenEscrow(DEPLOYMENT, ESCROW, args);
    expect(preview.status).toBe("unavailable");
  });
});
