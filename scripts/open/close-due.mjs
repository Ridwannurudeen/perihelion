#!/usr/bin/env node
// Closes past-due loans on the open practice market.
// Usage: node scripts/open/close-due.mjs [--send] [--grace-minutes <n>] [--leave <n>]
// Without --send it only reads and simulates. With --send it closes the chosen
// loans one at a time and exits 1 if any of them could not be closed.
// Needs `npm ci` in web/ or keeper/ first, for the Stellar SDK.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const MARKET_FILE = path.join(REPO_ROOT, "web/src/app/market.testnet.json");
const KEY_FILE = path.join(homedir(), ".perihelion-close-due", "key");
const TESTNET = "Test SDF Network ; September 2015";
/** Stands in for the caller of a simulation. Nobody has its key. */
const NOBODY = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const OPEN = 1;
const SETTLED = 2;
/** The desk's list drops its oldest loan when it is this long. */
const MAX_RECENT = 100;
const RATE_SCALAR = 1_000_000_000_000n;

const TIME_LIMIT_SECONDS = 60;
const INCLUSION_FEE = "1000000";
/** The same room on top of the simulated cost as the app leaves, see web/src/sandbox/tx.ts. */
const INSTRUCTION_MARGIN = 20_000_000;
const WRITE_MARGIN = 4096;
const RESOURCE_FEE_MARGIN = 1_000_000n;

const ESCROW_ERRORS = {
  1: "WrongState",
  3: "NotSettleable",
  5: "TopupTooLow",
  8: "AuctionDecaying",
  20: "PositionNotEmpty",
};

export function requireTestnet(passphrase) {
  if (passphrase !== TESTNET) {
    throw new Error(`Refused: this tool runs on the Stellar testnet only, not on "${passphrase}".`);
  }
}

/**
 * The open loans past their due time, the most recently due first, each with
 * what to do: `leave` for the first few, `wait` within the grace time, and
 * `close` for the rest. The due rule is the escrow's own: now >= maturity.
 */
export function chooseLoans(loans, now, { graceSeconds, leave }) {
  return loans
    .filter((loan) => loan.status === OPEN && now >= loan.maturity)
    .sort((a, b) => b.maturity - a.maturity)
    .map((loan, index) => {
      const overdue = now - loan.maturity;
      const choice = index < leave ? "leave" : overdue < graceSeconds ? "wait" : "close";
      return { ...loan, overdue, choice };
    });
}

/** What a failed simulation of `settle` says, and whether the escrow asks the caller for cash. */
export function readRefusal(message, escrow) {
  const code = /Error\(Contract,\s*#(\d+)\)/.exec(message)?.[1];
  if (!code) return { needsTopup: false, text: message.split("\n")[0].slice(0, 200) };
  // The log is newest first, so the last match is the contract the error started in.
  const pattern = new RegExp(`contract:(C[A-Z2-7]{55}), topics:\\[error, Error\\(Contract, #${code}\\)`, "g");
  const origin = [...message.matchAll(pattern)].at(-1)?.[1] ?? escrow;
  if (origin !== escrow) return { needsTopup: false, text: `contract ${origin} refused with error ${code}` };
  return { needsTopup: code === "5", text: `the escrow refused with ${ESCROW_ERRORS[code] ?? "error"} (${code})` };
}

function wholeNumber(name, text) {
  if (!/^\d+$/.test(text)) throw new Error(`--${name} takes a whole number, not "${text}".`);
  return Number(text);
}

export function readOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      send: { type: "boolean", default: false },
      "grace-minutes": { type: "string", default: "60" },
      leave: { type: "string", default: "2" },
    },
  });
  return {
    send: values.send,
    graceSeconds: wholeNumber("grace-minutes", values["grace-minutes"]) * 60,
    leave: wholeNumber("leave", values.leave),
  };
}

function loadSdk() {
  for (const folder of ["web", "keeper"]) {
    const require = createRequire(path.join(REPO_ROOT, folder, "package.json"));
    try {
      return require("@stellar/stellar-sdk");
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
    }
  }
  throw new Error("The Stellar SDK is not installed. Run `npm ci` in web/ or keeper/ first.");
}

