import { describe, expect, it } from "vitest";
import { Keypair, TransactionBuilder, xdr, type Transaction } from "@stellar/stellar-sdk";
import { TESTNET_PASSPHRASE } from "../sandbox/market";
import { memoryStorage } from "../sandbox/test-support";
import { coverLoanIndexFromKey } from "../sandbox/start";
import { DEFAULT_INSTRUCTION_MARGIN } from "../sandbox/tx";
import { Actions } from "./actions";
import type { Loan, Progress } from "./chain-types";
import { LENT_OUT, refusalFrom, Sender, type SenderDeps } from "./invoke";
import { testAccountSigner, WalletError, type AppSigner } from "./signer";
import { accountId, appMarket, contractFrom, DESK, FakeNetwork, loanRefVal } from "./test-support";

const market = appMarket();
const actions = new Actions(market);
const UNIT = 10_000_000n;

function setup(storage = memoryStorage(), network = new FakeNetwork()) {
  const keypair = Keypair.random();
  network.answer = (offer) =>
    ["borrow", "back", "draw", "house_fund"].includes(offer.method)
      ? loanRefVal(contractFrom(offer.hash), keypair.publicKey())
      : xdr.ScVal.scvVoid();
  const make = (more: Partial<SenderDeps> = {}) =>
    new Sender({
      server: network.server,
      transport: network.transport,
      storage,
      scope: `testnet.${DESK}`,
      networkPassphrase: TESTNET_PASSPHRASE,
      rpcUrl: market.rpcUrl,
      horizonUrl: market.horizonUrl,
      coverId: market.contracts.cover,
      firstLoanIndex: 0,
      fetchImpl: network.fetchImpl,
      sleep: network.sleep,
      random: () => 0,
      ...more,
    });
  const signer = testAccountSigner(keypair.secret());
  const borrow = () => actions.borrow(signer.address, 1000n * UNIT, 800n * UNIT, 3600);
  return { keypair, network, storage, make, sender: make(), signer, borrow };
}

describe("sending one call", () => {
  it("sends once, answers with the loan and remembers the transaction", async () => {
    const { sender, signer, borrow, network, storage } = setup();
    const result = await sender.run(signer, borrow());
    const hash = network.offers[0]!.hash;
    expect(result).toEqual({ ok: true, hash, value: contractFrom(hash) });
    expect(network.offers).toHaveLength(1);
    expect(sender.sent(signer.address)).toMatchObject([{ hash, escrow: contractFrom(hash) }]);
    expect(sender.confirmedLedger).toBe(100);
    expect(Object.keys(storage.dump()).filter((key) => key.includes("pending"))).toEqual([]);
  });

  it("joins a second press of the same button and makes one loan", async () => {
    const { sender, signer, borrow, network } = setup();
    const [first, second] = await Promise.all([
      sender.run(signer, borrow()),
      sender.run(signer, borrow()),
    ]);
    expect(second).toEqual(first);
    expect(network.done).toHaveLength(1);
  });

  it("sends different steps of one account one after the other", async () => {
    const { sender, signer, borrow, network } = setup();
    const results = await Promise.all([
      sender.run(signer, borrow()),
      sender.run(signer, actions.faucet(signer.address)),
    ]);
    expect(results.map(({ ok }) => ok)).toEqual([true, true]);
    expect(network.offers.map(({ sequence }) => sequence)).toEqual(["6", "7"]);
  });

  it("adds a hundred spare loan keys to every call that opens a loan, and to no other", async () => {
    const { sender, signer, network } = setup();
    const me = signer.address;
    const spare = () =>
      network.offers.at(-1)!.writes.filter(
        (key) => coverLoanIndexFromKey(key, market.contracts.cover) !== null,
      ).length;
    await sender.run(signer, actions.borrow(me, 1000n, 800n, 300));
    expect(spare()).toBe(100);
    network.foreseen = loanRefVal(contractFrom("shown"), me);
    await sender.run(signer, actions.draw(me, { escrow: contractFrom("shown") } as Loan));
    expect(spare()).toBe(100);
    await sender.run(signer, actions.fundProgramLoan(me, 1000n, 800n, 300));
    expect(spare()).toBe(100);
    await sender.run(signer, actions.faucet(me));
    expect(spare()).toBe(0);
  });
});

