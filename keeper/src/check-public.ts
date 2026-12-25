import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Contract, StrKey, scValToNative } from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";
import { readCoverRedeemRequest, readLoanSettlementState, type LoanSettlementState } from "./chain.js";
import { Client as PoolClient } from "./contracts/pool.js";
import { buildLoanEvidence, type LoanEvidenceFile } from "./loan-evidence.js";
import { errorMessage } from "./logger.js";
import { limitRequestTime, prepareNetwork } from "./network.js";
import {
  evidenceProblems,
  marketFileProblems,
  olderPoolProblems,
  titleContractProblems,
  titleHistoryProblems,
  type ContractInstance,
  type MarketFile,
  type OlderPoolFile,
  type TitleHistory,
} from "./published-files.js";
import { readClientOptions } from "./reads.js";
import { MissingReceipt, ReceiptBook } from "./receipt-book.js";
import {
  backstopRepayFields,
  demoFields,
  isolationRepayFields,
  issuerFields,
  keeperFields,
  type BackstopRepayRecord,
  type FieldProblems,
  type IsolationRepayRecord,
} from "./recorded-fields.js";
import {
  PASS_PHRASES,
  VERIFY_NETWORK_ENDPOINTS,
  createVerifyDeps,
  decodeContractInvocations,
  decodeEnvelopeSource,
  decodeTransactionMeta,
  fetchHorizonTransaction,
  readArchivedReceipt,
  readReleaseWasmHashes,
  resolveExpectedRevision,
  validateReceiptEnvelope,
  verifyRunRecord,
  type ArchivedReceipt,
  type HorizonLookup,
  type RunRecord,
  type VerificationReport,
} from "./verify-demo.js";
import type { IssuerLoansRecord } from "./verify-issuer-loans.js";
import {
  comparableMeta,
  fetchAccountTransactions,
  fetchChainMeta,
  operationResults,
  receiptContentsProblem,
  type ChainMetaLookup,
  type KeeperLoansRecord,
} from "./verify-keeper-loan.js";
import {
  chainReader,
  loadPlainRun,
  verifyPlainTakeBack,
  type ChainReader,
  type CoveredRecord,
  type PlainTakeBackInput,
  type PlainTakeBackRecord,
} from "./verify-plain-take-back.js";
import {
  PAID_LOAN_NAMES,
  PaidRun,
  decimalAmount,
  firstDifference,
  quotePageParts,
  takeoverPrice,
  type PaidLoanFigures,
  type PaidLoanName,
  type QuoteLoansRecord,
} from "./verify-quote-loans.js";

const USAGE = `Usage: check-public [--root <repository>] [--rpc-url <url>] [--horizon-url <url>]

Checks the public testnet claims in this repository's records against Stellar.
Read-only: it needs no wallet, no key and no other tool than Node.
One line per claim: PASS, FAIL, OPEN (not finished yet) or COULD NOT CHECK (no
answer from the network). Exit code 0 when nothing failed, 1 when a claim
failed, 75 when nothing failed but something could not be checked.`;

const EXPLORER = "https://stellar.expert/explorer/testnet";
const LOOKUPS_AT_ONCE = 8;
const LEDGER_SECONDS = 5;
/** Horizon starts a new testnet well below this ledger. A later start means that it removed old ledgers. */
const WHOLE_HISTORY = 1_000;
const NOT_FINISHED = "not finished in this copy of the records";

export type ClaimStatus = "PASS" | "FAIL" | "OPEN" | "COULD NOT CHECK";

export interface ClaimLine {
  status: ClaimStatus;
  text: string;
  link: string;
  reason?: string;
}

type Contracts = Record<string, string>;
type PendingRedeem = NonNullable<Awaited<ReturnType<typeof readCoverRedeemRequest>>>;

export interface LiveReads {
  poolCodeHash(contracts: Contracts): Promise<string>;
  reserveList(contracts: Contracts): Promise<string[]>;
  settlement(contracts: Contracts, escrow: string): Promise<LoanSettlementState>;
  pendingRedeem(contracts: Contracts, holder: string): Promise<PendingRedeem | null>;
  instances(contracts: string[]): Promise<Map<string, ContractInstance>>;
  /** The pool's own factors for the shares behind a loan and for its debt. */
  riskFactors(contracts: Contracts): Promise<{ collateral: number; liability: number }>;
}

export interface PublicCheckOptions {
  root: string;
  rpcUrl?: string;
  horizonUrl?: string;
  fetchImpl?: typeof fetch;
  live?: LiveReads;
  verify?: typeof verifyRunRecord;
  retryDelayMs?: number;
  progress?: (message: string) => void;
}

interface SavedRecord {
  folder: string;
  runsDir: string;
  record: RunRecord | IsolationRepayRecord | BackstopRepayRecord | PlainTakeBackRecord;
}

/** The lines of one record: what it shows, then what holds for the run as a whole. */
interface RecordLines {
  shown: ClaimLine[];
  run: ClaimLine[];
}

type Trouble = Pick<Claim, "failures" | "unanswered">;

/** What the network says against a transaction, or why it says nothing. */
interface Judgement {
  problem?: string;
  silence?: string;
  /** The RPC no longer keeps the balances, so only the saved receipt has them. */
  forgotten?: boolean;
}

interface Claim {
  text: string;
  link: string;
  hashes: readonly string[];
  failures?: readonly string[];
  unanswered?: readonly string[];
  open?: string | null;
  /** What a reader should know about a claim that holds. */
  note?: string;
}

/** One loan or step of a run, with the verifier's checks that speak about it. */
interface Story {
  /** The loan's name in the record. */
  name: string;
  text: string;
  part(record: RunRecord): unknown;
  /** The transaction that finished it; without one the story is still open. */
  last(record: RunRecord): string | undefined;
  checks: RegExp;
}

function field(value: unknown, name: string): string | undefined {
  const found = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;
  return typeof found === "string" ? found : undefined;
}

const DEMO_STORIES: readonly Story[] = [
  {
    name: "loanA",
    text: "Repaid loan: the borrower repaid, the buyer got its cash back and the borrower its shares",
    part: (record) => record.loanA,
    last: (record) => record.loanA?.repayTx,
    checks: /^loan_(a_.*|steps)$/,
  },
  {
    name: "loanB",
    text: "Liquidated loan: after a late auction, a separate test account closed the rest from the buyer's cash",
    part: (record) => record.loanB,
    last: (record) => record.loanB?.settleTx,
    checks: /^loan_(b_.*|steps)$/,
  },
];

const ISSUER_SHARED = "roles_distinct|issuer_identity|escrow_authorization|open_terms|covered_open|order|recorded_results";
const ISSUER_STORIES: readonly Story[] = [
  {
    name: "loanC",
    text: "Frozen loan: closed from the buyer's cash while the issuer had its shares frozen",
    part: (record) => record.loanC,
    last: (record) => field(record.loanC, "settleTx"),
    checks: new RegExp(
      `^(${ISSUER_SHARED}|freeze|freeze_kept|frozen_at_settlement|stranger_settle|debt_cleared|pool_effect|backstop_effect|note_burned|stranger_cost|claim_cash|buyer_authorized|claim_shares)$`,
    ),
  },
  {
    name: "loanD",
    text: "Taken-back loan: closed when due, after the issuer took its shares back",
    part: (record) => record.loanD,
    last: (record) => field(record.loanD, "settleTx"),
    checks: new RegExp(
      `^(${ISSUER_SHARED}|clawback|reserve_equals_borrow|loan_d_settlement|stranger_exact_cost|stranger_funding_disclosed|buyer_loss)$`,
    ),
  },
  {
    name: "isolation",
    text: "Third loan: open while those two closed, and changed by neither",
    part: (record) => record.isolation,
    last: (record) => field(record.isolation, "openBorrowTx"),
    checks: /^(escrow_authorization|open_terms|covered_open|isolation_receipts|isolation_live)$/,
  },
];

