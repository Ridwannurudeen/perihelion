import { describe, expect, it } from "vitest";
import { Address, xdr } from "@stellar/stellar-sdk";
import {
  coverInstanceKey,
  coverLoanKey,
  deskSeatKey,
  escrowInstanceKey,
  readBoard,
  shareBalanceKey,
  type BoardEntry,
  type BoardLedgerReader,
} from "./board";
import { contractId } from "./test-support";

const COVER = contractId(2);
const SHARE = contractId(10);
const DESK = contractId(11);

function scvI128(value: bigint): xdr.ScVal {
  const hi = xdr.Int64.fromString((value >> 64n).toString());
  const lo = xdr.Uint64.fromString((value & ((1n << 64n) - 1n)).toString());
  return xdr.ScVal.scvI128(new xdr.Int128Parts({ hi, lo }));
}

function asContractDataEntry(key: xdr.LedgerKey, val: xdr.ScVal): BoardEntry {
  const data = key.contractData();
  return {
    key,
    val: xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: data.contract(),
        key: data.key(),
        durability: data.durability(),
        val,
      }),
    ),
  };
}

function instanceEntry(key: xdr.LedgerKey, storage: xdr.ScMapEntry[]): BoardEntry {
  return asContractDataEntry(
    key,
    xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({
        executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        storage,
      }),
    ),
  );
}

function coverEntry(counter: number): BoardEntry {
  return instanceEntry(coverInstanceKey(COVER), [
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Config")]),
      val: xdr.ScVal.scvVoid(),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("LoanCounter")]),
      val: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(counter))),
    }),
  ]);
}

function loanEntry(index: number, escrow: string): BoardEntry {
  return asContractDataEntry(
    coverLoanKey(COVER, index),
    new Address(escrow).toScVal(),
  );
}

function escrowEntry(
  escrow: string,
  status: number,
  borrower: string,
  maturity = 2000,
): BoardEntry {
  return instanceEntry(escrowInstanceKey(escrow), [
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Loan")]),
      val: xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("status"), val: xdr.ScVal.scvU32(status) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("borrower"), val: new Address(borrower).toScVal() }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("maturity"),
          val: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(maturity))),
        }),
      ]),
    }),
  ]);
}

function seatEntry(borrower: string, takenBackAt: number): BoardEntry {
  return asContractDataEntry(
    deskSeatKey(DESK, borrower),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("taken_back_at"),
        val: xdr.ScVal.scvU64(xdr.Uint64.fromString(String(takenBackAt))),
      }),
    ]),
  );
}

function shareEntry(
  escrow: string,
  amount: bigint,
  authorized: boolean,
): BoardEntry {
  return asContractDataEntry(
    shareBalanceKey(SHARE, escrow),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: scvI128(amount) }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("authorized"),
        val: xdr.ScVal.scvBool(authorized),
      }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("clawback"),
        val: xdr.ScVal.scvBool(true),
      }),
    ]),
  );
}

class FakeReader implements BoardLedgerReader {
  entries = new Map<string, BoardEntry>();
  calls: string[][] = [];
  reverse = false;
  closeTime = 1500;

  put(entry: BoardEntry): void {
    this.entries.set(entry.key.toXDR("base64"), entry);
  }

  async getLedgerEntries(keys: readonly xdr.LedgerKey[]) {
    const ids = keys.map((key) => key.toXDR("base64"));
    this.calls.push(ids);
    const found = ids
      .map((id) => this.entries.get(id))
      .filter((entry): entry is BoardEntry => entry !== undefined);
    return {
      entries: this.reverse ? found.reverse() : found,
      latestLedger: 900,
    };
  }

  async latestCloseTime(): Promise<number> {
    return this.closeTime;
  }
}

