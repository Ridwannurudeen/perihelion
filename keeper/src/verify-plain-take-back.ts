/**
 * Checks a record of scripts/plain-take-back.sh: a loan on raw shares in a
 * plain Blend pool whose shares the issuer takes back. Every amount is read
 * from the signed calls and from the events that the transaction results
 * commit to, never from the record's own summary alone.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { errorMessage } from "./logger.js";
import { prepareNetwork } from "./network.js";
import {
  decodeContractInvocations,
  decodeEnvelopeSource,
  decodeTransactionMeta,
  validateReceiptEnvelope,
  type ArchivedReceipt,
  type DecodedTransactionMeta,
} from "./verify-demo.js";
import {
  comparableMeta,
  fetchAccountTransactions,
  fetchChainMeta,
  readJson,
  receiptContentsProblem,
} from "./verify-keeper-loan.js";

const PASSPHRASES: Record<string, string> = {
  testnet: "Test SDF Network ; September 2015",
  local: "Standalone Network ; February 2017",
};
const ENDPOINTS = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
};

const SHARES = 200_000_000n;
const LOAN = 170_000_000n;
const CLOSER_CASH = 190_000_000n;
const NEIGHBOUR_EXTRA = 10_000_000n;
const NEIGHBOUR_SHARES = 10_000_000_000n;
const NEIGHBOUR_LOAN = 1_000_000_000n;
const EVERYTHING = 1_000_000_000_000_000n;
const PRICE = 10_000_000n;
const LOW_PRICE = 9_000_000n;
/** Blend asks for nothing from this many ledgers after an auction starts. */
const FREE_AFTER = 400;
/** The Stellar asset contract's balance error. */
const NO_SHARES = "Error(Contract, #10)";

interface Position {
  shares: string;
  debt: string;
  lent: string;
}

interface Reading {
  ledger: number;
  poolSharesHeld: string;
  poolSharesOnBooks: string;
  poolCash: string;
  backstopLp: string;
  borrower: Position;
  neighbour: Position;
  closer: Position;
  lender: Position;
  backstop: Position;
}

const READINGS = ["opened", "taken_back", "refused", "on_backstop", "done"] as const;
const CONTRACTS = ["pool", "factory", "backstop", "comet", "oracle", "gated", "usdc"] as const;
const ACCOUNTS = ["borrower", "neighbour", "closer", "lender", "issuer", "admin"] as const;

export interface PlainTakeBackRecord {
  schemaVersion: number;
  kind: string;
  run: string;
  network: string;
  networkPassphrase: string;
  sourceRevision: string;
  startedAt: string;
  finishedAt: string;
  contracts: Record<(typeof CONTRACTS)[number], string>;
  accounts: Record<(typeof ACCOUNTS)[number], string>;
  terms: { collateral: string; borrow: string; priceBefore: string; priceLow: string };
  emptyFill: string;
  closeAuctionLedger: number;
  simulations: { name: string; ledger: number; outcome: string }[];
  readings: Record<(typeof READINGS)[number], Reading>;
  txs: { label: string; hash: string; ledger: number; at: string; status: string }[];
}

/** The part of an issuer-loans record (scripts/demo-issuer.sh) that the pair needs. */
export interface CoveredRecord {
  kind?: string;
  network?: string;
  status?: string;
  run?: string;
  loanD?: { borrow?: string; collateral?: string; clawedBackGated?: string; debtRepaidFromReceipt?: string };
}

export interface ChainReader {
  transaction(hash: string): Promise<{ successful: boolean; envelopeXdr: string; resultXdr: string; ledger: number }>;
  meta(hash: string): ReturnType<typeof fetchChainMeta>;
  sentBy(account: string): Promise<string[]>;
}