/** Checks about the run as a whole. Any check no story names is counted here too. */
const RUN_CHECKS =
  /^(kind|source_revision|network|contract_identities|contract_wasm_live|transaction_receipts|status)$/;

const KEEPER_STORIES: readonly Story[] = [
  {
    name: "loanK",
    text: "Keeper loan: our keeper's own account closed it within two minutes after it was due",
    part: (record) => record.loanK,
    last: (record) => field(record.loanK, "settleTx"),
    checks: new RegExp(`^(?!${RUN_CHECKS.source.slice(1)}).+$`),
  },
];

/** The order of the printed claims: the frozen loan first. */
const KIND_ORDER: ReadonlyArray<string | undefined> = [
  "issuer-loans", "isolation-repay", "plain-take-back", undefined, "demo", "backstop-repay", "keeper-loan", "quote-loans",
];

const PAID_LOANS: Readonly<Record<PaidLoanName, string>> = {
  q1: "repaid loan",
  q2: "loan closed during an auction",
  q3: "frozen loan",
  q4: "taken-back loan",
};

const TRANSACTION_LISTS: Readonly<Record<string, string>> = {
  "fresh.txs": "Live market setup",
  "demo.fresh.txs": "List of the demo loans",
  "gate_a.txs": "Older pool",
  "gate_ctl.txs": "Issuer controller trial",
  "gate_f.txs": "Title mode trial",
};

const isHash = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const txLink = (hash: string): string => `${EXPLORER}/tx/${hash}`;
const contractLink = (contract: string): string => `${EXPLORER}/contract/${contract}`;
const signedAmount = (units: string): string => (units.startsWith("-") ? "" : "+") + decimalAmount(units);
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const millis = (time: string): number => (/^\d+$/.test(time) ? Number(time) * 1000 : Date.parse(time));

/** Every transaction hash named in a part of a record. */
function hashesIn(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    isHash(item) ? (/(^tx|Tx|^hash|^txHash)$/.test(key) ? [item] : []) : hashesIn(item),
  );
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8"));
}

function readRecords(root: string): { records: SavedRecord[]; broken: ClaimLine[] } {
  const records: SavedRecord[] = [];
  const broken: ClaimLine[] = [];
  for (const runsDir of ["runs-fresh", "runs", "runs-plain"].map((name) => path.join(root, "deployments", name))) {
    if (!existsSync(runsDir)) continue;
    for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = ["run.json", "repay.json"]
        .map((name) => path.join(runsDir, entry.name, name))
        .find((candidate) => existsSync(candidate));
      if (!file) continue;
      try {
        const record = readJson(file) as SavedRecord["record"];
        if (record.network === "testnet") records.push({ folder: entry.name, runsDir, record });
        else if (record.network !== "local") throw new Error(`unknown network "${String(record.network)}"`);
      } catch (error) {
        broken.push(brokenRecord(entry.name, error));
      }
    }
  }
  return { records, broken };
}

function brokenRecord(folder: string, error: unknown): ClaimLine {
  return {
    status: "FAIL",
    text: `Record ${folder}: the saved record can be read`,
    link: EXPLORER,
    reason: errorMessage(error),
  };
}

function readLists(root: string): Array<{ title: string; hashes: string[] }> {
  const lists: Array<{ title: string; hashes: string[] }> = [];
  const folder = path.join(root, "scripts", "testnet");
  const files = existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".txs")) : [];
  for (const name of files) {
    const hashes = readFileSync(path.join(folder, name), "utf8").split(/\s+/).filter(isHash);
    lists.push({ title: TRANSACTION_LISTS[name] ?? `List ${name}`, hashes });
  }
  return lists
    .map(({ title, hashes }) => ({ title, hashes: [...new Set(hashes)] }))
    .filter(({ hashes }) => hashes.length > 0);
}

function readDeployment<T>(root: string, name: string): T | null {
  const file = path.join(root, "deployments", name);
  if (!existsSync(file)) return null;
  try {
    return readJson(file) as T;
  } catch (error) {
    throw new Error(`deployments/${name} cannot be read: ${errorMessage(error)}`);
  }
}

function createLiveReads(rpcUrl: string): LiveReads {
  const networkPassphrase = PASS_PHRASES.testnet;
  return {
    poolCodeHash: async ({ pool }) => {
      const server = new Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
      return createHash("sha256").update(await server.getContractWasmByContractId(pool)).digest("hex");
    },
    reserveList: async ({ pool }) =>
      (await new PoolClient(readClientOptions(rpcUrl, networkPassphrase, pool)).get_reserve_list()).result,
    settlement: ({ cover, pool }, escrow) =>
      readLoanSettlementState({ rpcUrl, networkPassphrase, cover, pool }, escrow),
    pendingRedeem: ({ cover }, holder) => readCoverRedeemRequest(rpcUrl, cover, holder),
    instances: async (contracts) => {
      const server = new Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
      const { entries } = await server.getLedgerEntries(...contracts.map((contract) => new Contract(contract).getFootprint()));
      return new Map(entries.map(({ val }) => {
        const data = val.contractData();
        const instance = data.val().instance();
        const executable = instance.executable();
        return [
          StrKey.encodeContract(Buffer.from(data.contract().contractId() as unknown as Uint8Array)),
          {
            code: executable.switch().name === "contractExecutableWasm" ? Buffer.from(executable.wasmHash()).toString("hex") : null,
            storage: (instance.storage() ?? []).map((entry): [unknown, unknown] => [scValToNative(entry.key()), scValToNative(entry.val())]),
          },
        ];
      }));
    },
    riskFactors: async ({ pool, note, usdc }) => {
      const client = new PoolClient(readClientOptions(rpcUrl, networkPassphrase, pool));
      const [shares, debt] = await Promise.all([note, usdc].map((asset) => client.get_reserve({ asset })));
      return { collateral: shares.result.config.c_factor, liability: debt.result.config.l_factor };
    },
  };
}

/** What a saved receipt says that its own transaction does not. */
function receiptProblem(receipt: ArchivedReceipt): string | null {
  const envelope = validateReceiptEnvelope(receipt, PASS_PHRASES.testnet, receipt.hash);
  if (envelope) return envelope;
  return operationResults(receipt.resultXdr)[0]?.tr().switch().name === "invokeHostFunction" ? receiptContentsProblem(receipt) : null;
}