describe("a transaction the network never takes up", () => {
  it("offers the same envelope again every few seconds until it lands", async () => {
    const { sender, signer, borrow, network } = setup();
    network.drop = (_, count) => count < 4;
    const result = await sender.run(signer, borrow());
    expect(result.ok).toBe(true);
    expect(network.offers).toHaveLength(4);
    expect(new Set(network.offers.map(({ hash }) => hash)).size).toBe(1);
  });

  it("makes a fresh one in the same place with a higher fee once the time limit has passed", async () => {
    const { sender, signer, borrow, network } = setup();
    let first = "";
    network.drop = (offer) => {
      first ||= offer.hash;
      return offer.hash === first;
    };
    const progress: Progress[] = [];
    sender.listeners.add((step) => progress.push(step));
    const result = await sender.run(signer, borrow());
    expect(result.ok).toBe(true);
    expect(network.done).toHaveLength(1);
    const [old, fresh] = [network.offers[0]!, network.offers.at(-1)!];
    expect(fresh.hash).not.toBe(old.hash);
    expect(fresh.sequence).toBe(old.sequence);
    expect(fresh.fee).toBeGreaterThan(old.fee);
    expect(fresh.maxTime).toBeGreaterThan(old.maxTime);
    expect(progress.map(({ phase, attempt }) => `${phase} ${attempt}`)).toEqual([
      "preparing 1", "signing 1", "sent 1", "preparing 2", "signing 2", "sent 2",
    ]);
  });

  it("stops after three fresh ones and says the result is unknown", async () => {
    const { sender, signer, borrow, network } = setup();
    network.drop = () => true;
    const result = await sender.run(signer, borrow());
    expect(result).toMatchObject({ ok: false, kind: "unknown-result" });
    expect(new Set(network.offers.map(({ hash }) => hash)).size).toBe(4);
    expect(new Set(network.offers.map(({ sequence }) => sequence))).toEqual(new Set(["6"]));
    expect(network.done).toEqual([]);
  });

  it("makes no second loan when the lost one landed and the node does not know it yet", async () => {
    const { sender, signer, borrow, network } = setup();
    network.drop = (offer) => {
      network.hiddenFromRpc.add(offer.hash);
      return false;
    };
    const result = await sender.run(signer, borrow());
    expect(result).toMatchObject({ ok: false, kind: "unknown-result", hash: network.done[0] });
    expect(network.done).toHaveLength(1);
    expect(new Set(network.offers.map(({ hash }) => hash)).size).toBe(1);
    expect(sender.sent(signer.address)).toMatchObject([{ hash: network.done[0] }]);
  });

  it("does not trust a Horizon that is behind when the place in the sequence is used", async () => {
    const { sender, signer, borrow, network } = setup();
    network.drop = (offer) => {
      network.hiddenFromRpc.add(offer.hash);
      return false;
    };
    const horizon = network.fetchImpl;
    let asked = 0;
    const late = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/ledgers?")) {
        asked += 1;
        return asked > 3
          ? horizon(input)
          : Response.json({
              _embedded: { records: [{ sequence: 1, closed_at: "2020-01-01T00:00:00Z" }] },
            });
      }
      return asked > 3 ? horizon(input) : new Response("", { status: 404 });
    }) as typeof fetch;
    Object.assign((sender as unknown as { deps: object }).deps, { fetchImpl: late });
    await sender.run(signer, borrow());
    expect(network.done).toHaveLength(1);
    expect(asked).toBeGreaterThan(3);
  });
});