const textOf = (error) => (error instanceof Error ? error.message : String(error));

const money = (amount) => `${amount / 10_000_000n}.${String(amount % 10_000_000n).padStart(7, "0")}`;

function span(seconds) {
  const minutes = Math.floor(seconds / 60);
  const parts = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
  return `${parts[0] ? `${parts[0]}d ` : ""}${parts[1]}h ${String(parts[2]).padStart(2, "0")}m`;
}

/** The public node drops a request now and then. A read is safe to ask again. */
async function again(ask) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await ask();
    } catch (error) {
      if (attempt === 3) throw error;
      await sleep(1000 * attempt);
    }
  }
}

class Desk {
  constructor(sdk, market) {
    this.sdk = sdk;
    this.market = market;
    this.server = new sdk.rpc.Server(market.rpcUrl, { timeout: 15_000 });
  }

  /** The chain's clock, which is the one the escrow asks. */
  async now() {
    const { closeTime } = await again(() => this.server.getLatestLedger());
    if (!(Number(closeTime) > 0)) throw new Error("The latest ledger has no close time.");
    return Number(closeTime);
  }

  call(account, now, contract, method, ...args) {
    return new this.sdk.TransactionBuilder(account, {
      fee: INCLUSION_FEE,
      networkPassphrase: TESTNET,
      timebounds: { minTime: 0, maxTime: now + TIME_LIMIT_SECONDS },
    })
      .addOperation(new this.sdk.Contract(contract).call(method, ...args))
      .build();
  }

  /** `settle(caller, max_topup)`. The zero means that the escrow may take nothing from the caller. */
  settleCall(account, now, escrow) {
    const { Address, nativeToScVal } = this.sdk;
    const caller = new Address(account.accountId()).toScVal();
    return this.call(account, now, escrow, "settle", caller, nativeToScVal(0n, { type: "i128" }));
  }

  simulate(tx) {
    return again(() => this.server.simulateTransaction(tx));
  }

  async read(now, contract, method, ...args) {
    const answer = await this.simulate(
      this.call(new this.sdk.Account(NOBODY, "0"), now, contract, method, ...args),
    );
    if (answer.error) throw new Error(`${method} could not be read: ${answer.error.split("\n")[0]}`);
    return this.sdk.scValToNative(answer.result.retval);
  }