export async function checkPublicRecords(options: PublicCheckOptions): Promise<ClaimLine[]> {
  const { root } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const rpcUrl = options.rpcUrl ?? VERIFY_NETWORK_ENDPOINTS.testnet.rpcUrl;
  const horizonUrl = options.horizonUrl ?? VERIFY_NETWORK_ENDPOINTS.testnet.horizonUrl;
  const live = options.live ?? createLiveReads(rpcUrl);
  const verify = options.verify ?? verifyRunRecord;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const progress = options.progress ?? (() => undefined);

  const { records: readable, broken } = readRecords(root);
  const lists = readLists(root);
  const market = readDeployment<MarketFile>(root, "fresh.json");
  const evidence = readDeployment<LoanEvidenceFile>(root, "loan-evidence.json");
  const title = readDeployment<TitleHistory>(root, "title-history.json");
  const olderPool = readDeployment<OlderPoolFile>(root, "testnet.json");
  const release = readDeployment<{
    templates: Record<string, { sha256: string }>;
    instances?: Array<{ network: string; instance: string; address: string; deployedWasmHash: string | null }>;
  }>(root, "release.json");

  const receipts = new Map<string, ArchivedReceipt>();
  const wanted = new Set([
    ...lists.flatMap((list) => list.hashes),
    ...[evidence, title, olderPool].flatMap(hashesIn),
  ]);
  const records = readable.filter(({ folder, runsDir, record }) => {
    for (const hash of hashesIn(record)) {
      wanted.add(hash);
      try {
        const receipt = readArchivedReceipt(runsDir, folder, hash);
        if (receipt) receipts.set(hash, receipt);
      } catch (error) {
        broken.push(brokenRecord(folder, new Error(`saved receipt of ${hash}: ${errorMessage(error)}`)));
        return false;
      }
    }
    return true;
  });

  /** Why a server that did not answer the first question is not asked again. */
  const silentServers: { horizon?: string; rpc?: string } = {};
  // A network that answered with an error has spoken; anything else is no answer.
  async function ask<T>(
    read: () => Promise<T>,
    server: "horizon" | "rpc" = "rpc",
  ): Promise<{ value: T } | { error: string; answered: boolean }> {
    let error = silentServers[server] ?? "";
    if (error) return { error, answered: false };
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (attempt > 1) await wait(retryDelayMs);
      try {
        return { value: await read() };
      } catch (caught) {
        error = errorMessage(caught);
        if (/HostError|Error\(|returned invalid|belongs to cover|uses pool/.test(error)) {
          return { error, answered: !reset };
        }
      }
    }
    return { error, answered: false };
  }

  let reset = false;
  const askHistory = ask(async () => {
    const response = await fetchImpl(`${horizonUrl.replace(/\/+$/, "")}/`, { headers: { Accept: "application/json" } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { history_elder_ledger: elder, history_latest_ledger: latest } = (await response.json()) as Record<string, unknown>;
    if (typeof elder !== "number" || typeof latest !== "number") throw new Error("no ledger range in the answer");
    return { elder, latest };
  }, "horizon");
  const askHealth = ask(async () => {
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  });
  const [historyAnswer, healthAnswer] = await Promise.all([askHistory, askHealth]);
  if ("error" in historyAnswer) silentServers.horizon = `Horizon did not answer: ${historyAnswer.error}`;
  if ("error" in healthAnswer) silentServers.rpc = `Stellar's RPC did not answer: ${healthAnswer.error}`;
  const history = "value" in historyAnswer ? historyAnswer.value : null;
  const kept = (ledger: number): boolean =>
    history !== null && ledger >= history.elder && ledger <= history.latest;
  // Testnet is wiped now and then. Its ledger numbers then start again below ours.
  reset = history !== null && [...receipts.values()].some(({ ledger }) => ledger > history.latest);

  const lookups = new Map<string, HorizonLookup>();
  let silentInRow = 0;
  const lookUp = async (hash: string): Promise<void> => {
    if (silentServers.horizon || silentInRow >= LOOKUPS_AT_ONCE) {
      lookups.set(hash, { status: "unreachable", error: silentServers.horizon ?? "Horizon stopped answering" });
      return;
    }
    const lookup = await fetchHorizonTransaction(horizonUrl, hash, fetchImpl, undefined, retryDelayMs);
    silentInRow = lookup.status === "unreachable" ? silentInRow + 1 : 0;
    lookups.set(hash, lookup);
  };
  const forEachHash = async (hashes: Iterable<string>, look: (hash: string) => Promise<void>): Promise<void> => {
    const queue = [...hashes];
    await Promise.all(
      Array.from({ length: LOOKUPS_AT_ONCE }, async () => {
        for (let hash = queue.pop(); hash !== undefined; hash = queue.pop()) await look(hash);
      }),
    );
  };

  /** What the RPC keeps of a transaction for about a week: every balance and entry that it changed. */
  const metas = new Map<string, ChainMetaLookup>();
  let silentMetasInRow = 0;
  const lookUpMeta = async (hash: string): Promise<void> => {
    if (silentServers.rpc || silentMetasInRow >= LOOKUPS_AT_ONCE) {
      metas.set(hash, { status: "unreachable", error: silentServers.rpc ?? "Stellar's RPC stopped answering" });
      return;
    }
    const meta = await fetchChainMeta(rpcUrl, hash, fetchImpl, retryDelayMs);
    silentMetasInRow = meta.status === "unreachable" ? silentMetasInRow + 1 : 0;
    metas.set(hash, meta);
  };
  progress(`Looking up ${wanted.size} transactions on Stellar testnet. This takes a minute or two.`);
  await Promise.all([forEachHash(wanted, lookUp), forEachHash(receipts.keys(), lookUpMeta)]);
  if (!silentServers.horizon && silentInRow < LOOKUPS_AT_ONCE) {
    await forEachHash([...wanted].filter((hash) => lookups.get(hash)?.status === "unreachable"), lookUp);
  }

  /** The balances in a receipt are not part of its hash, so they are compared while the RPC keeps them. */
  const judgeChanges = (hash: string, receipt: ArchivedReceipt): Judgement => {
    const meta = metas.get(hash);
    if (meta?.status === "found") {
      const saved = receipt.resultMetaXdr ?? "";
      return meta.resultMetaXdr === saved || comparableMeta(meta.resultMetaXdr) === comparableMeta(saved)
        ? {}
        : { problem: `saved receipt of ${hash}: its changes differ from Stellar's` };
    }
    if (meta?.status === "not_found" && receipt.ledger < meta.oldestLedger) return { forgotten: true };
    return { silence: meta?.status === "unreachable" ? meta.error : `Stellar's RPC does not know transaction ${hash}` };
  };

  /** Whether Stellar agrees with a transaction, and what it said if not. */
  const judged = new Map<string, Judgement>();
  const judge = (hash: string, failedOnPurpose = false): Judgement => {
    const lookup = lookups.get(hash);
    const receipt = receipts.get(hash);
    if (lookup?.status === "failed") return { problem: `transaction ${hash} failed on Stellar` };
    const saved = receipt && !failedOnPurpose ? receiptProblem(receipt) : null;
    if (saved) return { problem: `saved receipt of ${hash}: ${saved}` };
    if (lookup?.status === "found") {
      const same =
        !receipt ||
        (lookup.ledger === receipt.ledger &&
          millis(lookup.createdAt) === millis(receipt.createdAt) &&
          lookup.envelopeXdr === receipt.envelopeXdr &&
          lookup.resultXdr === receipt.resultXdr);
      if (!same) return { problem: `Stellar's transaction ${hash} differs from the saved receipt` };
      return receipt && !failedOnPurpose ? judgeChanges(hash, receipt) : {};
    }
    if (lookup?.status === "not_found") {
      if (!history) return { silence: "Stellar did not say which ledgers it still keeps" };
      if (receipt && !kept(receipt.ledger)) {
        return { silence: `the test network no longer keeps ledger ${receipt.ledger}` };
      }
      if (reset) return { silence: "the test network was reset" };
      if (metas.get(hash)?.status === "found") return { silence: `Horizon does not know transaction ${hash}, Stellar's RPC does` };
      if (!receipt && history.elder > WHOLE_HISTORY) {
        return { silence: `the test network no longer keeps ledgers before ${history.elder}` };
      }
      return { problem: `Stellar has no transaction ${hash}` };
    }
    return { silence: silentServers.horizon ?? `no answer about transaction ${hash}: ${lookup?.error ?? "not asked"}` };
  };
  for (const hash of wanted) judged.set(hash, judge(hash));

  const line = (claim: Claim): ClaimLine => {
    const { text } = claim;
    const verdicts = claim.hashes.map((hash) => ({ hash, ...judged.get(hash) }));
    const bad = verdicts.find(({ problem }) => problem);
    if (bad) return { status: "FAIL", text, link: txLink(bad.hash), reason: bad.problem };
    const settled: Array<[ClaimStatus, string | null | undefined]> = [
      ["FAIL", claim.failures?.[0]],
      ["COULD NOT CHECK", claim.unanswered?.[0] ?? verdicts.find(({ silence }) => silence)?.silence],
      ["OPEN", claim.open],
      ["PASS", claim.note],
    ];
    const [status, reason] = settled.find(([, found]) => found) ?? ["PASS" as const, null];
    return { status, text, link: claim.link, ...(reason ? { reason } : {}) };
  };

  /** Says so when the balances of a record's transactions could not be compared any more. */
  const balancesNote = (hashes: readonly string[]): Pick<Claim, "note"> => {
    const forgotten = hashes.filter((hash) => judged.get(hash)?.forgotten).length;
    return forgotten === 0 ? {} : {
      note: `the balances of ${forgotten} of ${hashes.length} transactions come from the saved receipts, which the RPC no longer keeps`,
    };
  };

  const both = (...troubles: Trouble[]): Trouble => ({
    failures: troubles.flatMap(({ failures = [] }) => failures),
    unanswered: troubles.flatMap(({ unanswered = [] }) => unanswered),
  });

  const bookOf = (hashes: readonly string[], { usdc, gated, note }: Contracts): ReceiptBook =>
    new ReceiptBook(hashes, receipts, { usdc, gated, note }, PASS_PHRASES.testnet);

  /** What a part of a record says differently from its own transactions. */
  const recorded = (fields: FieldProblems, ...parts: string[]): Trouble => ({
    failures: parts.flatMap((part) => fields.wrong.get(part) ?? []),
    unanswered: parts.flatMap((part) => fields.missing.get(part) ?? []),
  });

  /** The verified runs, for the site's evidence that was built from them. */
  const reports = new Map<string, { record: RunRecord; report: VerificationReport; unanswered: string[] }>();

  const checkRedemption = async (record: RunRecord): Promise<Pick<Claim, "failures" | "unanswered" | "open">> => {
    const request = record.redeemRequest;
    if (!request) return { open: NOT_FINISHED };
    if (record.redeemCompletion) return {};
    const answer = await ask(() => live.pendingRedeem(record.contracts, request.holder));
    if ("error" in answer) {
      return answer.answered ? { failures: [answer.error] } : { unanswered: [answer.error] };
    }
    const pending = answer.value;
    if (!pending) {
      return reset
        ? { unanswered: ["the test network was reset"] }
        : { open: "the request has left the contract, and this copy has no record of the payout yet" };
    }
    if (
      String(pending.amount) !== request.amount ||
      String(pending.minPayout) !== request.minPayout ||
      pending.readyLedger !== request.readyLedger
    ) {
      return { failures: ["the request waiting in the contract differs from the record"] };
    }
    if (!history) return { open: `the wait ends at ledger ${request.readyLedger}` };
    const left = request.readyLedger - history.latest;
    if (left <= 0) return { open: "the wait is over, and this copy has no record of the payout yet" };
    const minutes = Math.ceil((left * LEDGER_SECONDS) / 60);
    const hours = Math.round(minutes / 60);
    const time = minutes < 60 ? `${minutes} minutes` : hours === 1 ? "1 hour" : `${hours} hours`;
    return { open: `the wait ends at ledger ${request.readyLedger}, in about ${time}` };
  };

  /** A run's folder carries its name. */
  const misnamed = (folder: string, { run }: { run: string }): string[] =>
    folder === `testnet-${run}` ? [] : [`run is recorded as ${run}, its folder is ${folder}`];

  const checkRun = async (saved: SavedRecord, record: RunRecord, stories: readonly Story[]): Promise<RecordLines> => {
    const { folder, runsDir } = saved;
    const deps = createVerifyDeps({ run: folder, runsDir, record, offline: false, fetchImpl, rpcUrl, horizonUrl });
    const silent = new Map<string, string>();
    const missing: string[] = [];
    const orSilent = async <T>(check: string, read: () => Promise<T>, server?: "horizon"): Promise<T> => {
      const answer = await ask(read, server);
      if ("value" in answer) return answer.value;
      if (!answer.answered) silent.set(check, answer.error);
      throw new Error(answer.error);
    };
    const { loadReceipt, readLiveWasmHashes } = deps;
    deps.loadReceipt = async (hash) => {
      const receipt = (await loadReceipt?.(hash)) ?? null;
      if (!receipt) missing.push(hash);
      return receipt;
    };
    // Without an answer the verifier goes on with the saved receipt, so that a
    // real mismatch still shows. The claim itself is marked by `judged`.
    deps.readHorizonTransaction = async (hash) => {
      if (!lookups.has(hash)) await lookUp(hash);
      const receipt = receipts.get(hash);
      const lookup = lookups.get(hash) as HorizonLookup;
      return receipt && judge(hash).silence ? { ...receipt, status: "found" } : lookup;
    };
    deps.readLiveWasmHashes = (run) =>
      orSilent("contract_wasm_live", async () => {
        const hashes = await readLiveWasmHashes?.(run);
        if (!hashes) throw new Error("no answer about the contracts' code");
        return hashes;
      });
    const settlementCheck = record.kind === "issuer-loans" ? "isolation_live" : "loan_b_stranger_settlement";
    deps.readLiveSettlementState = (run, escrow) =>
      orSilent(settlementCheck, () => live.settlement(run.contracts, escrow));
    deps.readPendingRedeemRequest = (run, holder) =>
      orSilent("redemption_pending_entry_removed", () => live.pendingRedeem(run.contracts, holder));
    const log = path.join(runsDir, folder, "keeper", "keeper.log");
    deps.readKeeperLog = () => (existsSync(log) ? readFileSync(log, "utf8") : null);
    deps.publishedMarket = market;
    deps.readChainMeta = async (hash) => {
      const meta = metas.get(hash) ?? { status: "unreachable" as const, error: `no saved receipt of ${hash} in this copy` };
      const receipt = receipts.get(hash);
      const silence = receipt?.resultMetaXdr && meta.status !== "found" ? judgeChanges(hash, receipt).silence : undefined;
      if (!receipt?.resultMetaXdr || !silence) return meta;
      silent.set("receipts_match_chain", silence);
      return { status: "found", resultMetaXdr: receipt.resultMetaXdr };
    };
    deps.readAccountTransactions = (account) =>
      orSilent(
        "keeper_history",
        () => {
          const lost = hashesIn(record).map((hash) => receipts.get(hash)).find((receipt) => receipt && !kept(receipt.ledger));
          if (lost) throw new Error(`the test network no longer keeps ledger ${lost.ledger}`);
          return fetchAccountTransactions(horizonUrl, account, fetchImpl, retryDelayMs);
        },
        "horizon",
      );

    const manifest = path.join(root, "deployments", "release.json");
    deps.releaseWasmHashes = readReleaseWasmHashes(manifest);
    const { workspace, expected } = resolveExpectedRevision(root, manifest, "testnet");
    const report = await verify(record, deps, {
      network: "testnet",
      workspaceRevision: workspace?.revision ?? null,
      expectedRevision: expected?.revision ?? null,
      expectedRevisionSource: expected?.source ?? null,
      offline: false,
    });
    const { checks } = report;
    reports.set(record.run, {
      record,
      report,
      unanswered: [...silent.values(), ...missing.map((hash) => `no saved receipt of ${hash} in this copy`)],
    });
    const book = bookOf(hashesIn(record), record.contracts);
    const fields =
      stories === ISSUER_STORIES ? issuerFields(record as IssuerLoansRecord, book)
      : stories === KEEPER_STORIES ? keeperFields(record as KeeperLoansRecord, book)
      : demoFields(record, book, market?.contracts.backstop);
    const outcome = (belongs: (id: string) => boolean): Trouble => {
      const failures: string[] = [];
      const unanswered: string[] = [];
      for (const { id, ok, detail } of checks.filter((check) => belongs(check.id))) {
        const silence = silent.get(id);
        if (silence && (ok || id !== "receipts_match_chain")) unanswered.push(silence);
        else if (!ok && missing.length > 0) unanswered.push(`no saved receipt of ${missing[0]} in this copy`);
        else if (!ok) failures.push(`${id}: ${detail}`);
      }
      return { failures, unanswered };
    };

    const claims: Claim[] = stories.map((story) => {
      const last = story.last(record);
      const hashes = hashesIn(story.part(record));
      return last
        ? { text: story.text, link: txLink(last), hashes, ...both(outcome((id) => story.checks.test(id)), recorded(fields, story.name)) }
        : { text: story.text, link: contractLink(record.contracts.cover), hashes, open: NOT_FINISHED };
    });
    const unfinished = claims.some((claim) => claim.open);
    if (stories === DEMO_STORIES) {
      const { redeemRequest: request, redeemCompletion: completion } = record;
      const now = await checkRedemption(record);
      const verified = outcome(
        (id) => id.startsWith("redemption_") && (completion ? true : id === "redemption_request" && Boolean(request)),
      );
      const last = completion?.tx ?? request?.requestTx;
      claims.push({
        text: "Redemption: the bidder's NOTE exchanged for shares after the wait of about a day",
        link: last ? txLink(last) : contractLink(record.contracts.cover),
        hashes: [...hashesIn(request), ...hashesIn(completion)],
        ...both(verified, now, recorded(fields, "redeemRequest", "redeemCompletion")),
        open: now.open,
      });
    }
    const told = (id: string): boolean =>
      stories.some((story) => story.checks.test(id)) ||
      id === "transaction_receipts" ||
      (stories === DEMO_STORIES && id.startsWith("redemption_")) ||
      (unfinished && id === "status");
    const released: Claim = {
      text: `Run ${record.run}: its contracts run the released code`,
      link: contractLink(record.contracts.cover),
      hashes: [],
      ...both({ failures: misnamed(folder, record) }, outcome((id) => !told(id)), recorded(fields, "run")),
    };
    return {
      shown: claims.map(line),
      run: [line(released), line(allTransactions(record, outcome((id) => id === "transaction_receipts")))],
    };
  };

  const allTransactions = (record: RunRecord, checked: Trouble): Claim => {
    const hashes = [...new Set(hashesIn(record.txs))];
    return {
      text: `Run ${record.run}: all ${hashes.length} recorded transactions succeeded, with the saved contents`,
      link: hashes.length > 0 ? txLink(hashes[hashes.length - 1]) : contractLink(record.contracts.cover),
      hashes,
      ...balancesNote(hashes),
      ...checked,
    };
  };

  const withoutReceipt = (record: Pick<RunRecord, "txs"> | PlainTakeBackRecord): string[] =>
    hashesIn(record.txs)
      .filter((hash) => !receipts.has(hash))
      .map((hash) => `no saved receipt of ${hash} in this copy`);

  /** The paid run whose four loans were all read, for the page that shows it. */
  let paidRun: { record: QuoteLoansRecord; figures: Record<PaidLoanName, PaidLoanFigures> } | null = null;

  const checkPaidLoans = async (folder: string, record: QuoteLoansRecord): Promise<RecordLines> => {
    const { contracts } = record;
    const templates = release?.templates ?? {};
    const released = Object.fromEntries(
      ["issuerController", "cover", "coveredEscrow", "note", "governor", "reserveQuote"].map((name) =>
        [name, templates[name === "governor" ? "poolGovernor" : name]?.sha256]),
    );
    const listed = hashesIn(record.txs);
    const run = new PaidRun(record, bookOf(listed, contracts), released.reserveQuote ?? "");
    /** What a read of the receipts says, or why it cannot be said. */
    const read = <T>(measure: () => T): Trouble & { value?: T } => {
      try {
        return { value: measure() };
      } catch (error) {
        return error instanceof MissingReceipt ? { unanswered: [error.message] } : { failures: [errorMessage(error)] };
      }
    };
    const completed = record.status === "completed";
    const figures: Partial<Record<PaidLoanName, PaidLoanFigures>> = {};
    const shown = await Promise.all(
      PAID_LOAN_NAMES.map(async (name) => {
        const loan = record.loans[name];
        const steps = loan?.steps ?? {};
        const last = steps.close ?? Object.values(steps).pop();
        const hashes = loan ? run.attempts(name).flatMap((attempt) => Object.values(attempt.steps)) : [];
        if (name === "q2") hashes.push(...record.priceChanges);
        const claim: Claim = {
          text: `Paid buyer, ${PAID_LOANS[name]}`,
          link: last ? txLink(last) : contractLink(contracts.cover),
          hashes,
        };
        const stray = hashes.find((hash) => !listed.includes(hash));
        if (stray) return line({ ...claim, failures: [`the run's list leaves out transaction ${stray}`] });
        if (!loan || (!run.finished(name) && !completed)) {
          return line({ ...claim, ...(loan ? both(read(() => run.readOpenLoan(name))) : {}), open: NOT_FINISHED });
        }
        const { value: found, ...trouble } = read(() => run.readLoan(name));
        if (!found) return line({ ...claim, ...trouble });
        figures[name] = found;
        const kept = record.figures && firstDifference(record.figures[name], found, name);
        const answer = await ask(() => live.settlement(contracts, found.escrow));
        const now: Trouble =
          "error" in answer ? { [answer.answered ? "failures" : "unanswered"]: [answer.error] }
          : answer.value.status === "Settled" && answer.value.debt === 0n ? {}
          : { failures: [`the loan is ${answer.value.status} on Stellar and owes ${answer.value.debt}`] };
        const results = found.results.map(
          ({ buyer, sharePrice }) => `${signedAmount(buyer.value)} USDC with a share at ${(Number(sharePrice) / 1e14).toFixed(2)}`,
        );
        return line({
          ...claim,
          text:
            `${claim.text}: the buyer locked ${Number(decimalAmount(found.reserve))} USDC and was paid a fee of ${decimalAmount(found.fee)}, ` +
            `the lenders got ${decimalAmount(found.debtAtClose)} back, and the buyer's result is ${results.join(" or ")}`,
          ...both({ failures: kept ? [kept] : [] }, now),
        });
      }),
    );
    if (PAID_LOAN_NAMES.every((name) => figures[name])) {
      paidRun = { record, figures: figures as Record<PaidLoanName, PaidLoanFigures> };
    }
    const expectedCode = new Map([
      ...["issuerController", "cover", "note", "governor"].map((name) => [contracts[name], released[name]] as const),
      ...Object.values(figures).flatMap(({ quote, escrow }) => [[quote, released.reserveQuote] as const, [escrow, released.coveredEscrow] as const]),
    ]);
    const code = await ask(() => live.instances([...expectedCode.keys()]));
    const other = "value" in code && [...expectedCode].find(([contract, hash]) => code.value.get(contract)?.code !== hash);
    const codeNow: Trouble =
      "error" in code ? { [code.answered ? "failures" : "unanswered"]: [code.error] }
      : other ? { [reset ? "unanswered" : "failures"]: [`contract ${other[0]} does not run the released code on Stellar`] }
      : {};
    const terms: Claim = {
      text: `Run ${record.run}: the live market's contracts, the released code, the fixed time windows and separate accounts`,
      link: contractLink(contracts.cover),
      hashes: [],
      ...both(
        { failures: [...misnamed(folder, record), ...run.runProblems(market?.contracts ?? contracts, released)] },
        market ? {} : { unanswered: ["deployments/fresh.json is not in this copy"] },
        codeNow,
      ),
    };
    const inList = completed ? read(() => run.listProblems()) : {};
    const unlisted = completed
      ? await Promise.all(Object.values(record.accounts).map(async (account): Promise<Trouble> => {
          const answer = await ask(() => fetchAccountTransactions(horizonUrl, account, fetchImpl, retryDelayMs), "horizon");
          if ("error" in answer) return { unanswered: [answer.error] };
          const extra = answer.value.find(({ hash, source }) => source === account && !listed.includes(hash));
          return extra ? { failures: [`the record leaves out transaction ${extra.hash}`] } : {};
        }))
      : [];
    const checked = both({ failures: inList.value ?? inList.failures, unanswered: inList.unanswered }, { unanswered: withoutReceipt(record) }, ...unlisted);
    const sent = { ...allTransactions(record as unknown as RunRecord, checked), open: completed ? null : NOT_FINISHED };
    return { shown, run: [line(terms), line(sent)] };
  };

  /** The plain Blend half of the take-back pair. Its closing call failed on purpose. */
  const checkPlainTakeBack = async ({ folder, runsDir }: SavedRecord, record: PlainTakeBackRecord): Promise<ClaimLine> => {
    const refused = record.txs.find(({ label }) => label === "close")?.hash;
    const unanswered = withoutReceipt(record);
    const hashes = hashesIn(record.txs).filter((hash) => hash !== refused);
    const claim: Claim = {
      text: "Same take-back on plain Blend: the closing call failed, and the debt went to Blend's backstop",
      link: refused ? txLink(refused) : contractLink(record.contracts.pool),
      hashes,
      ...balancesNote(hashes),
      unanswered,
    };
    if (unanswered.length > 0) return line(claim);
    const run = loadPlainRun(path.join(runsDir, folder));
    const reader = chainReader(rpcUrl, horizonUrl, fetchImpl);
    // Without an answer the verifier goes on with the saved receipt, so that a
    // real mismatch still shows.
    const orSaved = async <T>(read: () => Promise<T>, saved: T): Promise<T> => {
      const answer = await ask(read, "horizon");
      if ("value" in answer) return answer.value;
      unanswered.push(answer.error);
      return saved;
    };
    const chain: ChainReader = {
      transaction: async (hash) => {
        const { status, ledger, envelopeXdr = "", resultXdr = "" } = receipts.get(hash) as ArchivedReceipt;
        const saved = { successful: status === "SUCCESS", ledger, envelopeXdr, resultXdr };
        const lookup = lookups.get(hash);
        if (lookup?.status === "failed") return orSaved(() => reader.transaction(hash), saved);
        const { problem, silence } = judge(hash, hash === refused);
        if (problem) throw new Error(problem);
        if (silence) unanswered.push(silence);
        return lookup?.status === "found" ? { ...saved, successful: true } : saved;
      },
      meta: async (hash) => {
        const meta = silentServers.rpc
          ? { status: "unreachable" as const, error: silentServers.rpc }
          : await fetchChainMeta(rpcUrl, hash, fetchImpl, retryDelayMs);
        if (meta.status !== "unreachable" && !(reset && meta.status === "not_found")) return meta;
        unanswered.push(meta.status === "unreachable" ? meta.error : "the test network was reset");
        return { status: "found", resultMetaXdr: receipts.get(hash)?.resultMetaXdr ?? "" };
      },
      sentBy: (account) => orSaved(() => reader.sentBy(account), []),
    };
    const publishedFile = path.join(root, "deployments", "testnet.json");
    const covered = records.find(({ record: { kind }, record: other }) => kind === "issuer-loans" && (other as RunRecord).status === "completed");
    const checks = await verifyPlainTakeBack({
      ...run,
      published: existsSync(publishedFile) ? (readJson(publishedFile) as PlainTakeBackInput["published"]) : undefined,
      covered: covered?.record as CoveredRecord | undefined,
      chain,
    });
    return line({ ...claim, failures: checks.filter(({ ok }) => !ok).map(({ id, detail }) => `${id}: ${detail}`) });
  };

  /** The saved receipt of a call to one contract from one account, or what is wrong with it. */
  const callFrom = (hash: string, sender: string, contract: string): { receipt?: ArchivedReceipt; name?: string; problem?: string } => {
    const receipt = receipts.get(hash);
    if (!receipt?.envelopeXdr) return { problem: `no saved receipt of ${hash} in this copy` };
    const [call] = decodeContractInvocations(receipt.envelopeXdr) ?? [];
    if (decodeEnvelopeSource(receipt.envelopeXdr, PASS_PHRASES.testnet) !== sender || call?.contractId !== contract) {
      return { problem: `transaction ${hash} is not the recorded account's call to the recorded contract` };
    }
    return { receipt, name: call.functionName };
  };

  const checkIsolationRepay = async (record: IsolationRepayRecord): Promise<ClaimLine> => {
    const claim: Claim = {
      text: "Third loan repaid: later the borrower repaid it early",
      link: txLink(record.repayTx),
      hashes: [record.repayTx],
      ...balancesNote([record.repayTx]),
    };
    const { receipt, name, problem } = callFrom(record.repayTx, record.repaidBy, record.escrow);
    if (!receipt) return line(receipts.has(record.repayTx) ? { ...claim, failures: [problem ?? ""] } : { ...claim, unanswered: [problem ?? ""] });
    if (name !== "repay" || receipt.ledger !== record.ledger) {
      return line({ ...claim, failures: ["the recorded transaction did not repay this loan"] });
    }
    if (!market) return line({ ...claim, unanswered: ["deployments/fresh.json is not in this copy"] });
    const opened = records
      .map((saved) => saved.record as IssuerLoansRecord)
      .find(({ kind, isolation }) => kind === "issuer-loans" && isolation?.escrow === record.escrow);
    const book = bookOf([record.repayTx, ...(opened ? hashesIn(opened.txs) : [])], market.contracts);
    const fields = recorded(isolationRepayFields(record, book, opened), "repay");
    const answer = await ask(() => live.settlement(market.contracts, record.escrow));
    if ("error" in answer) {
      return line({ ...claim, ...both(fields, { [answer.answered ? "failures" : "unanswered"]: [answer.error] }) });
    }
    const { status, debt, positionEmpty, outstanding } = answer.value;
    const closed = status === "Settled" && debt === 0n && positionEmpty && outstanding === 0n;
    return line({ ...claim, ...both(fields, closed ? {} : { failures: [`the loan is ${status} on Stellar and owes ${debt}`] }) });
  };

  const checkBackstopRepay = (record: BackstopRepayRecord): ClaimLine => {
    const hashes = hashesIn(record.txs);
    const claim: Claim = {
      text: "Backstop debt: our holder account paid what the liquidated loan left on Blend's backstop",
      link: hashes.length > 0 ? txLink(hashes[hashes.length - 1]) : contractLink(record.backstop),
      hashes,
      ...balancesNote(hashes),
    };
    if (!market) return line({ ...claim, unanswered: ["deployments/fresh.json is not in this copy"] });
    for (const hash of hashes) {
      const { problem } = callFrom(hash, record.repaidBy, record.pool);
      if (problem) return line({ ...claim, [receipts.has(hash) ? "failures" : "unanswered"]: [problem] });
    }
    const book = bookOf(hashes, market.contracts);
    const { collateral, debtShares } = book.position(hashes[hashes.length - 1], record.pool, record.backstop, "after");
    return line({
      ...claim,
      ...both(recorded(backstopRepayFields(record, book), "repay"), {
        failures: collateral === 0n && debtShares === 0n ? [] : ["the transactions did not leave the backstop without a debt"],
      }),
    });
  };

  const checkRecord = async (saved: SavedRecord): Promise<RecordLines> => {
    const { folder, record } = saved;
    try {
      switch (record.kind ?? "demo") {
        case "demo":
          return await checkRun(saved, record as RunRecord, DEMO_STORIES);
        case "issuer-loans":
          return await checkRun(saved, record as RunRecord, ISSUER_STORIES);
        case "keeper-loan":
          return await checkRun(saved, record as RunRecord, KEEPER_STORIES);
        case "quote-loans":
          return await checkPaidLoans(folder, record as unknown as QuoteLoansRecord);
        case "plain-take-back":
          return { shown: [await checkPlainTakeBack(saved, record as PlainTakeBackRecord)], run: [] };
        case "isolation-repay":
          return { shown: [await checkIsolationRepay(record as IsolationRepayRecord)], run: [] };
        case "backstop-repay":
          return { shown: [checkBackstopRepay(record as BackstopRepayRecord)], run: [] };
        default:
          return {
            shown: [],
            run: [
              {
                status: "COULD NOT CHECK",
                text: `Record ${folder}`,
                link: EXPLORER,
                reason: `this command has no check for the kind "${record.kind}"`,
              },
            ],
          };
      }
    } catch (error) {
      return { shown: [], run: [brokenRecord(folder, error)] };
    }
  };

  const checkMarket = async (): Promise<ClaimLine[]> => {
    if (!market) {
      return [
        {
          status: "COULD NOT CHECK",
          text: "Live market",
          link: EXPLORER,
          reason: "deployments/fresh.json is not in this copy",
        },
      ];
    }
    const { contracts } = market;
    const sums = readFileSync(path.join(root, "blend-wasm", "SHA256SUMS"), "utf8");
    const pinned = /^([0-9a-f]{64}) \*?pool\.wasm$/m.exec(sums)?.[1];
    const listed = [contracts.note, contracts.usdc].sort().join();
    const [code, assets] = await Promise.all([
      ask(() => live.poolCodeHash(contracts)),
      ask(() => live.reserveList(contracts)),
    ]);
    const judgeRead = <T>(answer: { value: T } | { error: string; answered: boolean }, agrees: (value: T) => boolean) => {
      if ("error" in answer) return answer.answered ? { failures: [answer.error] } : { unanswered: [answer.error] };
      return agrees(answer.value) ? {} : { failures: [`Stellar answered ${String(answer.value)}`] };
    };
    const link = contractLink(contracts.pool);
    return [
      line({
        text: "Pool code: the live pool runs Blend's pool file, unchanged, as pinned in blend-wasm",
        link,
        hashes: [],
        ...judgeRead(code, (hash) => hash === pinned),
      }),
      line({
        text: "Pool assets: the live pool lists USDC and NOTE, and never the shares",
        link,
        hashes: [],
        ...judgeRead(assets, (reserves) => [...reserves].sort().join() === listed),
      }),
    ];
  };

  const freshRuns = records.flatMap(({ folder, runsDir, record }) =>
    path.basename(runsDir) === "runs-fresh" && "contracts" in record ? [{ folder, record: record as RunRecord }] : [],
  );

  /** A published file: what it lists is on Stellar, and what it says is what the records or Stellar say. */
  const checkFile = async (file: object | null, claim: Omit<Claim, "hashes" | "link">, compare: () => Promise<Trouble & Pick<Claim, "open">> | (Trouble & Pick<Claim, "open">)): Promise<ClaimLine[]> => {
    if (!file) return [];
    const hashes = [...new Set(hashesIn(file))];
    const link = hashes.length > 0 ? txLink(hashes[hashes.length - 1]) : EXPLORER;
    try {
      const compared = await compare();
      const silence = { unanswered: silentServers.horizon ? [silentServers.horizon] : [] };
      return [line({ ...claim, hashes, link, ...both(compared, silence), open: compared.open })];
    } catch (error) {
      return [line({ ...claim, hashes, link, failures: [errorMessage(error)] })];
    }
  };

  const checkEvidence = async (file: LoanEvidenceFile): Promise<Trouble & Pick<Claim, "open">> => {
    /** A run that the file names and this copy lacks: wrong if the copy has another run of that kind. */
    const absent = (name: "demo" | "issuer" | "quote", run: string | undefined, others: string[]): Trouble =>
      others.length > 0
        ? { failures: [`verifier.${name}.run is recorded as ${run}, the records have ${others.join(" and ")}`] }
        : { unanswered: [`this copy has no finished record of run ${run}`] };
    const verified = (issuerRuns: boolean): string[] =>
      [...reports.values()].map(({ record }) => record).filter(({ kind }) => (issuerRuns ? kind === "issuer-loans" : (kind ?? "demo") === "demo")).map(({ run }) => run);
    const { demo: demoSummary, issuer: issuerSummary, quote } = file.verifier;
    const [demo, issuer] = [demoSummary, issuerSummary].map(({ run }) => reports.get(run));
    if (!demo) return absent("demo", demoSummary.run, verified(false));
    if (!issuer) return absent("issuer", issuerSummary.run, verified(true));
    const unanswered = [...demo.unanswered, ...issuer.unanswered];
    if (unanswered.length > 0) return { unanswered };
    const pending = file.verifier.demo.result === "PENDING";
    const finishedSince = pending && Boolean(demo.record.redeemCompletion);
    // The run as it was when the file was written, with only the payout still to come.
    const waiting = {
      record: { ...demo.record, redeemCompletion: null },
      report: { ...demo.report, checks: demo.report.checks.map((check) => (check.id === "redemption_completion" ? { ...check, ok: false } : check)) },
    };
    const rebuilt = await buildLoanEvidence({
      demo: finishedSince ? waiting : demo,
      issuer,
      loadReceipt: async (hash) => receipts.get(hash) ?? null,
      pendingRedemption: pending,
      exportedAt: file.exportedAt,
    });
    if (file.quoteLoans) {
      if (!paidRun || paidRun.record.run !== quote?.run) return absent("quote", quote?.run, paidRun ? [paidRun.record.run] : []);
      const factors = await ask(() => live.riskFactors(rebuilt.contracts));
      if ("error" in factors) return { [factors.answered ? "failures" : "unanswered"]: [factors.error] };
      const parts = quotePageParts(paidRun.record, paidRun.figures, takeoverPrice(factors.value.collateral, factors.value.liability));
      rebuilt.verifier.quote = parts.verifier.quote;
      rebuilt.quoteLoans = parts.quoteLoans;
      if (Date.parse(paidRun.record.updatedAt ?? "") > Date.parse(rebuilt.generatedAt)) rebuilt.generatedAt = paidRun.record.updatedAt ?? "";
    }
    return {
      failures: evidenceProblems(file, rebuilt, finishedSince),
      ...(finishedSince ? { open: "it was written before the redemption finished" } : {}),
    };
  };

  const checkTitle = async (history: TitleHistory): Promise<Trouble> => {
    const contracts = [...new Set([history.run.desk, ...history.events.map(({ escrow }) => escrow)])];
    const fromTransactions = titleHistoryProblems(history, (hash) => lookups.get(hash));
    const answer = await ask(() => live.instances(contracts));
    if ("error" in answer) return both({ failures: fromTransactions }, { unanswered: [answer.error] });
    const absent = contracts.find((contract) => !answer.value.has(contract));
    if (absent) return both({ failures: fromTransactions }, { [reset ? "unanswered" : "failures"]: [`Stellar does not show contract ${absent}`] });
    return { failures: [...fromTransactions, ...titleContractProblems(history, (contract) => answer.value.get(contract) as ContractInstance)] };
  };

  const publishedFiles = async (): Promise<ClaimLine[]> =>
    (
      await Promise.all([
        checkFile(market, { text: "Site's market file: its contracts, accounts and listed loans are those of the recorded runs" }, () => {
          if (freshRuns.some(({ record }) => (record.kind ?? "demo") === "demo")) return { failures: marketFileProblems(market as MarketFile, freshRuns, title) };
          const rest = { ...(market as MarketFile), loans: [], lastDemo: undefined };
          return { failures: marketFileProblems(rest, freshRuns, title), unanswered: ["this copy has no record of the demo run that it lists"] };
        }),
        checkFile(evidence, { text: "Site's loan evidence: every amount, party, step and time is what the recorded transactions give" }, () =>
          checkEvidence(evidence as LoanEvidenceFile)),
        checkFile(title, { text: "Site's title mode history: every verdict, party and share amount is what Stellar recorded" }, () =>
          checkTitle(title as TitleHistory)),
        checkFile(olderPool, { text: "Older pool's file: its contracts, and the day NOTE was queued and can be listed" }, () => ({
          failures: olderPoolProblems(olderPool as OlderPoolFile, title, release?.instances ?? [], lookups.get(olderPool?.noteReserve?.queueTx ?? "")),
        })),
      ])
    ).flat();

  progress(`Checking ${records.length} saved records with the repository's verifiers.`);
  records.sort((a, b) => KIND_ORDER.indexOf(a.record.kind) - KIND_ORDER.indexOf(b.record.kind));
  const [recordLines, marketLines] = await Promise.all([Promise.all(records.map(checkRecord)), checkMarket()]);
  const fileLines = await publishedFiles();
  return [
    ...recordLines.flatMap(({ shown }) => shown),
    ...marketLines,
    ...recordLines.flatMap(({ run }) => run),
    ...broken,
    ...fileLines,
    ...lists.map(({ title, hashes }) =>
      line({
        text: `${title}: all ${hashes.length} recorded transactions succeeded`,
        link: txLink(hashes[hashes.length - 1]),
        hashes,
      }),
    ),
  ];
}

export function formatLine({ status, text, reason, link }: ClaimLine): string {
  const why = reason ? ` (${reason.replace(/\s+/g, " ").slice(0, 300)})` : "";
  return `${status.padEnd(15)}  ${text}${why}  ${link}`;
}

export function exitCodeFor(lines: readonly ClaimLine[]): number {
  if (lines.some((line) => line.status === "FAIL")) return 1;
  return lines.some((line) => line.status === "COULD NOT CHECK") ? 75 : 0;
}

function parseArgs(argv: readonly string[], options: PublicCheckOptions): PublicCheckOptions {
  const names: Readonly<Record<string, "root" | "rpcUrl" | "horizonUrl">> = {
    "--root": "root",
    "--rpc-url": "rpcUrl",
    "--horizon-url": "horizonUrl",
  };
  for (let index = 0; index < argv.length; index += 2) {
    const name = names[argv[index]];
    const value = argv[index + 1];
    if (!name || !value) throw new Error(`cannot read the option ${argv[index]}\n\n${USAGE}`);
    options[name] = value;
  }
  return options;
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help")) {
    console.log(USAGE);
    return 0;
  }
  let options: PublicCheckOptions;
  try {
    options = parseArgs(argv, {
      root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."),
      progress: (message) => console.error(message),
    });
  } catch (error) {
    console.error(errorMessage(error));
    return 2;
  }
  prepareNetwork();
  limitRequestTime();
  let lines: ClaimLine[];
  try {
    lines = await checkPublicRecords(options);
  } catch (error) {
    console.log(`COULD NOT CHECK: ${errorMessage(error)}`);
    return 75;
  }
  for (const line of lines) console.log(formatLine(line));
  const count = (status: ClaimStatus): number => lines.filter((line) => line.status === status).length;
  console.log(
    `\n${lines.length} claims: ${count("PASS")} passed, ${count("FAIL")} failed, ${count("OPEN")} open, ${count("COULD NOT CHECK")} could not be checked.`,
  );
  return exitCodeFor(lines);
}

// Node names this file by its real path, also when the folder was reached through a link.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void main(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
