import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { xdr } from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";
import { readCoverRedeemRequest, readLoanSettlementState, type LoanSettlementState } from "./chain.js";
import { Client as PoolClient } from "./contracts/pool.js";
import { errorMessage } from "./logger.js";
import { limitRequestTime, prepareNetwork } from "./network.js";
import { readClientOptions } from "./reads.js";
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
} from "./verify-demo.js";
import {
  fetchAccountTransactions,
  fetchChainMeta,
  receiptContentsProblem,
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

const USAGE = `Usage: check-public [--root <repository>] [--rpc-url <url>] [--horizon-url <url>]

Checks the public testnet claims in this repository's records against Stellar.
Read-only: it needs no wallet, no key and no other tool than Node.
One line per claim: PASS, FAIL, OPEN (not finished yet) or COULD NOT CHECK (no
answer from the network). Exit code 0 when nothing failed, 1 when a claim
failed, 75 when nothing failed but something could not be checked.`;

const EXPLORER = "https://stellar.expert/explorer/testnet";
const LOOKUPS_AT_ONCE = 8;
const LEDGER_SECONDS = 5;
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

interface IsolationRepay {
  kind: "isolation-repay";
  network: string;
  escrow: string;
  repaidBy: string;
  repayTx: string;
  ledger: number;
}

interface BackstopRepay {
  kind: "backstop-repay";
  network: string;
  pool: string;
  backstop: string;
  repaidBy: string;
  usdcPaid: string;
  txs: Array<{ hash: string }>;
}

type QuoteRecord = RunRecord & {
  loans: Record<string, { steps?: Record<string, string> } | undefined>;
};

interface SavedRecord {
  folder: string;
  runsDir: string;
  record: RunRecord | IsolationRepay | BackstopRepay | PlainTakeBackRecord;
}

/** The lines of one record: what it shows, then what holds for the run as a whole. */
interface RecordLines {
  shown: ClaimLine[];
  run: ClaimLine[];
}

interface Claim {
  text: string;
  link: string;
  hashes: readonly string[];
  failures?: readonly string[];
  unanswered?: readonly string[];
  open?: string | null;
}

/** One loan or step of a run, with the verifier's checks that speak about it. */
interface Story {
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
    text: "Repaid loan: the borrower repaid, the buyer got its cash back and the borrower its shares",
    part: (record) => record.loanA,
    last: (record) => record.loanA?.repayTx,
    checks: /^loan_(a_.*|steps)$/,
  },
  {
    text: "Liquidated loan: after a late auction, a separate test account closed the rest from the buyer's cash",
    part: (record) => record.loanB,
    last: (record) => record.loanB?.settleTx,
    checks: /^loan_(b_.*|steps)$/,
  },
];