  entryKey(contract, key) {
    const { Address, xdr } = this.sdk;
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contract).toScAddress(),
        key,
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
  }

  /** Every loan the desk lists, as the ledger holds it. */
  async loans(now) {
    const { Address, scValToNative, xdr } = this.sdk;
    const { desk, pool, cash, share } = this.market.contracts;
    const [refs, reserve] = await Promise.all([
      this.read(now, desk, "recent"),
      this.read(now, pool, "get_reserve", new Address(cash).toScVal()),
    ]);
    const held = (kind, holder) =>
      xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(kind), new Address(holder).toScVal()]);
    const keysOf = ({ escrow }) => ({
      escrow: this.entryKey(escrow, xdr.ScVal.scvLedgerKeyContractInstance()),
      position: this.entryKey(pool, held("Positions", escrow)),
      shares: this.entryKey(share, held("Balance", escrow)),
    });
    const entries = new Map();
    const keys = refs.flatMap((ref) => Object.values(keysOf(ref)));
    // The network answers at most 200 keys at once.
    for (let at = 0; at < keys.length; at += 200) {
      const answer = await again(() => this.server.getLedgerEntries(...keys.slice(at, at + 200)));
      for (const { key, val } of answer.entries) entries.set(key.toXDR("base64"), val.contractData().val());
    }
    return refs.map((ref) => {
      const keyOf = keysOf(ref);
      const find = (name) => entries.get(keyOf[name].toXDR("base64"));
      const storage = find("escrow")?.instance().storage() ?? [];
      const terms = storage.find((item) => String(scValToNative(item.key())) === "Loan");
      if (!terms) throw new Error(`The loan ${ref.escrow} could not be read.`);
      const position = find("position");
      const debt = position ? scValToNative(position).liabilities[String(reserve.config.index)] : 0n;
      const shares = find("shares");
      return {
        escrow: ref.escrow,
        borrower: ref.borrower,
        maturity: Number(ref.maturity),
        status: scValToNative(terms.val()).status,
        owed: (BigInt(debt ?? 0n) * reserve.data.d_rate + RATE_SCALAR - 1n) / RATE_SCALAR,
        shares:
          ref.taken_back_at > 0n
            ? "taken back"
            : shares && !scValToNative(shares).authorized
              ? "frozen"
              : "free",
      };
    });
  }

  async tryOut(loan, now) {
    const answer = await this.simulate(
      this.settleCall(new this.sdk.Account(NOBODY, "0"), now, loan.escrow),
    );
    if (answer.error) return { ok: false, ...readRefusal(answer.error, loan.escrow) };
    if (answer.restorePreamble) return { ok: false, needsTopup: false, text: "an archived entry must be restored first" };
    return { ok: true, fee: BigInt(answer.minResourceFee) };
  }

  /** The tool's own throwaway account. Made and funded the first time. */
  async account() {
    const { Keypair } = this.sdk;
    if (!existsSync(KEY_FILE)) {
      mkdirSync(path.dirname(KEY_FILE), { recursive: true, mode: 0o700 });
      writeFileSync(KEY_FILE, `${Keypair.random().secret()}\n`, { flag: "wx", mode: 0o600 });
    }
    let keypair;
    try {
      keypair = Keypair.fromSecret(readFileSync(KEY_FILE, "utf8").trim());
    } catch {
      throw new Error(`${KEY_FILE} does not hold a usable key.`);
    }
    const address = keypair.publicKey();
    const { entries } = await again(() =>
      this.server.getLedgerEntries(
        this.sdk.xdr.LedgerKey.account(
          new this.sdk.xdr.LedgerKeyAccount({ accountId: keypair.xdrAccountId() }),
        ),
      ),
    );
    if (entries.length === 0) {
      const answer = await fetch(`${this.market.friendbotUrl}?addr=${address}`);
      if (!answer.ok) throw new Error(`Friendbot did not fund ${address}: HTTP ${answer.status}.`);
      // The node can be a ledger behind Friendbot.
      for (let attempt = 1; ; attempt += 1) {
        try {
          await this.server.getAccount(address);
          break;
        } catch (error) {
          if (attempt === 15) throw error;
          await sleep(1000);
        }
      }
    }
    return keypair;
  }

  async settle(loan, keypair) {
    const { SorobanDataBuilder, rpc } = this.sdk;
    const now = await this.now();
    const account = await again(() => this.server.getAccount(keypair.publicKey()));
    const call = this.settleCall(account, now, loan.escrow);
    const answer = await this.simulate(call);
    if (answer.error) throw new Error(readRefusal(answer.error, loan.escrow).text);
    if (answer.restorePreamble) throw new Error("an archived entry must be restored first");

    const data = answer.transactionData.build();
    const resources = data.resources();
    answer.transactionData = new SorobanDataBuilder(data)
      .setResources(
        resources.instructions() + INSTRUCTION_MARGIN,
        resources.diskReadBytes(),
        resources.writeBytes() + WRITE_MARGIN,
      )
      .setResourceFee(BigInt(answer.minResourceFee) + RESOURCE_FEE_MARGIN);
    const tx = rpc.assembleTransaction(call, answer).build();
    tx.sign(keypair);
    return this.confirm(tx, now + TIME_LIMIT_SECONDS);
  }

  /**
   * Offers one signed transaction until the ledger holds it or its time limit
   * has passed. It can land only once, so offering it again is safe.
   */
  async confirm(tx, until) {
    const hash = Buffer.from(tx.hash()).toString("hex");
    const giveUp = Date.now() + 3 * TIME_LIMIT_SECONDS * 1000;
    for (let round = 0; Date.now() < giveUp; round += 1) {
      if (round % 5 === 0) {
        const sent = await this.server.sendTransaction(tx).catch(() => null);
        // A later refusal can mean that an earlier offer has landed.
        if (round === 0 && sent?.status === "ERROR") {
          throw new Error(`the network refused ${hash}: ${sent.errorResult?.result().switch().name ?? "no reason given"}`);
        }
      }
      await sleep(1000);
      const found = await this.server.getTransaction(hash).catch(() => null);
      if (found?.status === "SUCCESS") return { hash, ledger: found.ledger };
      if (found?.status === "FAILED") throw new Error(`transaction ${hash} failed on the ledger`);
      if (found && Number(found.latestLedgerCloseTime) > until) {
        throw new Error(`transaction ${hash} ran out of time and never landed`);
      }
    }
    throw new Error(`transaction ${hash} has no known result, look it up`);
  }
}

