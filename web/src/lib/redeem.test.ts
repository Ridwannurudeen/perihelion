import { describe, expect, it } from "vitest";
import { Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  REDEEM_DELAY_LEDGERS,
  formatDuration,
  parseRedeemRequest,
  pendingNotesFromStorage,
  pendingNotesStorageKey,
  pooledSupply,
  redeemCountdown,
  redeemState,
  redeemCancellationCopy,
  redeemStorageKey,
} from "./redeem";

const HOLDER = Keypair.random().publicKey();

it("labels cancellation as returning NOTE and restarting the full delay", () => {
  expect(redeemCancellationCopy).toContain("returns the burned NOTE");
  expect(redeemCancellationCopy).toContain("17,280 ledgers (about a day)");
});

describe("cover storage keys", () => {
  it("encodes Redeem(holder) as a [Symbol, Address] vec", () => {
    const key = redeemStorageKey(HOLDER);
    const items = key.vec();
    expect(items).not.toBeNull();
    expect(items?.[0]?.sym().toString()).toBe("Redeem");
    expect(items?.[1]?.switch().name).toBe("scvAddress");
  });

  it("encodes the unit variant PendingNotes as a one-symbol vec", () => {
    const items = pendingNotesStorageKey().vec();
    expect(items?.length).toBe(1);
    expect(items?.[0]?.sym().toString()).toBe("PendingNotes");
  });
});

describe("stored values", () => {
  it("parses a RedeemRequest struct", () => {
    const value = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("amount"),
        val: nativeToScVal(500n, { type: "i128" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("min_payout"),
        val: nativeToScVal(499n, { type: "i128" }),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("ready_ledger"),
        val: nativeToScVal(18_000, { type: "u32" }),
      }),
    ]);
    expect(parseRedeemRequest(value)).toEqual({
      amount: 500n,
      minPayout: 499n,
      readyLedger: 18_000,
    });
  });

  it("rejects a value that is not a RedeemRequest", () => {
    expect(() => parseRedeemRequest(xdr.ScVal.scvU32(1))).toThrow(
      "unexpected shape",
    );
  });

  it("reads PendingNotes from instance storage and treats absence as zero", () => {
    const entry = new xdr.ScMapEntry({
      key: pendingNotesStorageKey(),
      val: nativeToScVal(700n, { type: "i128" }),
    });
    const other = new xdr.ScMapEntry({
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("PooledNotes")]),
      val: nativeToScVal(900n, { type: "i128" }),
    });
    expect(pendingNotesFromStorage([other, entry])).toBe(700n);
    expect(pendingNotesFromStorage([other])).toBe(0n);
    expect(pendingNotesFromStorage(undefined)).toBe(0n);
  });
});

describe("redemption countdown", () => {
  it("counts ledgers and time left until ready_ledger", () => {
    const request = 1_000;
    const countdown = redeemCountdown(
      request + REDEEM_DELAY_LEDGERS,
      request,
      5,
    );
    expect(countdown).toEqual({
      ready: false,
      ledgersLeft: 17_280,
      secondsLeft: 86_400,
    });
    expect(formatDuration(countdown.secondsLeft ?? 0)).toBe("24 h");
  });

  it("is ready at and after ready_ledger", () => {
    expect(redeemCountdown(2_000, 2_000, 1).ready).toBe(true);
    expect(redeemCountdown(2_000, 2_500, 1)).toEqual({
      ready: true,
      ledgersLeft: 0,
      secondsLeft: 0,
    });
  });

  it("leaves the time unknown when the close time was not measured", () => {
    expect(redeemCountdown(2_000, 1_990, null).secondsLeft).toBeNull();
  });

  it("formats durations", () => {
    expect(formatDuration(30)).toBe("under a minute");
    expect(formatDuration(240)).toBe("4 min");
    expect(formatDuration(86_340)).toBe("23 h 59 min");
  });
});

describe("redemption states and pooled supply", () => {
  const request = { amount: 1_000n, minPayout: 900n, readyLedger: 18_000 };

  it("distinguishes waiting with time elapsed from being ready", () => {
    const waiting = redeemState(request, 10_000, 5, 10_000n, 10_000n);
    expect(waiting.state).toBe("waiting");
    expect(waiting.ready).toBe(false);
    expect(waiting.ledgersLeft).toBe(8_000);
    expect(waiting.secondsLeft).toBe(40_000);
    expect(waiting.elapsedLedgers).toBe(9_280);
    expect(waiting.completable).toBe(false);

    const eligible = redeemState(request, 18_000, 5, 10_000n, 10_000n);
    expect(eligible.state).toBe("eligible");
    expect(eligible.ready).toBe(true);
    expect(eligible.ledgersLeft).toBe(0);
    expect(eligible.payoutNow).toBe(1_000n);
    expect(eligible.completable).toBe(true);
  });

  it("reports below-minimum, zero-backing, zero-payout and exceeds-outstanding distinctly", () => {
    const below = redeemState(request, 18_000, 1, 8_000n, 10_000n);
    expect(below.state).toBe("below-minimum");
    expect(below.payoutNow).toBe(800n);
    expect(below.completable).toBe(false);
    expect(below.predictedError).toBe("PayoutBelowMin");

    const noBacking = redeemState(request, 18_000, 1, 0n, 10_000n);
    expect(noBacking.state).toBe("zero-backing");
    expect(noBacking.payoutNow).toBe(0n);
    expect(noBacking.zeroBacking).toBe(true);
    expect(noBacking.predictedError).toBe("PayoutBelowMin");

    const noBackingZeroMin = redeemState(
      { ...request, minPayout: 0n },
      18_000,
      1,
      0n,
      10_000n,
    );
    expect(noBackingZeroMin.state).toBe("zero-backing");
    expect(noBackingZeroMin.predictedError).toBe("ZeroPayout");

    const dust = redeemState(
      { amount: 1n, minPayout: 0n, readyLedger: 18_000 },
      18_000,
      1,
      1n,
      100n,
    );
    expect(dust.state).toBe("zero-payout");
    expect(dust.predictedError).toBe("ZeroPayout");

    const dustWithMinimum = redeemState(
      { amount: 1n, minPayout: 1n, readyLedger: 18_000 },
      18_000,
      1,
      1n,
      100n,
    );
    expect(dustWithMinimum.state).toBe("zero-payout");
    expect(dustWithMinimum.predictedError).toBe("PayoutBelowMin");

    const exceeds = redeemState(request, 18_000, 1, 10_000n, 500n);
    expect(exceeds.state).toBe("exceeds-outstanding");
    expect(exceeds.payoutNow).toBeNull();
    expect(exceeds.predictedError).toBe("ExceedsOutstanding");
  });

  it("separates pooled obligations, burned pending claims and requestable supply", () => {
    expect(pooledSupply(1_000n, 400n)).toEqual({
      obligations: 1_000n,
      pendingBurned: 400n,
      requestable: 600n,
    });
    expect(pooledSupply(1_000n, 1_200n)).toEqual({
      obligations: 1_000n,
      pendingBurned: 1_000n,
      requestable: 0n,
    });
    expect(pooledSupply(0n, 50n)).toEqual({
      obligations: 0n,
      pendingBurned: 0n,
      requestable: 0n,
    });
  });
});