const ISSUER_SHARED = "roles_distinct|issuer_identity|escrow_authorization|open_terms|covered_open|order|recorded_results";
const ISSUER_STORIES: readonly Story[] = [
  {
    text: "Frozen loan: closed from the buyer's cash while the issuer had its shares frozen",
    part: (record) => record.loanC,
    last: (record) => field(record.loanC, "settleTx"),
    checks: new RegExp(
      `^(${ISSUER_SHARED}|freeze|freeze_kept|frozen_at_settlement|stranger_settle|debt_cleared|pool_effect|backstop_effect|note_burned|stranger_cost|claim_cash|buyer_authorized|claim_shares)$`,
    ),
  },
  {
    text: "Taken-back loan: closed when due, after the issuer took its shares back",
    part: (record) => record.loanD,
    last: (record) => field(record.loanD, "settleTx"),
    checks: new RegExp(
      `^(${ISSUER_SHARED}|clawback|reserve_equals_borrow|loan_d_settlement|stranger_exact_cost|stranger_funding_disclosed|buyer_loss)$`,
    ),
  },
  {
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

const PAID_LOANS: Readonly<Record<string, string>> = {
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
  for (const [name, title] of [
    ["loan-evidence.json", "Site evidence, loans"],
    ["title-history.json", "Site evidence, title mode"],
  ]) {
    const file = path.join(root, "deployments", name);
    if (existsSync(file)) lists.push({ title, hashes: hashesIn(readJson(file)) });
  }
  return lists
    .map(({ title, hashes }) => ({ title, hashes: [...new Set(hashes)] }))
    .filter(({ hashes }) => hashes.length > 0);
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
  };
}

/** What a saved receipt says that its own transaction does not. */
function receiptProblem(receipt: ArchivedReceipt): string | null {
  const envelope = validateReceiptEnvelope(receipt, PASS_PHRASES.testnet, receipt.hash);
  if (envelope) return envelope;
  const operations = xdr.TransactionResult.fromXDR(receipt.resultXdr ?? "", "base64").result().results();
  return operations[0]?.tr().switch().name === "invokeHostFunction" ? receiptContentsProblem(receipt) : null;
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

  const { records, broken } = readRecords(root);
  const lists = readLists(root);
  const marketFile = path.join(root, "deployments", "fresh.json");
  const market = existsSync(marketFile) ? (readJson(marketFile) as { contracts: Contracts }) : null;

  const receipts = new Map<string, ArchivedReceipt>();
  const wanted = new Set(lists.flatMap((list) => list.hashes));
  for (const { folder, runsDir, record } of records) {
    for (const hash of hashesIn(record)) {
      wanted.add(hash);
      const receipt = readArchivedReceipt(runsDir, folder, hash);
      if (receipt) receipts.set(hash, receipt);
    }
  }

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
  const lookUpAll = async (hashes: string[]): Promise<void> => {
    const queue = [...hashes];
    await Promise.all(
      Array.from({ length: LOOKUPS_AT_ONCE }, async () => {
        for (let hash = queue.pop(); hash !== undefined; hash = queue.pop()) await lookUp(hash);
      }),
    );
  };
  progress(`Looking up ${wanted.size} transactions on Stellar testnet. This takes a minute or two.`);
  await lookUpAll([...wanted]);
  if (!silentServers.horizon && silentInRow < LOOKUPS_AT_ONCE) {
    await lookUpAll([...wanted].filter((hash) => lookups.get(hash)?.status === "unreachable"));
  }

  /** Whether Stellar agrees with a transaction, and what it said if not. */
  const judged = new Map<string, { problem?: string; silence?: string }>();
  const judge = (hash: string, failedOnPurpose = false): { problem?: string; silence?: string } => {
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
      return same ? {} : { problem: `Stellar's transaction ${hash} differs from the saved receipt` };
    }
    if (lookup?.status === "not_found") {
      if (!history) return { silence: "Stellar did not say which ledgers it still keeps" };
      if (receipt && !kept(receipt.ledger)) {
        return { silence: `the test network no longer keeps ledger ${receipt.ledger}` };
      }
      if (reset) return { silence: "the test network was reset" };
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
    ];
    const [status, reason] = settled.find(([, found]) => found) ?? ["PASS" as const, null];
    return { status, text, link: claim.link, ...(reason ? { reason } : {}) };
  };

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
      const meta = silentServers.rpc
        ? { status: "unreachable" as const, error: silentServers.rpc }
        : await fetchChainMeta(rpcUrl, hash, fetchImpl, retryDelayMs);
      const savedMeta = receipts.get(hash)?.resultMetaXdr;
      if (meta.status !== "unreachable" || !savedMeta) return meta;
      silent.set("receipts_match_chain", meta.error);
      return { status: "found", resultMetaXdr: savedMeta };
    };
    deps.readAccountTransactions = (account) =>
      orSilent(
        "keeper_history",
        () => fetchAccountTransactions(horizonUrl, account, fetchImpl, retryDelayMs),
        "horizon",
      );

    const manifest = path.join(root, "deployments", "release.json");
    deps.releaseWasmHashes = readReleaseWasmHashes(manifest);
    const { workspace, expected } = resolveExpectedRevision(root, manifest, "testnet");
    const { checks } = await verify(record, deps, {
      network: "testnet",
      workspaceRevision: workspace?.revision ?? null,
      expectedRevision: expected?.revision ?? null,
      expectedRevisionSource: expected?.source ?? null,
      offline: false,
    });
    const outcome = (belongs: (id: string) => boolean): Pick<Claim, "failures" | "unanswered"> => {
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
        ? { text: story.text, link: txLink(last), hashes, ...outcome((id) => story.checks.test(id)) }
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
        failures: [...(verified.failures ?? []), ...(now.failures ?? [])],
        unanswered: [...(verified.unanswered ?? []), ...(now.unanswered ?? [])],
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
      ...outcome((id) => !told(id)),
    };
    return {
      shown: claims.map(line),
      run: [line(released), line(allTransactions(record, outcome((id) => id === "transaction_receipts")))],
    };
  };

  const allTransactions = (record: RunRecord, checked: Pick<Claim, "failures" | "unanswered">): Claim => {
    const hashes = [...new Set(hashesIn(record.txs))];
    return {
      text: `Run ${record.run}: all ${hashes.length} recorded transactions succeeded, with the saved contents`,
      link: hashes.length > 0 ? txLink(hashes[hashes.length - 1]) : contractLink(record.contracts.cover),
      hashes,
      ...checked,
    };
  };

  const withoutReceipt = (record: QuoteRecord | PlainTakeBackRecord): string[] =>
    hashesIn(record.txs)
      .filter((hash) => !receipts.has(hash))
      .map((hash) => `no saved receipt of ${hash} in this copy`);

  const checkPaidLoans = (record: QuoteRecord): RecordLines => ({
    shown: Object.entries(PAID_LOANS).map(([name, title]) => {
      const steps = record.loans[name]?.steps ?? {};
      const hashes = Object.values(steps).filter(isHash);
      const last = steps.close ?? hashes[hashes.length - 1];
      return line({
        text: `Paid buyer, ${title}: every recorded step succeeded (amounts: make verify-quote, needs Python)`,
        link: last ? txLink(last) : contractLink(record.contracts.cover),
        hashes,
        open: steps.revoke ? null : NOT_FINISHED,
      });
    }),
    run: [line(allTransactions(record, { unanswered: withoutReceipt(record) }))],
  });

  /** The plain Blend half of the take-back pair. Its closing call failed on purpose. */
  const checkPlainTakeBack = async ({ folder, runsDir }: SavedRecord, record: PlainTakeBackRecord): Promise<ClaimLine> => {
    const refused = record.txs.find(({ label }) => label === "close")?.hash;
    const unanswered = withoutReceipt(record);
    const claim: Claim = {
      text: "Same take-back on plain Blend: the closing call failed, and the debt went to Blend's backstop",
      link: refused ? txLink(refused) : contractLink(record.contracts.pool),
      hashes: hashesIn(record.txs).filter((hash) => hash !== refused),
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

  const checkIsolationRepay = async (record: IsolationRepay): Promise<ClaimLine> => {
    const claim: Claim = {
      text: "Third loan repaid: later the borrower repaid it early",
      link: txLink(record.repayTx),
      hashes: [record.repayTx],
    };
    const { receipt, name, problem } = callFrom(record.repayTx, record.repaidBy, record.escrow);
    if (!receipt) return line(receipts.has(record.repayTx) ? { ...claim, failures: [problem ?? ""] } : { ...claim, unanswered: [problem ?? ""] });
    if (name !== "repay" || receipt.ledger !== record.ledger) {
      return line({ ...claim, failures: ["the recorded transaction did not repay this loan"] });
    }
    if (!market) return line({ ...claim, unanswered: ["deployments/fresh.json is not in this copy"] });
    const answer = await ask(() => live.settlement(market.contracts, record.escrow));
    if ("error" in answer) {
      return line({ ...claim, [answer.answered ? "failures" : "unanswered"]: [answer.error] });
    }
    const { status, debt, positionEmpty, outstanding } = answer.value;
    const closed = status === "Settled" && debt === 0n && positionEmpty && outstanding === 0n;
    return line(closed ? claim : { ...claim, failures: [`the loan is ${status} on Stellar and owes ${debt}`] });
  };

  const checkBackstopRepay = (record: BackstopRepay): ClaimLine => {
    const hashes = hashesIn(record.txs);
    const claim: Claim = {
      text: "Backstop debt: our holder account paid what the liquidated loan left on Blend's backstop",
      link: hashes.length > 0 ? txLink(hashes[hashes.length - 1]) : contractLink(record.backstop),
      hashes,
    };
    if (!market) return line({ ...claim, unanswered: ["deployments/fresh.json is not in this copy"] });
    let paid = 0n;
    let owes: unknown = null;
    for (const hash of hashes) {
      const { receipt, problem } = callFrom(hash, record.repaidBy, record.pool);
      if (!receipt?.resultMetaXdr) {
        return line({ ...claim, [receipts.has(hash) ? "failures" : "unanswered"]: [problem ?? `no saved receipt of ${hash} in this copy`] });
      }
      const { movements, contractDataChanges } = decodeTransactionMeta(receipt.resultMetaXdr, [market.contracts.usdc]);
      for (const { from, to, amount } of movements) {
        if (from === record.repaidBy) paid += amount ?? 0n;
        if (to === record.repaidBy) paid -= amount ?? 0n;
      }
      for (const { contract, key, value, kind } of contractDataChanges) {
        const mine = Array.isArray(key) && key[0] === "Positions" && key[1] === record.backstop;
        if (contract === record.pool && mine && kind === "updated") {
          owes = Object.keys((value as { liabilities: Record<string, unknown> }).liabilities).length;
        }
      }
    }
    const failures: string[] = [];
    if (String(paid) !== record.usdcPaid) failures.push(`the transactions paid ${paid}, the record says ${record.usdcPaid}`);
    if (owes !== 0) failures.push("the transactions did not leave the backstop without a debt");
    return line({ ...claim, failures });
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
          return checkPaidLoans(record as QuoteRecord);
        case "plain-take-back":
          return { shown: [await checkPlainTakeBack(saved, record as PlainTakeBackRecord)], run: [] };
        case "isolation-repay":
          return { shown: [await checkIsolationRepay(record as IsolationRepay)], run: [] };
        case "backstop-repay":
          return { shown: [checkBackstopRepay(record as BackstopRepay)], run: [] };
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

  progress(`Checking ${records.length} saved records with the repository's verifiers.`);
  records.sort((a, b) => KIND_ORDER.indexOf(a.record.kind) - KIND_ORDER.indexOf(b.record.kind));
  const [recordLines, marketLines] = await Promise.all([Promise.all(records.map(checkRecord)), checkMarket()]);
  return [
    ...recordLines.flatMap(({ shown }) => shown),
    ...marketLines,
    ...recordLines.flatMap(({ run }) => run),
    ...broken,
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
  const lines = await checkPublicRecords(options);
  for (const line of lines) console.log(formatLine(line));
  const count = (status: ClaimStatus): number => lines.filter((line) => line.status === status).length;
  console.log(
    `\n${lines.length} claims: ${count("PASS")} passed, ${count("FAIL")} failed, ${count("OPEN")} open, ${count("COULD NOT CHECK")} could not be checked.`,
  );
  return exitCodeFor(lines);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