export interface PlainTakeBackInput {
  record: PlainTakeBackRecord;
  receipts: ReadonlyMap<string, ArchivedReceipt>;
  /** deployments/testnet.json, whose pool a testnet run must use. */
  published?: { contracts: Record<string, string>; issuer: string; admin: string };
  covered?: CoveredRecord;
  chain?: ChainReader;
}

export interface PlainCheck {
  id: string;
  ok: boolean;
  skipped?: boolean;
  detail: string;
}

interface Call {
  source: string;
  contract: string;
  fn: string;
  args: unknown[];
}

const usd = (value: bigint): string => `${value / PRICE}.${(value % PRICE).toString().padStart(7, "0")}`;

function plain(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item));
}

/** The one signed call that each label may stand for. */
function expectedCall(record: PlainTakeBackRecord, label: string): Call | null {
  const c = record.contracts;
  const a = record.accounts;
  const kind = label.replace(/_\d+$/, "");
  const call = (source: string, contract: string, fn: string, ...args: unknown[]): Call => ({ source, contract, fn, args });
  const request = (type: number, address: string, amount: bigint | string) => ({ address, amount, request_type: type });
  const submit = (from: string, to: string, ...requests: unknown[]) => call(from, c.pool, "submit", from, from, to, requests);
  switch (kind) {
    case "approve_borrower":
      return call(a.issuer, c.gated, "set_authorized", a.borrower, true);
    case "approve_closer":
      return call(a.issuer, c.gated, "set_authorized", a.closer, true);
    case "mint_shares":
      return call(a.issuer, c.gated, "mint", a.borrower, SHARES);
    case "cash_closer":
      return submit(a.lender, a.closer, request(1, c.usdc, CLOSER_CASH));
    case "cash_neighbour":
      return submit(a.lender, a.neighbour, request(1, c.usdc, NEIGHBOUR_EXTRA));
    case "neighbour_opens":
      return submit(a.neighbour, a.neighbour, request(2, c.gated, NEIGHBOUR_SHARES), request(4, c.usdc, NEIGHBOUR_LOAN));
    case "open":
      return submit(a.borrower, a.borrower, request(2, c.gated, SHARES), request(4, c.usdc, LOAN));
    case "price_down":
      return call(a.admin, c.oracle, "set_price_stable", [PRICE, LOW_PRICE]);
    case "price_back":
      return call(a.admin, c.oracle, "set_price_stable", [PRICE, PRICE]);
    case "auction":
      return call(a.closer, c.pool, "new_auction", 0, a.borrower, [c.usdc], [c.gated], 100);
    case "auction_delete":
      return call(a.closer, c.pool, "del_auction", 0, a.borrower);
    case "take_back":
      return call(a.issuer, c.gated, "clawback", c.pool, SHARES);
    // What the neighbour and the closer hand in is their whole balance, so
    // Blend's own events say what was used.
    case "neighbour_leaves":
      return submit(a.neighbour, a.neighbour, request(5, c.usdc, "any"), request(3, c.gated, EVERYTHING));
    case "close":
      return submit(a.closer, a.closer, request(6, a.borrower, 100n), request(5, c.usdc, CLOSER_CASH), request(3, c.gated, SHARES));
    case "empty_fill":
      return submit(a.closer, a.closer, request(6, a.borrower, 100n));
    case "backstop_auction":
      return call(a.closer, c.pool, "new_auction", 1, c.backstop, [c.usdc], [c.comet], 100);
    case "backstop_fill":
      return submit(a.closer, a.closer, request(7, c.backstop, 100n), request(5, c.usdc, "any"));
    default:
      return null;
  }
}

