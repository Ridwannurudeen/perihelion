import { describe, expect, it } from "vitest";
import type { AppChain, Loan, Result } from "./chain-types";
import { createFakeChain, fakeControl, memoryStore, programFee } from "./fake-chain";

const U = 10_000_000n;

async function visitors(count: number) {
  const store = memoryStore();
  const control = fakeControl(store);
  await control.edit(() => undefined);
  const chains = Array.from({ length: count }, () => createFakeChain(store));
  const addresses: string[] = [];
  for (const chain of chains) addresses.push(must(await chain.startTestAccount(() => undefined)));
  return { control, chains: chains as [AppChain, AppChain, AppChain], addresses };
}

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.kind}: ${result.detail}`);
  return result.value;
}

const kindOf = (result: Result<unknown>) => (result.ok ? "ok" : result.kind);
const newest = async (chain: AppChain): Promise<Loan> => (await chain.read()).mine[0]!;
const holdings = async (chain: AppChain) => {
  const { cash, shares, lent } = (await chain.read()).account!;
  return { cash, shares, lent };
};

describe("the practice market in memory", () => {
  it("gives 10,000 of each once a minute, and names both starting steps", async () => {
    const store = memoryStore();
    const chain = createFakeChain(store);
    const steps: number[] = [];
    must(await chain.startTestAccount((step) => steps.push(step)));
    expect(steps).toEqual([1, 2]);
    expect(chain.kind).toBe("test-account");
    expect(await holdings(chain)).toEqual({ cash: 10_000n * U, shares: 10_000n * U, lent: 0n });
    expect(kindOf(await chain.faucet())).toBe("refused");
    must(await chain.lend(4_000n * U));
    await fakeControl(store).advance(61);
    must(await chain.faucet());
    expect((await holdings(chain)).cash).toBe(10_000n * U);
  });

  it("stops the faucet at 50,000 for one account", async () => {
    const { control, chains } = await visitors(1);
    for (let round = 0; round < 4; round += 1) {
      must(await chains[0].lend(10_000n * U));
      await control.advance(61);
      must(await chains[0].faucet());
    }
    must(await chains[0].lend(10_000n * U));
    await control.advance(61);
    expect(kindOf(await chains[0].faucet())).toBe("refused");
  });

  it("lends against the shares at once and gives them back on repayment", async () => {
    const { control, chains } = await visitors(1);
    must(await chains[0].borrow(1_000n * U, 800n * U, 300));
    const fee = programFee(1_000n * U, 300);
    expect(fee).toBe(1_643_836n);
    expect(await holdings(chains[0])).toMatchObject({
      cash: 10_800n * U - fee,
      shares: 9_000n * U,
    });
    await control.advance(3_600);
    const loan = await newest(chains[0]);
    expect(loan.debt).toBeGreaterThan(800n * U);
    must(await chains[0].repay(loan));
    expect((await holdings(chains[0])).shares).toBe(10_000n * U);
    expect(await newest(chains[0])).toMatchObject({ state: "closed", ending: "repaid", debt: 0n });
    expect(kindOf(await chains[0].repay(loan))).toBe("already-ended");
  });

  it("refuses amounts outside the limits", async () => {
    const { chains } = await visitors(1);
    expect(kindOf(await chains[0].borrow(1_000n * U, 801n * U, 300))).toBe("refused");
    expect(kindOf(await chains[0].borrow(1_000n * U, 9n * U, 300))).toBe("refused");
    expect(kindOf(await chains[0].borrow(1_000n * U, 800n * U, 60))).toBe("refused");
    must(await chains[0].borrow(6_000n * U, 800n * U, 300));
    expect(kindOf(await chains[0].borrow(6_000n * U, 800n * U, 300))).toBe("not-enough");
  });

  it("keeps frozen shares in the loan until the freeze is lifted", async () => {
    const { chains } = await visitors(1);
    must(await chains[0].borrow(1_000n * U, 800n * U, 300));
    must(await chains[0].freeze(await newest(chains[0])));
    must(await chains[0].repay(await newest(chains[0])));
    const held = await newest(chains[0]);
    expect(held.borrowerShares).toBe(1_000n * U);
    expect(kindOf(await chains[0].collectShares(held))).toBe("refused");
    must(await chains[0].unfreeze(held));
    must(await chains[0].collectShares(held));
    expect((await holdings(chains[0])).shares).toBe(10_000n * U);
  });

  it("lets two people meet: ask, lock, draw, default, close, collect", async () => {
    const { control, chains } = await visitors(3);
    const [borrower, backer, other] = chains;
    must(await borrower.ask(1_000n * U, 800n * U, 3_600, U));
    expect(kindOf(await borrower.ask(1_000n * U, 800n * U, 3_600, U))).toBe("refused");
    const { asks } = await backer.read();
    expect(asks).toHaveLength(1);
    const asked = asks[0]!;
    // Terms other than the ones shown lock nothing.
    expect(kindOf(await backer.back({ ...asked, fee: 2n * U }))).toBe("ask-taken");
    must(await backer.back(asked));
    must(await backer.cancelBacking(await newest(backer)));
    expect((await holdings(backer)).cash).toBe(10_000n * U);
    // The ask is open again by itself, so posting a second one is refused.
    expect(kindOf(await borrower.ask(1_000n * U, 800n * U, 3_600, U))).toBe("refused");
    must(await backer.back(asked));
    expect(kindOf(await other.back(asked))).toBe("ask-taken");
    must(await borrower.draw(await newest(borrower)));
    expect(kindOf(await backer.cancelBacking(await newest(backer)))).toBe("already-ended");
    expect((await holdings(backer)).cash).toBe(9_001n * U);

    const loan = await newest(backer);
    expect(kindOf(await backer.close(loan))).toBe("not-due");
    expect(kindOf(await other.freeze(loan))).toBe("refused");
    must(await backer.freeze(loan));
    await control.advance(4_300);
    must(await other.close(loan));
    expect(kindOf(await borrower.repay(loan))).toBe("already-ended");

    must(await backer.collectBacking(loan));
    const after = await newest(backer);
    expect(after.backerCash).toBe(0n);
    expect(after.backerShares).toBe(1_000n * U);
    must(await backer.unfreeze(loan));
    must(await backer.collectBacking(loan));
    expect((await holdings(backer)).shares).toBe(11_000n * U);
  });

  it("opens only the loan the borrower was shown", async () => {
    const { chains } = await visitors(3);
    must(await chains[0].ask(1_000n * U, 800n * U, 3_600, U));
    const ask = (await chains[1].read()).asks[0]!;
    must(await chains[1].back(ask));
    const shown = await newest(chains[0]);
    must(await chains[1].cancelBacking(await newest(chains[1])));
    must(await chains[2].back(ask));
    expect(kindOf(await chains[0].draw(shown))).toBe("already-ended");
    must(await chains[0].draw(await newest(chains[0])));
  });

  it("returns the cash when the borrower never draws", async () => {
    const { control, chains } = await visitors(2);
    must(await chains[0].ask(1_000n * U, 800n * U, 300, U));
    must(await chains[1].back((await chains[1].read()).asks[0]!));
    await control.advance(601);
    expect(kindOf(await chains[0].draw(await newest(chains[0])))).toBe("refused");
    must(await chains[1].cancelBacking(await newest(chains[1])));
    expect((await holdings(chains[1])).cash).toBe(10_000n * U);
    expect((await newest(chains[1])).state).toBe("cancelled");
  });

  it("plays the borrower: cancel before opening, or open and repay", async () => {
    const { chains } = await visitors(1);
    must(await chains[0].fundProgramLoan(1_000n * U, 800n * U, 300));
    must(await chains[0].cancelBacking(await newest(chains[0])));
    expect((await holdings(chains[0])).cash).toBe(10_000n * U);
    must(await chains[0].fundProgramLoan(1_000n * U, 800n * U, 300));
    must(await chains[0].openProgramLoan(await newest(chains[0])));
    expect(kindOf(await chains[0].cancelBacking(await newest(chains[0])))).toBe("already-ended");
    must(await chains[0].repayProgramLoan(await newest(chains[0])));
    expect((await newest(chains[0])).backerCash).toBe(0n);
    expect((await holdings(chains[0])).cash).toBe(10_000n * U + programFee(1_000n * U, 300));
  });

  it("pays the lenders from the locked cash after a take-back, and the backer gets no shares", async () => {
    const { control, chains } = await visitors(1);
    must(await chains[0].fundProgramLoan(1_000n * U, 800n * U, 300));
    must(await chains[0].openProgramLoan(await newest(chains[0])));
    must(await chains[0].takeBack(await newest(chains[0])));
    await control.advance(301);
    must(await chains[0].close(await newest(chains[0])));
    const loan = await newest(chains[0]);
    expect(loan.backerShares).toBe(0n);
    expect(loan.backerCash + loan.paid!).toBe(1_000n * U);
  });

  it("lends and takes out, and never more than was lent", async () => {
    const { chains } = await visitors(1);
    must(await chains[0].lend(500n * U));
    expect(kindOf(await chains[0].takeOut(501n * U))).toBe("not-enough");
    must(await chains[0].takeOut(200n * U));
    must(await chains[0].takeOut("all"));
    expect(await holdings(chains[0])).toMatchObject({ cash: 10_000n * U, lent: 0n });
  });

  it("fails once when told to, and remembers what was done", async () => {
    const { control, chains } = await visitors(1);
    await control.fail("lend", "offline");
    expect(kindOf(await chains[0].lend(U))).toBe("offline");
    must(await chains[0].lend(U));
    await control.fail("read", "offline");
    await expect(chains[0].read()).rejects.toThrow();
    const history = await chains[0].history();
    expect(history.map(({ label }) => label)).toEqual(["Lent to the pool", "Got test money"]);
    chains[0].forget();
    expect(chains[0].kind).toBeNull();
    expect((await chains[0].read()).account).toBeNull();
  });

  it("keeps a test key for a test account only", async () => {
    const chain = createFakeChain(memoryStore());
    expect(chain.testKey()).toBeNull();
    must(await chain.startTestAccount(() => undefined));
    expect(chain.testKey()).toMatch(/^S[A-Z2-7]{55}$/);
    chain.forget();
    expect(chain.testKey()).toBeNull();
    must(await chain.connectFreighter());
    expect(chain.testKey()).toBeNull();
  });
});
