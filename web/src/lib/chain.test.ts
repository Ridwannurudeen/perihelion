import { Buffer } from "buffer";
import { Address, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  coverConfigFromStorage,
  horizonTrustline,
  mergeDashboardRest,
  parseCoverConfigNative,
  type DashboardData,
  type LoanEntry,
} from "./chain";

function contractAddress(fill: number): string {
  const bytes = new Uint8Array(32);
  bytes[31] = fill;
  return Address.contract(Buffer.from(bytes)).toString();
}

describe("Horizon trustline parsing", () => {
  const issuer = "GC4GH7OFK6YHRVY7CVE74QPGIKPDP7JB6P22H5OFZZAOUQ77I6CGNPJ6";
  const code = "TPROBE";
  const completeLine = {
    asset_type: "credit_alphanum12",
    asset_code: code,
    asset_issuer: issuer,
    balance: "1000.0000000",
    limit: "922337203685.4775807",
    selling_liabilities: "250.0000000",
    buying_liabilities: "125.0000000",
  };

  it("rejects incomplete account responses instead of reporting a missing trustline", () => {
    expect(() => horizonTrustline({}, code, issuer)).toThrow(
      "Horizon account response has no balances array",
    );
    expect(() =>
      horizonTrustline(
        {
          balances: [
            {
              asset_type: "credit_alphanum12",
              asset_code: code,
              asset_issuer: issuer,
              balance: "1000.0000000",
              limit: "922337203685.4775807",
              selling_liabilities: "0.0000000",
            },
          ],
        },
        code,
        issuer,
      ),
    ).toThrow("Horizon trustline response is missing selling or buying liabilities");
    expect(() =>
      horizonTrustline(
        {
          balances: [
            {
              asset_type: "credit_alphanum12",
              asset_code: code,
              asset_issuer: issuer,
              balance: "1000.0000000",
              limit: "922337203685.4775807",
              buying_liabilities: "0.0000000",
            },
          ],
        },
        code,
        issuer,
      ),
    ).toThrow("Horizon trustline response is missing selling or buying liabilities");
  });

  it("rejects balance entries that lack asset identification fields", () => {
    expect(() =>
      horizonTrustline(
        {
          balances: [
            {
              asset_type: "credit_alphanum12",
              asset_issuer: issuer,
              balance: "1000.0000000",
              limit: "922337203685.4775807",
              selling_liabilities: "0.0000000",
              buying_liabilities: "0.0000000",
            },
          ],
        },
        code,
        issuer,
      ),
    ).toThrow("Horizon account response has an incomplete balance entry");
    expect(() =>
      horizonTrustline(
        {
          balances: [
            {
              asset_type: "credit_alphanum12",
              asset_code: code,
              balance: "1000.0000000",
              limit: "922337203685.4775807",
              selling_liabilities: "0.0000000",
              buying_liabilities: "0.0000000",
            },
          ],
        },
        code,
        issuer,
      ),
    ).toThrow("Horizon account response has an incomplete balance entry");
  });

  it("parses balances and both liabilities from a complete response", () => {
    expect(
      horizonTrustline({ balances: [completeLine] }, code, issuer),
    ).toEqual({
      balance: 1000n * 10_000_000n,
      limit: 9223372036854775807n,
      sellingLiabilities: 250n * 10_000_000n,
      buyingLiabilities: 125n * 10_000_000n,
    });
    expect(horizonTrustline({ balances: [] }, code, issuer)).toBeNull();
  });

  const poolShare = {
    asset_type: "liquidity_pool_shares",
    liquidity_pool_id:
      "dd7b1ab831c273310ddbec6f97870aa83c2fc9bd3169f6407a3f3f0d8f7b43c9",
    balance: "12.5000000",
    limit: "1000.0000000",
    is_authorized: true,
  };

  it("skips liquidity-pool share entries next to a valid GATED trustline", () => {
    expect(
      horizonTrustline(
        { balances: [poolShare, completeLine] },
        code,
        issuer,
      ),
    ).toEqual({
      balance: 1000n * 10_000_000n,
      limit: 9223372036854775807n,
      sellingLiabilities: 250n * 10_000_000n,
      buyingLiabilities: 125n * 10_000_000n,
    });
  });

  it("reports a missing trustline when only liquidity-pool shares are held", () => {
    expect(horizonTrustline({ balances: [poolShare] }, code, issuer)).toBeNull();
  });

  it.each(["native", "liquidity_pool_shares"])(
    "ignores %s entries with matching extra asset identifiers",
    (assetType) => {
      const unrelatedBalance = {
        ...completeLine,
        asset_type: assetType,
        balance: "1.0000000",
      };
      expect(
        horizonTrustline({ balances: [unrelatedBalance] }, code, issuer),
      ).toBeNull();
      expect(
        horizonTrustline(
          { balances: [unrelatedBalance, completeLine] },
          code,
          issuer,
        ),
      ).toEqual({
        balance: 1000n * 10_000_000n,
        limit: 9223372036854775807n,
        sellingLiabilities: 250n * 10_000_000n,
        buyingLiabilities: 125n * 10_000_000n,
      });
    },
  );

  it("rejects unknown balance asset types as incomplete", () => {
    expect(() =>
      horizonTrustline(
        {
          balances: [
            {
              asset_type: "credit_alphanum12_unknown",
              asset_code: code,
              asset_issuer: issuer,
              balance: "1000.0000000",
              limit: "922337203685.4775807",
              selling_liabilities: "0.0000000",
              buying_liabilities: "0.0000000",
            },
          ],
        },
        code,
        issuer,
      ),
    ).toThrow("Horizon account response has an incomplete balance entry");
  });
});

describe("dashboard merge timestamp", () => {
  it("preserves the original observation timestamp through the final merge", () => {
    const first: LoanEntry = {
      escrow: "C1",
      snapshot: null,
      error: null,
    };
    const second: LoanEntry = {
      escrow: "C2",
      snapshot: null,
      error: null,
    };
    const partial = {
      fetchedAt: 1_700_000_000_000,
      loans: [first, { escrow: "C2", snapshot: null, error: null }],
    } as unknown as DashboardData;
    const merged = mergeDashboardRest(
      partial,
      partial.loans,
      new Map([["C2", second]]),
    );
    expect(merged.fetchedAt).toBe(1_700_000_000_000);
    expect(merged.loans).toEqual([first, second]);
  });

  it("decodes the cover Config entry from instance storage and rejects malformed values", () => {
    const pool = contractAddress(1);
    const gated = contractAddress(2);
    const note = contractAddress(3);
    const cash = contractAddress(4);
    const governor = contractAddress(5);
    const map = (entries: Array<[string, xdr.ScVal]>) =>
      xdr.ScVal.scvMap(
        entries.map(
          ([key, val]) =>
            new xdr.ScMapEntry({
              key: xdr.ScVal.scvSymbol(key),
              val,
            }),
        ),
      );
    const config = map([
      ["pool", new Address(pool).toScVal()],
      ["gated", new Address(gated).toScVal()],
      ["note", new Address(note).toScVal()],
      ["cash", new Address(cash).toScVal()],
      ["governor", new Address(governor).toScVal()],
    ]);
    const storage = [
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")]),
        val: config,
      }),
    ];
    expect(coverConfigFromStorage(storage)).toEqual({
      pool,
      gated,
      note,
      cash,
      governor,
    });
    expect(coverConfigFromStorage([])).toBeNull();
    expect(parseCoverConfigNative(null)).toBeNull();
    expect(parseCoverConfigNative({ pool, gated, note, cash })).toBeNull();
  });
});