/** Account setup is classic: the operation's type and the account it is for. */
function setupProblem(record: PlainTakeBackRecord, label: string, envelopeXdr: string): string | null {
  const who = /^(?:fund_tplain-.+-|trust_(?:shares|usdc)_)(borrower|closer)(?:_xlm)?$/.exec(label)?.[1];
  if (who !== "borrower" && who !== "closer") return "unknown step";
  const tx = TransactionBuilder.fromXDR(envelopeXdr, record.networkPassphrase);
  if (tx.operations.length !== 1) return "more than one operation";
  const operation = tx.operations[0];
  const source = decodeEnvelopeSource(envelopeXdr, record.networkPassphrase);
  if (label.startsWith("fund_")) {
    return operation.type === "createAccount" && operation.destination === record.accounts[who] && source === record.accounts.neighbour
      ? null
      : `does not create the ${who}'s account`;
  }
  return operation.type === "changeTrust" && source === record.accounts[who] ? null : `is not the ${who}'s trustline`;
}

function callProblem(record: PlainTakeBackRecord, label: string, envelopeXdr: string): string | null {
  const wanted = expectedCall(record, label);
  if (!wanted) return setupProblem(record, label, envelopeXdr);
  const calls = decodeContractInvocations(envelopeXdr);
  if (calls?.length !== 1) return "does not hold exactly one contract call";
  const [call] = calls;
  if (decodeEnvelopeSource(envelopeXdr, record.networkPassphrase) !== wanted.source) return "sent from another account";
  if (call.contractId !== wanted.contract || call.functionName !== wanted.fn) return `calls ${call.functionName}, not ${wanted.fn}`;
  const got = JSON.parse(plain(call.args)) as unknown[];
  const want = JSON.parse(plain(wanted.args)) as unknown[];
  if (wanted.fn === "submit") {
    const amounts = got[3] as { amount: string }[];
    (want[3] as { amount: string }[]).forEach((item, index) => {
      if (item.amount === "any" && BigInt(amounts[index]?.amount ?? 0) > 0n) item.amount = amounts[index].amount;
    });
  }
  return plain(got) === plain(want) ? null : `sent ${plain(got)} instead of ${plain(want)}`;
}

/** A failed call must have been refused by the contract, not have run out of fees. */
function trapped(resultXdr: string): boolean {
  const result = xdr.TransactionResult.fromXDR(resultXdr, "base64").result();
  if (result.switch().name !== "txFailed") return false;
  const operations = result.results();
  return operations.length === 1 && operations[0].tr().invokeHostFunctionResult().switch().name === "invokeHostFunctionTrapped";
}