describe("across a reload", () => {
  it("looks the saved envelope up and joins the same step instead of sending again", async () => {
    const { signer, borrow, network, storage, make } = setup();
    const { get } = network.transport;
    network.transport.get = async () => {
      throw new Error("offline");
    };
    const lost = await make().run(signer, borrow());
    expect(lost).toMatchObject({ ok: false, kind: "unknown-result" });
    network.transport.get = get;
    const again = await make().run(signer, borrow());
    expect(again).toEqual({ ok: true, hash: network.done[0], value: contractFrom(network.done[0]!) });
    expect(network.done).toHaveLength(1);
    expect(Object.keys(storage.dump()).some((key) => key.includes("pending"))).toBe(false);
  });

  it("puts a call confirmed while the page was closed into the history", async () => {
    const { signer, borrow, network, make } = setup();
    const { get } = network.transport;
    network.transport.get = async () => {
      throw new Error("offline");
    };
    await make().run(signer, borrow());
    network.transport.get = get;
    const offered = network.offers.length;
    const next = make();
    await next.resume(signer.address);
    expect(next.sent(signer.address)).toMatchObject([{ hash: network.done[0] }]);
    expect(network.offers).toHaveLength(offered);
  });

  /** A press whose page closed after saving the envelope and before the network had it. */
  async function cutOff() {
    const { signer, borrow, network, make } = setup();
    const { get } = network.transport;
    const closed = () => {
      throw new Error("the page was closed");
    };
    network.reply = closed;
    network.transport.get = closed;
    await make().run(signer, borrow());
    network.transport.get = get;
    network.reply = () => null;
    const offer = network.offers[0]!;
    network.now = offer.maxTime - 20;
    network.offers.length = 0;
    return { me: signer.address, network, offer, next: make() };
  }

  it("offers the same envelope again when the reload cut it off before the network had it", async () => {
    const { me, network, offer, next } = await cutOff();
    await next.resume(me);
    await next.resume(me);
    expect(network.done).toEqual([offer.hash]);
    expect(next.sent(me)).toMatchObject([{ hash: offer.hash }]);
    expect(next.leftOpen(me)).toBeNull();
  });

  it.each(["DUPLICATE", "TRY_AGAIN_LATER"] as const)(
    "keeps waiting when the network answers %s to an envelope offered again",
    async (status) => {
      const { me, network, offer, next } = await cutOff();
      network.reply = () => ({ status });
      await next.resume(me);
      await next.resume(me);
      expect(new Set(network.offers.map(({ hash }) => hash))).toEqual(new Set([offer.hash]));
      expect(next.leftOpen(me)?.hash).toBe(offer.hash);
      expect(next.sent(me)).toEqual([]);
      network.land(offer);
      await next.resume(me);
      expect(next.sent(me)).toMatchObject([{ hash: offer.hash }]);
    },
  );

  it("offers a turned down envelope no more, and still finds it if it had landed", async () => {
    const { me, network, offer, next } = await cutOff();
    network.reply = () => ({ status: "ERROR", code: "txBadSeq" });
    await next.resume(me);
    await next.resume(me);
    expect(network.offers).toHaveLength(1);
    expect(next.leftOpen(me)).toEqual({ hash: offer.hash, until: offer.maxTime + 10 });
    network.land(offer);
    await next.resume(me);
    expect(next.sent(me)).toMatchObject([{ hash: offer.hash }]);
  });

  it("finds the names that this browser saved for another market, for this account alone", async () => {
    const { signer, borrow, storage, make } = setup();
    const drill = make({ scope: "testnet.drill" });
    const { hash } = (await drill.run(signer, borrow())) as { hash: string };
    storage.setItem("perihelion.app.v1.broken.sent." + signer.address, "not a list");
    const { label } = drill.sent(signer.address)[0]!;
    expect(make().namesElsewhere(signer.address)).toEqual(new Map([[hash, label]]));
    expect(drill.namesElsewhere(signer.address)).toEqual(new Map());
    expect(make().namesElsewhere(accountId(9))).toEqual(new Map());
  });

  it("names the call a closed page left open until its result is known", async () => {
    const { signer, borrow, network, make } = setup();
    const { get } = network.transport;
    network.transport.get = async () => {
      throw new Error("offline");
    };
    await make().run(signer, borrow());
    const offer = network.offers[0]!;
    const next = make();
    expect(next.leftOpen(signer.address)).toEqual({ hash: offer.hash, until: offer.maxTime + 10 });
    network.transport.get = get;
    const running = next.run(signer, borrow());
    expect(next.leftOpen(signer.address)).toBeNull();
    await running;
    expect(next.leftOpen(signer.address)).toBeNull();
  });

  it("goes on in the same place when the saved envelope never landed", async () => {
    const { signer, borrow, network, make } = setup();
    network.drop = () => true;
    await make().run(signer, borrow());
    network.drop = () => false;
    const next = make();
    await next.resume(signer.address);
    const result = await next.run(signer, borrow());
    expect(result.ok).toBe(true);
    expect(network.done).toHaveLength(1);
    expect(network.offers.at(-1)!.sequence).toBe("6");
  });

  it("does not stay stuck on an old record that only Horizon still knows", async () => {
    const { signer, borrow, network, make } = setup();
    const { get } = network.transport;
    network.transport.get = async () => {
      throw new Error("offline");
    };
    await make().run(signer, borrow());
    network.transport.get = get;
    network.hiddenFromRpc.add(network.done[0]!);
    network.now += 86_400 * 30;
    const next = make();
    const other = await next.run(signer, actions.faucet(signer.address));
    expect(other.ok).toBe(true);
    expect(next.sent(signer.address)).toHaveLength(2);
  });
});