const CHOICES = {
  close: "CLOSE",
  wait: "wait: still within the grace time",
  leave: "leave: kept open for visitors",
};

async function main() {
  const options = readOptions(process.argv.slice(2));
  const market = JSON.parse(readFileSync(MARKET_FILE, "utf8"));
  requireTestnet(market.networkPassphrase);
  const desk = new Desk(loadSdk(), market);
  requireTestnet((await again(() => desk.server.getNetwork())).passphrase);

  const now = await desk.now();
  const all = await desk.loans(now);
  const overdue = chooseLoans(all, now, options);
  const open = all.filter(({ status }) => status === OPEN).length;
  console.log(`Open desk ${market.contracts.desk} on testnet, ${new Date(now * 1000).toISOString()}`);
  console.log(`${all.length} loans listed, ${open} open, ${overdue.length} past due.`);
  if (all.length >= MAX_RECENT) {
    console.log(`The desk lists only its newest ${MAX_RECENT} loans. An older open loan would not be shown here.`);
  }

  const ready = [];
  for (const [index, loan] of overdue.entries()) {
    const trial = await desk.tryOut(loan, now);
    console.log(`\n${index + 1}. ${loan.escrow}  ${CHOICES[loan.choice]}`);
    console.log(`   borrower ${loan.borrower}`);
    console.log(`   owes ${money(loan.owed)}, overdue ${span(loan.overdue)}, shares ${loan.shares}`);
    if (trial.ok) {
      console.log(`   simulation: would close with no top-up, for a network fee of about ${money(trial.fee)} XLM`);
    } else if (trial.needsTopup) {
      console.log("   simulation: the locked cash is short, so the caller would have to add cash. Never closed by this tool.");
    } else {
      console.log(`   simulation: would fail, ${trial.text}`);
    }
    if (loan.choice === "close" && !trial.needsTopup) ready.push(loan);
  }

  if (!options.send) {
    console.log(`\nDry run, nothing sent. --send would try to close ${ready.length}.`);
    return;
  }
  if (ready.length === 0) {
    console.log("\nNothing to close.");
    return;
  }

  const keypair = await desk.account();
  console.log(`\nClosing ${ready.length} from ${keypair.publicKey()}`);
  let closed = 0;
  let already = 0;
  let failed = 0;
  for (const loan of ready) {
    try {
      const { hash, ledger } = await desk.settle(loan, keypair);
      closed += 1;
      console.log(`closed ${loan.escrow}  ledger ${ledger}  ${hash}`);
    } catch (error) {
      const seen = await desk.loans(now).catch(() => []);
      if (seen.find(({ escrow }) => escrow === loan.escrow)?.status === SETTLED) {
        already += 1;
        console.log(`already closed ${loan.escrow}  (${textOf(error)})`);
      } else {
        failed += 1;
        console.error(`FAILED ${loan.escrow}  ${textOf(error)}`);
      }
    }
  }
  console.log(`\n${closed} closed, ${already} already closed, ${failed} failed.`);
  if (failed > 0) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    console.error(textOf(error));
    process.exitCode = 2;
  }
}