export async function verifyPlainTakeBack(input: PlainTakeBackInput): Promise<PlainCheck[]> {
  const { record, receipts, published, covered, chain } = input;
  const checks: PlainCheck[] = [];
  const add = (id: string, ok: boolean, detail: string): void => void checks.push({ id, ok, detail });
  const skip = (id: string, detail: string): void => void checks.push({ id, ok: true, skipped: true, detail });
  const guard = (id: string, check: () => string[], detail: () => string): void => {
    try {
      const problems = check();
      add(id, problems.length === 0, problems.length === 0 ? detail() : problems.join("; "));
    } catch (error) {
      add(id, false, errorMessage(error));
    }
  };
  const { contracts: c, accounts: a, readings: r } = record;
  const txs = record.txs;
  const kindOf = (label: string): string => label.replace(/_\d+$/, "");
  const all = (kind: string) => txs.filter((tx) => kindOf(tx.label) === kind);
  const one = (label: string) => {
    const tx = txs.find((entry) => entry.label === label);
    if (!tx) throw new Error(`step ${label} is missing`);
    return tx;
  };
  const metas = new Map<string, DecodedTransactionMeta>();
  const meta = (hash: string): DecodedTransactionMeta => {
    let decoded = metas.get(hash);
    if (!decoded) {
      decoded = decodeTransactionMeta(receipts.get(hash)?.resultMetaXdr ?? "", [c.gated, c.usdc, c.comet]);
      metas.set(hash, decoded);
    }
    return decoded;
  };
  const moved = (hash: string, token: string, from: string | null, to: string | null): bigint =>
    meta(hash)
      .movements.filter((move) => move.contract === token && move.from === from && move.to === to)
      .reduce((sum, move) => sum + (move.amount ?? 0n), 0n);
  /** What Blend answers to submit: the sender's position afterwards, by reserve index. */
  const position = (hash: string): { collateral: Record<string, bigint>; liabilities: Record<string, bigint> } =>
    meta(hash).returnValue as { collateral: Record<string, bigint>; liabilities: Record<string, bigint> };

  guard(
    "record",
    () => {
      const problems: string[] = [];
      if (record.schemaVersion !== 1 || record.kind !== "plain-take-back") problems.push("not a plain-take-back record");
      if (record.networkPassphrase !== PASSPHRASES[record.network]) problems.push("network and passphrase do not match");
      if (!/^[0-9a-f]{40}$/.test(record.sourceRevision)) problems.push("no source revision");
      if (new Set(ACCOUNTS.map((name) => a[name])).size !== ACCOUNTS.length) problems.push("two roles share one account");
      const terms = { collateral: `${SHARES}`, borrow: `${LOAN}`, priceBefore: `${PRICE}`, priceLow: `${LOW_PRICE}` };
      if (plain(record.terms) !== plain(terms)) problems.push("terms differ from Loan D's");
      if (record.startedAt !== txs[0]?.at || record.finishedAt !== txs[txs.length - 1]?.at) problems.push("start or end time is not the first or last transaction's");
      return problems;
    },
    () => `run ${record.run} on ${record.network}, 20 shares and 17 USDC`,
  );

  if (record.network === "testnet") {
    guard(
      "pool",
      () => {
        if (!published) return ["deployments/testnet.json is missing"];
        const wrong: string[] = CONTRACTS.filter((name) => c[name] !== published.contracts[name]);
        if (a.issuer !== published.issuer) wrong.push("issuer");
        if (a.admin !== published.admin) wrong.push("admin");
        return wrong.length ? [`not the older public pool: ${wrong.join(", ")}`] : [];
      },
      () => `the older public pool ${c.pool}, on Blend's own testnet factory`,
    );
  } else {
    skip("pool", "a local copy of the older pool");
  }

  guard(
    "receipts",
    () => {
      const problems: string[] = [];
      const listed = new Set(txs.map((tx) => tx.hash));
      if (listed.size !== txs.length || new Set(txs.map((tx) => tx.label)).size !== txs.length) problems.push("a step or hash is listed twice");
      for (const hash of receipts.keys()) if (!listed.has(hash)) problems.push(`receipt ${hash} is not in the record`);
      txs.forEach((tx, index) => {
        const receipt = receipts.get(tx.hash);
        if (!receipt) {
          problems.push(`${tx.label}: receipt missing`);
          return;
        }
        if (receipt.hash !== tx.hash || receipt.ledger !== tx.ledger || receipt.createdAt !== tx.at || receipt.status !== tx.status) {
          problems.push(`${tx.label}: record and receipt disagree`);
        }
        if (index > 0 && tx.ledger <= txs[index - 1].ledger) problems.push(`${tx.label}: out of order`);
        if (tx.label === "close") return;
        const problem = tx.status === "SUCCESS" ? validateReceiptEnvelope(receipt, record.networkPassphrase, tx.hash) : `status ${tx.status}`;
        if (problem) problems.push(`${tx.label}: ${problem}`);
        // A classic result holds no event hash; its operation is checked below.
        else if (expectedCall(record, tx.label)) {
          const contents = receiptContentsProblem(receipt);
          if (contents) problems.push(`${tx.label}: ${contents}`);
        }
      });
      return problems;
    },
    () => `${txs.length} transactions, each with a receipt whose hash, result and events agree`,
  );

  guard(
    "calls",
    () =>
      txs.flatMap((tx) => {
        const problem = callProblem(record, tx.label, receipts.get(tx.hash)?.envelopeXdr ?? "");
        return problem ? [`${tx.label}: ${problem}`] : [];
      }),
    () => "every signed call is the one its step names, from the account and with the amounts it names",
  );

  guard(
    "steps",
    () => {
      const problems: string[] = [];
      const line = [
        "approve_borrower", "approve_closer", "mint_shares", "cash_closer", "cash_neighbour", "open", "price_down",
      ].map(one);
      const auctions = all("auction");
      const signed = auctions.filter((tx) => tx.ledger < one("take_back").ledger);
      if (!signed.length) return ["no liquidation was started before the shares were taken back"];
      const last = all("backstop_fill").at(-1);
      if (!last) return ["the backstop's debt was never repaid"];
      line.push(signed[signed.length - 1], ...["take_back", "neighbour_leaves", "close", record.emptyFill, "price_back"].map(one), last);
      line.forEach((tx, index) => {
        if (index > 0 && tx.ledger <= line[index - 1].ledger) problems.push(`${tx.label} comes before ${line[index - 1].label}`);
      });
      if (all("empty_fill").length !== 1) problems.push("the empty claim was not taken exactly once");
      return problems;
    },
    () => "loan, price fall, liquidation, take-back, neighbour leaves, closing call, empty claim, backstop, in this order",
  );

  let debtTokens = 0n;
  guard(
    "loan",
    () => {
      const { hash } = one("open");
      const after = position(hash);
      debtTokens = after.liabilities["0"] ?? 0n;
      if (moved(hash, c.gated, a.borrower, c.pool) !== SHARES || after.collateral["1"] !== SHARES) return ["the pool did not get 20 shares"];
      if (moved(hash, c.usdc, c.pool, a.borrower) !== LOAN || debtTokens <= 0n) return ["the borrower did not get 17 USDC as a loan"];
      return [];
    },
    () => "the borrower put 20 raw shares into the pool and got 17 USDC",
  );

  guard(
    "take_back",
    () => (moved(one("take_back").hash, c.gated, c.pool, null) === SHARES ? [] : ["20 shares did not leave the pool"]),
    () => "the issuer took 20 shares back out of the pool",
  );

  guard(
    "neighbour",
    () => {
      const { hash } = one("neighbour_leaves");
      const out = moved(hash, c.gated, c.pool, a.neighbour);
      const after = position(hash);
      const problems: string[] = [];
      if (out <= 0n || Object.keys(after.collateral).length || Object.keys(after.liabilities).length) problems.push("the neighbour did not leave with everything");
      if (BigInt(r.opened.neighbour.shares) !== out) problems.push("the neighbour's shares differ from the reading");
      if (BigInt(r.opened.poolSharesHeld) !== out + SHARES) problems.push("the pool held other shares too");
      return problems;
    },
    () => "the neighbour repaid and left first, with every share the pool still had",
  );

  guard(
    "closing_call",
    () => {
      const tx = one("close");
      const receipt = receipts.get(tx.hash);
      const signed = TransactionBuilder.fromXDR(receipt?.envelopeXdr ?? "", record.networkPassphrase);
      const problems: string[] = [];
      if (signed.hash().toString("hex") !== tx.hash) problems.push("the envelope has another hash");
      if (tx.status !== "FAILED" || !trapped(receipt?.resultXdr ?? "")) problems.push("the closing call was not refused by the contract");
      const names = record.simulations.map((item) => item.name);
      if (new Set(names).size !== names.length) problems.push("a simulation is listed twice");
      const before = record.simulations.find((item) => item.name === "before_take_back");
      const after = record.simulations.find((item) => item.name === "after_neighbour_left");
      if (before?.outcome !== "works" || before.ledger <= record.closeAuctionLedger || before.ledger > one("take_back").ledger) {
        problems.push("no working simulation before the take-back");
      }
      if (after?.outcome !== NO_SHARES || after.ledger < one("neighbour_leaves").ledger || after.ledger > tx.ledger) {
        problems.push("no refused simulation after the neighbour left");
      }
      return problems;
    },
    () => "the closer's signed call worked in simulation before the take-back and failed on chain after it",
  );

  guard(
    "debt_moves",
    () => {
      const tx = one(record.emptyFill);
      const problems: string[] = [];
      if (tx.ledger < record.closeAuctionLedger + FREE_AFTER) problems.push("the claim was taken before it was free");
      if (meta(tx.hash).movements.length) problems.push("the empty claim moved money or shares");
      if (Object.keys(position(tx.hash).liabilities).length) problems.push("the closer took over a debt");
      const bad = meta(tx.hash).events.filter((event) => event.contract === c.pool && event.name === "bad_debt");
      if (bad.length !== 1 || bad[0].topics[1] !== a.borrower || bad[0].topics[2] !== c.usdc || bad[0].data !== debtTokens) {
        problems.push("Blend did not move the borrower's whole debt to the backstop");
      }
      return problems;
    },
    () => "nobody paid for the empty claim, and Blend moved the whole debt to the backstop",
  );

  guard(
    "backstop_pays",
    () => {
      const fills = all("backstop_fill");
      // Blend returns what was paid beyond the debt.
      const paid = fills.reduce((sum, tx) => sum + moved(tx.hash, c.usdc, a.closer, c.pool) - moved(tx.hash, c.usdc, c.pool, a.closer), 0n);
      const tokens = fills.reduce((sum, tx) => sum + moved(tx.hash, c.comet, c.backstop, a.closer), 0n);
      const problems: string[] = [];
      if (paid < LOAN) problems.push(`only ${usd(paid)} USDC came back to the pool`);
      if (tokens <= 0n || BigInt(r.on_backstop.backstopLp) - BigInt(r.done.backstopLp) !== tokens) problems.push("the backstop's LP tokens do not add up");
      if (fills.some((tx) => Object.keys(position(tx.hash).liabilities).length)) problems.push("the closer kept a debt");
      if (txs.some((tx) => tx.label !== "close" && expectedCall(record, tx.label) && meta(tx.hash).events.some((event) => event.name === "defaulted_debt"))) {
        problems.push("lenders lost money");
      }
      return problems;
    },
    () => "the closer repaid at least 17 USDC and got LP tokens of the backstop's depositors",
  );

  guard(
    "readings",
    () => {
      const problems: string[] = [];
      const want = (ok: boolean, text: string): void => void (ok || problems.push(text));
      const span: Record<(typeof READINGS)[number], [string, string | null]> = {
        opened: ["open", "take_back"],
        taken_back: ["take_back", "neighbour_leaves"],
        refused: ["close", record.emptyFill],
        on_backstop: ["price_back", null],
        done: [all("backstop_fill").at(-1)?.label ?? "backstop_fill_1", null],
      };
      for (const name of READINGS) {
        const [from, to] = span[name];
        want(r[name].ledger >= one(from).ledger && (to === null || r[name].ledger <= one(to).ledger), `reading ${name} was not taken after ${from}`);
      }
      const n = BigInt;
      want(n(r.opened.borrower.shares) === SHARES && n(r.opened.borrower.debt) >= LOAN, "the loan is not on the books after it opened");
      // An earlier run leaves its closer a claim on shares that no longer exist.
      const missing = (reading: Reading): bigint => n(reading.poolSharesOnBooks) - n(reading.poolSharesHeld);
      want(missing(r.opened) >= 0n && missing(r.opened) % SHARES === 0n, "the pool was short of shares before the take-back");
      want(missing(r.taken_back) - missing(r.opened) === SHARES, "the take-back did not leave the books 20 shares short");
      want(n(r.taken_back.borrower.shares) === SHARES, "Blend's books changed with the take-back");
      want(n(r.refused.poolSharesHeld) === 0n && n(r.refused.borrower.shares) === SHARES, "the pool still held shares at the closing call");
      want(n(r.refused.borrower.debt) >= n(r.taken_back.borrower.debt) && n(r.refused.backstop.debt) === 0n, "the debt changed at the closing call");
      want(n(r.on_backstop.borrower.debt) === 0n && n(r.on_backstop.backstop.debt) >= LOAN, "the debt is not on the backstop");
      want(n(r.done.backstop.debt) === 0n && n(r.done.borrower.debt) === 0n, "a debt is left at the end");
      want(n(r.done.lender.lent) >= n(r.opened.lender.lent), "the lender's claim shrank");
      want(n(r.done.poolCash) >= n(r.done.lender.lent), "the pool cannot pay its lender in full");
      return problems;
    },
    () => `the lender's claim ends at ${usd(BigInt(r.done.lender.lent))} USDC, covered by the pool's cash`,
  );

  if (covered) {
    guard(
      "covered_half",
      () => {
        const d = covered.loanD;
        const problems: string[] = [];
        if (covered.kind !== "issuer-loans" || covered.status !== "completed") problems.push("not a finished issuer-loans record");
        if (covered.network !== record.network) problems.push("the two loans are on different networks");
        if (d?.collateral !== `${SHARES}` || d.borrow !== `${LOAN}` || d.clawedBackGated !== `${SHARES}`) problems.push("Loan D's terms differ");
        if (BigInt(d?.debtRepaidFromReceipt ?? 0) < LOAN) problems.push("Loan D was not repaid");
        return problems;
      },
      () => `Loan D of run ${covered.run}: same terms, same take-back, ${usd(BigInt(covered.loanD?.debtRepaidFromReceipt ?? 0))} USDC repaid. Check that record with verify-demo`,
    );
  } else {
    skip("covered_half", "no --covered record given");
  }

  if (!chain) {
    skip("chain", "receipts not compared with the network; run without --offline");
    return checks;
  }
  const problems: string[] = [];
  let expired = 0;
  for (const tx of txs) {
    const receipt = receipts.get(tx.hash);
    try {
      const found = await chain.transaction(tx.hash);
      if (found.successful !== (tx.label !== "close") || found.ledger !== tx.ledger) problems.push(`${tx.label}: outcome or ledger differs from Horizon`);
      if (found.envelopeXdr !== receipt?.envelopeXdr || found.resultXdr !== receipt.resultXdr) problems.push(`${tx.label}: envelope or result differs from Horizon`);
      if (tx.label === "close") continue;
      const saved = await chain.meta(tx.hash);
      if (saved.status === "found") {
        if (comparableMeta(saved.resultMetaXdr) !== comparableMeta(receipt?.resultMetaXdr ?? "")) problems.push(`${tx.label}: changes differ from the RPC`);
      } else if (saved.status === "not_found" && tx.ledger < saved.oldestLedger) expired += 1;
      else problems.push(`${tx.label}: RPC lookup ${saved.status}`);
    } catch (error) {
      problems.push(`${tx.label}: ${errorMessage(error)}`);
    }
  }
  const listed = new Set(txs.map((tx) => tx.hash));
  for (const who of ["borrower", "closer"] as const) {
    try {
      const other = (await chain.sentBy(a[who])).filter((hash) => !listed.has(hash));
      if (other.length) problems.push(`the ${who}'s account has ${other.length} transactions outside the record`);
    } catch (error) {
      problems.push(`history of the ${who}: ${errorMessage(error)}`);
    }
  }
  add(
    "chain",
    problems.length === 0,
    problems.length
      ? problems.join("; ")
      : `all ${txs.length} transactions match the network${expired ? ` (${expired} too old for the RPC's own copy of the changes)` : ""}`,
  );
  return checks;
}

export function chainReader(rpcUrl: string, horizonUrl: string, fetchImpl: typeof fetch = fetch): ChainReader {
  const base = horizonUrl.replace(/\/+$/, "");
  return {
    async transaction(hash) {
      const body = await readJson(fetchImpl, `${base}/transactions/${hash}`, { headers: { Accept: "application/json" } }, 500);
      const { successful, envelope_xdr: envelopeXdr, result_xdr: resultXdr, ledger } = body;
      if (typeof successful !== "boolean" || typeof envelopeXdr !== "string" || typeof resultXdr !== "string" || typeof ledger !== "number") {
        throw new Error("invalid Horizon transaction");
      }
      return { successful, envelopeXdr, resultXdr, ledger };
    },
    meta: (hash) => fetchChainMeta(rpcUrl, hash, fetchImpl),
    sentBy: async (account) => (await fetchAccountTransactions(horizonUrl, account, fetchImpl)).map((tx) => tx.hash),
  };
}

export function loadPlainRun(folder: string): Pick<PlainTakeBackInput, "record" | "receipts"> {
  const record = JSON.parse(readFileSync(path.join(folder, "run.json"), "utf8")) as PlainTakeBackRecord;
  const receipts = new Map<string, ArchivedReceipt>();
  for (const file of readdirSync(path.join(folder, "receipts"))) {
    receipts.set(path.basename(file, ".json"), JSON.parse(readFileSync(path.join(folder, "receipts", file), "utf8")) as ArchivedReceipt);
  }
  return { record, receipts };
}

async function main(repoRoot: string): Promise<number> {
  const { values } = parseArgs({
    options: {
      "runs-dir": { type: "string", default: path.join(repoRoot, "deployments", "runs-plain") },
      run: { type: "string" },
      covered: { type: "string" },
      "rpc-url": { type: "string" },
      "horizon-url": { type: "string" },
      offline: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  const runsDir = values["runs-dir"];
  const folder = existsSync(runsDir)
    ? readdirSync(runsDir)
        .filter((name) => existsSync(path.join(runsDir, name, "run.json")) && (!values.run || name === values.run || name.endsWith(`-${values.run}`)))
        .sort()
        .at(-1)
    : undefined;
  if (!folder) {
    console.error(`no finished run${values.run ? ` ${values.run}` : ""} in ${runsDir}`);
    return 1;
  }
  const loaded = loadPlainRun(path.join(runsDir, folder));
  const isTestnet = loaded.record.network === "testnet";
  const rpcUrl = values["rpc-url"] ?? (isTestnet ? ENDPOINTS.rpcUrl : undefined);
  const horizonUrl = values["horizon-url"] ?? (isTestnet ? ENDPOINTS.horizonUrl : undefined);
  if (!values.offline && (!rpcUrl || !horizonUrl)) {
    console.error("a local run needs --rpc-url and --horizon-url, or --offline");
    return 1;
  }
  const checks = await verifyPlainTakeBack({
    ...loaded,
    published: JSON.parse(readFileSync(path.join(repoRoot, "deployments", "testnet.json"), "utf8")) as PlainTakeBackInput["published"],
    covered: values.covered ? (JSON.parse(readFileSync(values.covered, "utf8")) as CoveredRecord) : undefined,
    chain: !values.offline && rpcUrl && horizonUrl ? chainReader(rpcUrl, horizonUrl) : undefined,
  });
  const ok = checks.every((check) => check.ok);
  const result = `${values.offline ? "OFFLINE " : ""}${ok ? "PASS" : "FAIL"}`;
  if (values.json) {
    console.log(JSON.stringify({ run: loaded.record.run, network: loaded.record.network, result, checks }, null, 2));
  } else {
    console.log(`run ${loaded.record.run} network=${loaded.record.network} ${result}`);
    for (const check of checks) console.log(`  ${check.skipped ? "NOT CHECKED" : check.ok ? "PASS" : "FAIL"} ${check.id}: ${check.detail}`);
  }
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  prepareNetwork();
  void main(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")).then((code) => {
    process.exitCode = code;
  });
}