describe("refusals and surprises", () => {
  it("simulates again when the call failed on chain", async () => {
    const { sender, signer, borrow, network } = setup();
    let failed = 0;
    network.failOnChain = () => ++failed === 1;
    const result = await sender.run(signer, borrow());
    expect(result.ok).toBe(true);
    expect(network.simulated).toEqual(["borrow", "borrow"]);
    expect(network.offers.map(({ sequence }) => sequence)).toEqual(["6", "7"]);
  });

  it("drops the resource margins when the network calls them too large", async () => {
    const { sender, signer, borrow, network } = setup();
    network.reply = (_, count) =>
      count === 1 ? { status: "ERROR", code: "txSorobanInvalid" } : null;
    expect((await sender.run(signer, borrow())).ok).toBe(true);
    expect(network.offers.map(({ instructions }) => instructions)).toEqual([
      1_000_000 + DEFAULT_INSTRUCTION_MARGIN,
      1_000_000,
    ]);
  });

  it("offers the same envelope again while the network is full", async () => {
    const { sender, signer, borrow, network } = setup();
    network.reply = (_, count) => (count < 3 ? { status: "TRY_AGAIN_LATER" } : null);
    expect((await sender.run(signer, borrow())).ok).toBe(true);
    expect(new Set(network.offers.map(({ hash }) => hash)).size).toBe(1);
  });

  it("asks once more before it believes a refusal, and sends nothing", async () => {
    const { sender, signer, borrow, network } = setup();
    const refusal = `HostError: Error(Contract, #1)\n   0: [Diagnostic Event] contract:${DESK}, topics:[error, Error(Contract, #1)], data:"x"`;
    network.simulationError = (_, count) => (count === 1 ? refusal : null);
    expect((await sender.run(signer, borrow())).ok).toBe(true);
    network.simulationError = () => refusal;
    const result = await sender.run(signer, borrow());
    expect(result).toMatchObject({ ok: false, kind: "refused" });
    expect(network.offers).toHaveLength(1);
  });

  it("signs nothing when the simulated answer is not what the visitor was shown", async () => {
    const { sender, signer, network } = setup();
    const borrower = accountId(6);
    network.foreseen = loanRefVal(contractFrom("new"), borrower);
    const shown = { borrower, shares: 10n, loan: 8n, term: 240, fee: 1n, posted: 1 };
    const changed = await sender.run(signer, actions.back(signer.address, { ...shown, fee: 2n }));
    expect(changed).toMatchObject({ ok: false, kind: "ask-taken" });
    expect(network.offers).toEqual([]);
    expect((await sender.run(signer, actions.back(signer.address, shown))).ok).toBe(true);
  });

  const lentOut = `HostError: Error(Contract, #1207)\n   0: [Diagnostic Event] contract:${market.contracts.pool}, topics:[error, Error(Contract, #1207)], data:"x"`;

  it("fills a pool that is lent out and goes on, still as one press", async () => {
    const { sender, signer, borrow, network } = setup();
    let filled = false;
    network.simulationError = (method) => (method === "borrow" && !filled ? lentOut : null);
    const land = network.land.bind(network);
    network.land = (offer) => {
      if (offer.method === "refill") filled = true;
      land(offer);
    };
    const [first, second] = await Promise.all([
      sender.run(signer, borrow()),
      sender.run(signer, borrow()),
    ]);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(network.offers.map(({ method }) => method)).toEqual(["refill", "borrow"]);
  });

  it("says that the pool is lent out when filling it did not help", async () => {
    const { sender, signer, borrow, network } = setup();
    network.simulationError = (method) => (method === "borrow" ? lentOut : null);
    expect(await sender.run(signer, borrow())).toMatchObject({ ok: false, ...LENT_OUT });
    expect(network.offers.map(({ method }) => method)).toEqual(["refill"]);
  });

  it("does not fill the pool while an earlier envelope could still land", async () => {
    const { sender, signer, borrow, network } = setup();
    network.drop = () => true;
    network.simulationError = () => (network.offers.length > 0 ? lentOut : null);
    expect(await sender.run(signer, borrow())).toMatchObject({ ok: false, ...LENT_OUT });
    expect(new Set(network.offers.map(({ method }) => method))).toEqual(new Set(["borrow"]));
  });

  it("opens only the loan that was shown", async () => {
    const { sender, signer, network } = setup();
    const draw = (name: string) =>
      sender.run(signer, actions.draw(signer.address, { escrow: contractFrom(name) } as Loan));
    network.foreseen = loanRefVal(contractFrom("newer"), signer.address);
    expect(await draw("shown")).toMatchObject({ ok: false, kind: "already-ended" });
    expect(network.offers).toEqual([]);
    expect((await draw("newer")).ok).toBe(true);
  });

  it("does not say that nothing was sent once an envelope went out", async () => {
    const { signer, borrow, network, make } = setup();
    network.drop = () => true;
    let signed = 0;
    const tired: AppSigner = {
      ...signer,
      sign: (tx) =>
        ++signed === 1
          ? signer.sign(tx)
          : Promise.reject(new WalletError("wallet-refused", "User declined")),
    };
    const declined = await make().run(tired, borrow());
    const { hash } = network.offers[0]!;
    expect(declined).toMatchObject({ ok: false, kind: "unknown-result", hash });
    // The next press of the same button, now without a network, still knows of it.
    network.unreachable = () => true;
    expect(await make().run(signer, borrow())).toMatchObject({ ok: false, kind: "unknown-result", hash });
    const other = await make().run(signer, actions.faucet(signer.address));
    expect(other).toMatchObject({ ok: false, kind: "offline", hash: null });
  });

  it("waits for a slow node instead of calling the account missing", async () => {
    const { sender, signer, borrow, network } = setup();
    let asked = 0;
    network.unreachable = () => ++asked <= 2;
    expect((await sender.run(signer, borrow())).ok).toBe(true);
    network.unreachable = () => true;
    const result = await sender.run(signer, actions.faucet(signer.address));
    expect(result).toMatchObject({ ok: false, kind: "offline", hash: null });
    expect(network.offers).toHaveLength(1);
  });

  it("gets more test XLM when the account ran out, and goes on as one press", async () => {
    const { signer, borrow, network, make } = setup();
    let empty = true;
    network.reply = () => (empty ? { status: "ERROR", code: "txInsufficientBalance" } : null);
    const asked: string[] = [];
    const topUp = async (address: string) => {
      asked.push(address);
      empty = false;
      return true;
    };
    expect((await make({ topUp }).run(signer, borrow())).ok).toBe(true);
    expect(asked).toEqual([signer.address]);
    expect(network.done).toHaveLength(1);
  });

  it("says that the test XLM ran out when no more came", async () => {
    const { signer, borrow, network, make } = setup();
    const empty = { ok: false, kind: "no-fees" };
    network.reply = () => ({ status: "ERROR", code: "txInsufficientBalance" });
    expect(await make({ topUp: async () => false }).run(signer, borrow())).toMatchObject(empty);
    network.funded = false;
    expect(await make().run(signer, borrow())).toMatchObject(empty);
  });

  it("names the contract an error started in", () => {
    const [outer, inner] = [contractFrom("outer"), contractFrom("inner")];
    const log = [
      "HostError: Error(Contract, #3)",
      `0: contract:${outer}, topics:[error, Error(Contract, #3)], data:"escalating"`,
      `1: contract:${inner}, topics:[error, Error(Contract, #3)], data:"failing"`,
    ].join("\n");
    expect(refusalFrom(log)).toMatchObject({ contract: inner, code: 3 });
  });

  it("does not send an envelope the wallet changed", async () => {
    const { signer, sender, borrow, network, keypair } = setup();
    const wallet: AppSigner = {
      ...signer,
      sign: async (tx: Transaction) => {
        const other = TransactionBuilder.cloneFrom(tx, { fee: "999" }).build();
        other.sign(keypair);
        return other.toXDR();
      },
    };
    expect(await sender.run(wallet, borrow())).toMatchObject({ ok: false, kind: "wallet-failed" });
    expect(network.offers).toEqual([]);
  });

  it("sends nothing when the browser will not save it", async () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new Error("full");
    };
    const { sender, signer, borrow, network } = setup(storage);
    expect(await sender.run(signer, borrow())).toMatchObject({ ok: false, kind: "refused" });
    expect(network.offers).toEqual([]);
  });

  it("never saves the secret key", async () => {
    const { sender, signer, borrow, storage, keypair } = setup();
    await sender.run(signer, borrow());
    expect(JSON.stringify(storage.dump())).not.toContain(keypair.secret());
  });
});