describe("loan board batched reads", () => {
  it("reads the last up to 50 loans with four batched calls and no per-loan loop", async () => {
    const reader = new FakeReader();
    reader.put(coverEntry(80));
    const escrows: string[] = [];
    for (let index = 0; index < 80; index += 1) {
      const escrow = contractId(100 + index);
      escrows.push(escrow);
      const borrower = contractId(300 + index);
      reader.put(loanEntry(index, escrow));
      reader.put(escrowEntry(escrow, 1, borrower));
      reader.put(shareEntry(escrow, 10_000_000_000n, true));
      reader.put(seatEntry(borrower, 0));
    }
    reader.reverse = true;
    const result = await readBoard(reader, {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 10,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.total).toBe(50);
    expect(result.indices[0]).toBe(30);
    expect(result.indices[49]).toBe(79);
    expect(result.ledger).toBe(900);
    expect(reader.calls).toHaveLength(5);
    expect(reader.calls.map((keys) => keys.length)).toEqual([1, 50, 50, 50, 50]);
    const firstLoanTail = reader.calls[1]![0];
    expect(firstLoanTail).toBe(coverLoanKey(COVER, 30).toXDR("base64"));
  });

  it("starts at firstLoanIndex from market config", async () => {
    const reader = new FakeReader();
    reader.put(coverEntry(25));
    for (let index = 0; index < 25; index += 1) {
      const escrow = contractId(150 + index);
      const borrower = contractId(300 + index);
      reader.put(loanEntry(index, escrow));
      reader.put(escrowEntry(escrow, 1, borrower));
      reader.put(shareEntry(escrow, 1n, true));
      reader.put(seatEntry(borrower, 0));
    }
    const result = await readBoard(reader, {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 20,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.indices).toEqual([20, 21, 22, 23, 24]);
    expect(result.total).toBe(5);
    expect(reader.calls.map((keys) => keys.length)).toEqual([1, 5, 5, 5, 5]);
  });

  it("counts frozen, taken back, closed and open loans including abandoned ones", async () => {
    const reader = new FakeReader();
    reader.put(coverEntry(6));
    const rows: Array<{
      status: number;
      authorized: boolean;
      amount: bigint;
      takenBackAt: number;
      maturity: number;
    }> = [
      { status: 1, authorized: false, amount: 10_000_000_000n, takenBackAt: 0, maturity: 800 }, // frozen, open, past due
      { status: 2, authorized: false, amount: 10_000_000_000n, takenBackAt: 0, maturity: 1400 }, // frozen, closed
      { status: 1, authorized: true, amount: 0n, takenBackAt: 950, maturity: 1900 }, // taken back, open, not due
      { status: 2, authorized: true, amount: 0n, takenBackAt: 960, maturity: 1400 }, // taken back, closed
      { status: 0, authorized: true, amount: 0n, takenBackAt: 0, maturity: 1400 }, // abandoned, open
      { status: 2, authorized: true, amount: 0n, takenBackAt: 0, maturity: 1400 }, // closed normally
    ];
    rows.forEach((row, index) => {
      const escrow = contractId(170 + index);
      const borrower = contractId(500 + index);
      reader.put(loanEntry(index, escrow));
      reader.put(escrowEntry(escrow, row.status, borrower, row.maturity));
      reader.put(shareEntry(escrow, row.amount, row.authorized));
      reader.put(seatEntry(borrower, row.takenBackAt));
    });
    const result = await readBoard(reader, {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 0,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.total).toBe(6);
    expect(result.frozenOrTakenBack).toBe(4);
    expect(result.ofThoseClosed).toBe(2);
    expect(result.stillOpen).toBe(3);
    expect(result.notDueYet).toBe(1);
    expect(result.dueNotClosed).toBe(1);
    expect(result.closeableEscrow).toBe(contractId(170));
  });

  it("offers a loan to others only ten minutes after its due time", async () => {
    for (const [late, offered] of [[599, false], [600, true]] as const) {
      const reader = new FakeReader();
      const escrow = contractId(180);
      const borrower = contractId(181);
      reader.closeTime = 5_000;
      reader.put(coverEntry(1));
      reader.put(loanEntry(0, escrow));
      reader.put(escrowEntry(escrow, 1, borrower, 5_000 - late));
      reader.put(shareEntry(escrow, 10_000_000_000n, false));
      reader.put(seatEntry(borrower, 0));
      const result = await readBoard(reader, {
        coverId: COVER,
        shareId: SHARE,
        deskId: DESK,
        firstLoanIndex: 0,
      });
      expect(result).toMatchObject({
        ok: true,
        dueNotClosed: 1,
        closeableEscrow: offered ? escrow : null,
      });
    }
  });

  it("shows zero counts only when the counter was actually read", async () => {
    const reader = new FakeReader();
    reader.put(coverEntry(5));
    const result = await readBoard(reader, {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 5,
    });
    expect(result).toMatchObject({
      ok: true,
      total: 0,
      frozenOrTakenBack: 0,
      ofThoseClosed: 0,
      stillOpen: 0,
      notDueYet: 0,
      dueNotClosed: 0,
    });
    expect(reader.calls).toHaveLength(1);
  });

  it("returns an explicit error on missing or unreadable entries", async () => {
    const missingCover = await readBoard(new FakeReader(), {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 0,
    });
    expect(missingCover.ok).toBe(false);

    const reader = new FakeReader();
    reader.put(coverEntry(2));
    const escrow = contractId(190);
    reader.put(loanEntry(0, escrow));
    reader.put(escrowEntry(escrow, 1, contractId(190)));
    // Index 1 loan and share entries are missing.
    const result = await readBoard(reader, {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Missing ledger entry/);
    expect(result).not.toHaveProperty("frozenOrTakenBack");

    const noShare = new FakeReader();
    noShare.put(coverEntry(1));
    noShare.put(loanEntry(0, escrow));
    noShare.put(escrowEntry(escrow, 1, contractId(190)));
    const resultNoShare = await readBoard(noShare, {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 0,
    });
    expect(resultNoShare.ok).toBe(false);

    const badStatus = new FakeReader();
    badStatus.put(coverEntry(1));
    badStatus.put(loanEntry(0, escrow));
    badStatus.put(
      asContractDataEntry(
        escrowInstanceKey(escrow),
        xdr.ScVal.scvContractInstance(
          new xdr.ScContractInstance({
            executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
            storage: [],
          }),
        ),
      ),
    );
    const resultBad = await readBoard(badStatus, {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 0,
    });
    expect(resultBad.ok).toBe(false);
  });

  it("returns an explicit error when a batch read fails", async () => {
    const failing: BoardLedgerReader = {
      getLedgerEntries: async () => {
        throw new Error("rpc down");
      },
      latestCloseTime: async () => 1500,
    };
    const result = await readBoard(failing, {
      coverId: COVER,
      shareId: SHARE,
      deskId: DESK,
      firstLoanIndex: 0,
    });
    expect(result).toEqual({ ok: false, error: "rpc down" });
  });
});
