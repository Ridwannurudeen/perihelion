import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { Networks, StrKey, Transaction, TransactionBuilder, scValToNative, xdr } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { checkPublicRecords, formatLine, type ClaimLine, type PublicCheckOptions } from "../src/check-public";
import type { LoanEvidenceFile } from "../src/loan-evidence";
import { evidenceProblems, marketFileProblems, type ContractInstance, type MarketFile, type TitleHistory } from "../src/published-files";
import { verifyRunRecord, type ArchivedReceipt, type RunRecord, type VerificationReport } from "../src/verify-demo";

/**
 * The records of a full rehearsal on a private chain, with every loan of the
 * site finished, and what the public test network says about title mode.
 */
const fixture = JSON.parse(
  gunzipSync(readFileSync(new URL("fixtures/rehearsal-records.json.gz", import.meta.url))).toString("utf8"),
) as {
  files: Record<string, unknown>;
  receipts: Record<string, Record<string, ArchivedReceipt>>;
  horizon: Record<string, ArchivedReceipt>;
  instances: string[];
  /** What scripts/export_quote_loans.py writes for the paid run. */
  paidPart: Pick<LoanEvidenceFile, "quoteLoans"> & { verifier: { quote: LoanEvidenceFile["verifier"]["quote"] } };
};

const RUNS = "deployments/runs-fresh";
const DEMO = `${RUNS}/testnet-20261224121258-b503bb/run.json`;
const ISSUER = `${RUNS}/testnet-20261224124640-2e99c5/run.json`;
const KEEPER = `${RUNS}/testnet-20261224115552-4c0655/run.json`;
const PAID = `${RUNS}/testnet-20261224122757-4986fb/run.json`;
const ISOLATION = `${RUNS}/isolation-testnet-20261224124640-2e99c5/repay.json`;
const BACKSTOP = `${RUNS}/backstop-testnet-20261224122427-157caf/repay.json`;
const MARKET = "deployments/fresh.json";
const EVIDENCE = "deployments/loan-evidence.json";
const TITLE = "deployments/title-history.json";
const OLDER_POOL = "deployments/testnet.json";
const RELEASE = "deployments/release.json";
const SUMS = "blend-wasm/SHA256SUMS";

const files = structuredClone(fixture.files) as Record<string, any>;
// The rehearsal's private chain and its missing title setup, written as on the public network.
Object.assign(files[MARKET], {
  rpcUrl: files[OLDER_POOL].rpcUrl,
  horizonUrl: files[OLDER_POOL].horizonUrl,
  titleAdmin: files[TITLE].run.deskAdmin,
});
files[KEEPER].keeper.logSha256 = createHash("sha256").update(files[`${path.posix.dirname(KEEPER)}/keeper/keeper.log`]).digest("hex");
files[RELEASE].demoSourceRevision = files[DEMO].sourceRevision;
Object.assign(files[EVIDENCE], {
  verifier: { ...files[EVIDENCE].verifier, ...fixture.paidPart.verifier },
  quoteLoans: fixture.paidPart.quoteLoans,
  generatedAt: files[PAID].updatedAt,
});

files[EVIDENCE].quoteLoans.terms.takeoverPrice = "0.99415";

const chain = new Map<string, ArchivedReceipt>([
  ...Object.values(fixture.receipts).flatMap((receipts) => Object.entries(receipts)),
  ...Object.entries(fixture.horizon),
]);

const sent = [...chain].map(([hash, { ledger, envelopeXdr }]) => ({
  hash,
  ledger,
  source_account: (TransactionBuilder.fromXDR(envelopeXdr ?? "", Networks.TESTNET) as Transaction).source,
}));

let networkDown = false;

/** What an odd network says instead: an answer, or null for the usual one. */
let odd: ((url: string, init?: RequestInit) => Response | null) | null = null;

const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
  if (networkDown) throw new TypeError("fetch failed");
  const url = String(input);
  const oddAnswer = odd?.(url, init);
  if (oddAnswer) return oddAnswer;
  if (init?.method === "POST") {
    const { params } = JSON.parse(String(init.body)) as { params?: { hash?: string } };
    const known = chain.get(params?.hash ?? "");
    return Response.json({
      result: known ? { status: "SUCCESS", ledger: known.ledger, resultMetaXdr: known.resultMetaXdr } : { status: "NOT_FOUND", oldestLedger: 1 },
    });
  }
  const account = /\/accounts\/([A-Z2-7]{56})\/transactions/.exec(url)?.[1];
  if (account) return Response.json({ _embedded: { records: sent.filter(({ source_account }) => source_account === account) } });
  const hash = /transactions\/([0-9a-f]{64})$/.exec(url)?.[1];
  if (!hash) return Response.json({ history_elder_ledger: 2, history_latest_ledger: 7_000_000 });
  const known = chain.get(hash);
  if (!known) return Response.json({}, { status: 404 });
  return Response.json({
    successful: true,
    ledger: known.ledger,
    created_at: known.createdAt,
    envelope_xdr: known.envelopeXdr,
    result_xdr: known.resultXdr,
  });
}) as typeof fetch;

const instances = new Map(
  fixture.instances.map((entry): [string, ContractInstance] => {
    const data = xdr.LedgerEntryData.fromXDR(entry, "base64").contractData();
    const instance = data.val().instance();
    return [
      StrKey.encodeContract(Buffer.from(data.contract().contractId() as unknown as Uint8Array)),
      {
        code: Buffer.from(instance.executable().wasmHash()).toString("hex"),
        storage: (instance.storage() ?? []).map((item): [unknown, unknown] => [scValToNative(item.key()), scValToNative(item.val())]),
      },
    ];
  }),
);

for (const name of ["issuerController", "cover", "note", "governor"]) {
  instances.set(files[PAID].contracts[name], { code: files[PAID].contractWasmHashes[name], storage: [] });
}
for (const { quote, escrow } of Object.values<any>(files[PAID].figures)) {
  instances.set(quote, { code: files[PAID].contractWasmHashes.reserveQuote, storage: [] });
  instances.set(escrow, { code: files[PAID].contractWasmHashes.coveredEscrow, storage: [] });
}

const live: NonNullable<PublicCheckOptions["live"]> = {
  poolCodeHash: async () => /^([0-9a-f]{64}) \*?pool\.wasm$/m.exec(files[SUMS])?.[1] ?? "",
  reserveList: async ({ usdc, note }) => [usdc, note],
  settlement: async (_contracts, escrow) => ({ escrow, status: "Settled", debt: 0n, positionEmpty: true, outstanding: 0n }),
  pendingRedeem: async () => {
    const { holder, amount, minPayout, readyLedger } = files[DEMO].redeemRequest;
    return { holder, amount: BigInt(amount), minPayout: BigInt(minPayout), readyLedger };
  },
  instances: async () => instances,
  riskFactors: async () => ({ collateral: 9_000_000, liability: 9_500_000 }),
};

/** The verifiers' answers for the unaltered records, so that only the comparison can notice a change. */
const reports = new Map<string, VerificationReport>();

const verifyAgain: typeof verifyRunRecord = async (record, deps, options) => {
  const code = record.contractWasmHashes as Record<string, string>;
  const liveCode = Object.fromEntries([
    ...Object.entries(record.contracts).map(([name, address]) => [address, code[name]]),
    ...Object.values(record.escrows ?? {}).map((escrow) => [escrow, code.coveredEscrow]),
  ]);
  return verifyRunRecord(record, { ...deps, readLiveWasmHashes: async () => liveCode }, options);
};

const verify: typeof verifyRunRecord = async (record, deps, options) => {
  const known = reports.get(record.kind ?? "demo");
  if (known) return known;
  const report = await verifyAgain(record, deps, options);
  reports.set(record.kind ?? "demo", report);
  return report;
};

type Path = Array<string | number>;

/** A plausible other value of the same kind. */
function altered(value: unknown, by = 1): unknown {
  if (typeof value === "number") return value + by;
  if (typeof value === "boolean") return !value;
  const text = String(value);
  if (/^-?\d+$/.test(text)) return String(BigInt(text) + BigInt(by));
  if (/^-?\d+\.\d+$/.test(text)) return text.replace(/\d$/, (digit) => String((Number(digit) + 1) % 10));
  if (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(text)) return new Date(Date.parse(text) + 60_000).toISOString().replace(".000Z", "Z");
  if (/^\d{4}-\d\d-\d\d$/.test(text)) return text.replace(/\d$/, (digit) => String((Number(digit) + 1) % 10));
  if (/^G[A-Z2-7]{55}$/.test(text)) return StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
  if (/^C[A-Z2-7]{55}$/.test(text)) return StrKey.encodeContract(Buffer.alloc(32, 7));
  if (/^[0-9a-f]{40,64}$/.test(text)) return text.replace(/^./, (digit) => (digit === "0" ? "1" : "0"));
  return `${text}x`;
}

function change(record: any, at: Path): unknown {
  const copy = structuredClone(record);
  const parent = at.slice(0, -1).reduce((value: any, key) => value[key], copy);
  // Read while interest was running, so the receipts give a range of a few units.
  const growing = /^loanA\.borrowerDebtBeforeRepay$|^loanB\.bidder\.auctionDebt$|^loanC\.debtBeforeSettle$/.test(at.join("."));
  parent[at[at.length - 1]] = altered(parent[at[at.length - 1]], growing ? 1000 : 1);
  return copy;
}

/** Every value in a record, by its path. */
function values(record: unknown, at: Path = []): Path[] {
  if (record === null || record === undefined) return [];
  if (typeof record !== "object") return [at];
  return Object.entries(record).flatMap(([key, value]) => values(value, [...at, Array.isArray(record) ? Number(key) : key]));
}

/** A folder with these files and the saved receipts of the runs among them. */
function recordsFolder(names: string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), "altered-records-"));
  for (const name of names) {
    put(root, name, files[name]);
    const folder = path.basename(path.dirname(name));
    for (const [hash, receipt] of Object.entries(fixture.receipts[folder] ?? {})) {
      put(root, `${RUNS}/${folder}/receipts/${hash}.json`, { hash, ...receipt });
    }
    const log = `${RUNS}/${folder}/keeper/keeper.log`;
    if (files[log]) put(root, log, files[log]);
  }
  return root;
}

function put(root: string, file: string, content: unknown): void {
  const target = path.join(root, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
}

const run = (root: string): Promise<ClaimLine[]> =>
  checkPublicRecords({ root, fetchImpl, live, verify, retryDelayMs: 0 });

/** The fields to alter. Every entry of a transaction list is read the same way, so two of them stand for all. */
const compared = (file: string, notCompared: RegExp): Array<[string, Path]> =>
  values(files[file])
    .map((at): [string, Path] => [at.join("."), at])
    .filter(([name]) => !notCompared.test(name) && !/(^|\.)txs\.([2-9]|\d\d)/.test(name));

/** Alters each value of one file in turn, and expects a failed claim that says so. */
function eachValue(title: string, file: string, beside: string[], notCompared: RegExp): void {
  describe(title, () => {
    let root: string;
    let asRecorded: string[];
    const failures = async (): Promise<string[]> =>
      (await run(root)).filter(({ status }) => status === "FAIL" || status === "COULD NOT CHECK").map(formatLine);
    beforeAll(async () => {
      root = recordsFolder([file, MARKET, RELEASE, SUMS, ...beside]);
      reports.clear();
      asRecorded = await failures();
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    // The market file names loans of the other runs too, so it cannot pass beside this one alone.
    it("passes as recorded", () => {
      expect(asRecorded.filter((line) => !line.includes("Site's market file"))).toEqual([]);
    });

    it.each(compared(file, notCompared))("%s", async (_name, at) => {
      put(root, file, change(files[file], at));
      const failed = await failures();
      put(root, file, files[file]);
      expect(failed.filter((line) => !asRecorded.includes(line))).not.toEqual([]);
    });
  });
}

describe("a network that forgets, refuses or answers with something else", () => {
  const isTransaction = (url: string): boolean => /transactions\/[0-9a-f]{64}$/.test(url);
  const forgotten = (oldestLedger: number): Response => Response.json({ result: { status: "NOT_FOUND", oldestLedger } });
  const horizon = (url: string, history: { elder: number; latest: number }): Response =>
    isTransaction(url) ? Response.json({}, { status: 404 })
    : url.includes("/accounts/") ? Response.json({ _embedded: { records: [] } })
    : Response.json({ history_elder_ledger: history.elder, history_latest_ledger: history.latest });
  const check = async (answer: NonNullable<typeof odd>): Promise<ClaimLine[]> => {
    const root = recordsFolder(Object.keys(files).filter((name) => /\.json$|SUMS$/.test(name)));
    odd = answer;
    try {
      return await checkPublicRecords({ root, fetchImpl, live, verify: verifyAgain, retryDelayMs: 0 });
    } finally {
      odd = null;
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("passes and says so when the RPC has forgotten every transaction", async () => {
    const lines = await check((_url, init) => (init?.method === "POST" ? forgotten(6_999_000) : null));
    expect(lines.filter(({ status }) => status === "FAIL" || status === "COULD NOT CHECK").map(formatLine)).toEqual([]);
    const told = lines.filter(({ status, reason }) => status === "PASS" && /which the RPC no longer keeps$/.test(reason ?? ""));
    expect(told.map(({ text }) => text.replace(/:.*/, ""))).toEqual([
      "Third loan repaid",
      "Backstop debt",
      ...[ISSUER, DEMO, KEEPER, PAID].map((name) => `Run ${files[name].run}`),
    ]);
    expect(told.map(({ reason }) => /\d+ of \d+/.exec(reason ?? "")?.[0])).toEqual(["1 of 1", "2 of 2", "35 of 35", "38 of 38", "16 of 16", "67 of 67"]);
    expect(told[2].reason).toBe("the balances of 35 of 35 transactions come from the saved receipts, which the RPC no longer keeps");
  });

  const cases: Array<[string, NonNullable<typeof odd>]> = [
    ["has forgotten everything, on Horizon too", (url, init) =>
      init?.method === "POST" ? forgotten(6_999_000) : horizon(url, { elder: 6_999_000, latest: 7_000_000 })],
    ["was reset", (url, init) => (init?.method === "POST" ? forgotten(2) : horizon(url, { elder: 2, latest: 90 }))],
    ["has an RPC node that knows none of the transactions", (_url, init) => (init?.method === "POST" ? forgotten(1) : null)],
    ["has a Horizon node that knows none of the transactions", (url) => (isTransaction(url) && !Object.keys(fixture.horizon).some((hash) => url.endsWith(hash)) ? Response.json({}, { status: 404 }) : null)],
    ["refuses every request", () => new Response("Too many requests", { status: 429 })],
    ["answers with a login page", () => new Response("<html>Sign in</html>", { headers: { "Content-Type": "text/html" } })],
    ["answers with nothing of use", () => Response.json({})],
  ];
  it.each(cases)("blames no record when the network %s", async (_name, answer) => {
    const lines = await check(answer);
    expect(lines.filter(({ status }) => status === "FAIL").map(formatLine)).toEqual([]);
    expect(lines.filter(({ status }) => status === "COULD NOT CHECK").length).toBeGreaterThan(0);
  });
});

describe("the paid buyer's loans", () => {
  let root: string;
  const line = async (start: string): Promise<ClaimLine | undefined> =>
    (await run(root)).find(({ text }) => text.startsWith(start));
  beforeEach(() => {
    root = recordsFolder([PAID, MARKET, RELEASE, SUMS]);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("prints what the buyer locked and earned, as the receipts have it", async () => {
    expect(await line("Paid buyer, repaid loan")).toMatchObject({ status: "PASS", text: expect.stringMatching(/locked 860 USDC and was paid a fee of 0\.1413699, .* result is \+0\.1413699 USDC/) });
  });

  it("shows a loan and a run that are not finished as open", async () => {
    const record = structuredClone(files[PAID]);
    delete record.loans.q4;
    delete record.loans.q3.steps.close;
    record.status = "running";
    delete record.figures;
    put(root, PAID, record);
    expect(await line("Paid buyer, repaid loan")).toMatchObject({ status: "PASS" });
    expect(await line("Paid buyer, frozen loan")).toMatchObject({ status: "OPEN" });
    expect(await line("Paid buyer, taken-back loan")).toMatchObject({ status: "OPEN" });
    expect(await line(`Run ${record.run}: all`)).toMatchObject({ status: "OPEN" });
  });

  it("fails a finished run that lost a step", async () => {
    const record = structuredClone(files[PAID]);
    delete record.loans.q3.steps.close;
    put(root, PAID, record);
    expect(await line("Paid buyer, frozen loan")).toMatchObject({ status: "FAIL" });
  });

  it("cannot check a loan without its saved receipt", async () => {
    const { close } = files[PAID].loans.q1.steps;
    rmSync(path.join(root, path.dirname(PAID), "receipts", `${close}.json`));
    expect(await line("Paid buyer, repaid loan")).toMatchObject({
      status: "COULD NOT CHECK",
      reason: expect.stringContaining(`no saved receipt of ${close}`),
    });
  });

  it("cannot compare the run's market in a copy without the market file", async () => {
    rmSync(path.join(root, MARKET));
    expect(await line(`Run ${files[PAID].run}: the live market`)).toMatchObject({
      status: "COULD NOT CHECK",
      reason: "deployments/fresh.json is not in this copy",
    });
  });

  it("fails the run when a contract of a loan runs other code", async () => {
    const { escrow } = files[PAID].figures.q1;
    const released = instances.get(escrow) as ContractInstance;
    instances.set(escrow, { ...released, code: "0".repeat(64) });
    const found = await line(`Run ${files[PAID].run}: the live market`);
    instances.set(escrow, released);
    expect(found).toMatchObject({ status: "FAIL", reason: `contract ${escrow} does not run the released code on Stellar` });
  });
});

describe("a record that says something else than its transactions", () => {
  it("finds nothing wrong in the rehearsal's records", async () => {
    const root = recordsFolder(Object.keys(files).filter((name) => /\.json$|SUMS$/.test(name)));
    reports.clear();
    const lines = await run(root);
    rmSync(root, { recursive: true, force: true });
    expect(lines.filter(({ status }) => status === "FAIL" || status === "COULD NOT CHECK").map(formatLine)).toEqual([]);
  });

  it("blames nothing in a copy without the records of the runs", async () => {
    const root = recordsFolder([MARKET, EVIDENCE, TITLE, OLDER_POOL, RELEASE, SUMS]);
    const lines = await run(root);
    put(root, MARKET, { ...files[MARKET], networkPassphrase: "another network" });
    const altered = await run(root);
    rmSync(root, { recursive: true, force: true });
    expect(lines.filter(({ status }) => status === "FAIL").map(formatLine)).toEqual([]);
    expect(lines.find(({ text }) => text.startsWith("Site's market file"))).toMatchObject({
      status: "COULD NOT CHECK",
      reason: "this copy has no record of the demo run that it lists",
    });
    expect(altered.find(({ text }) => text.startsWith("Site's market file"))).toMatchObject({ status: "FAIL" });
  });

  it("could not check any of them without a network", async () => {
    const root = recordsFolder(Object.keys(files).filter((name) => /\.json$|SUMS$/.test(name)));
    networkDown = true;
    const down = async (): Promise<never> => {
      throw new TypeError("fetch failed");
    };
    const silent = { poolCodeHash: down, reserveList: down, settlement: down, pendingRedeem: down, instances: down, riskFactors: down };
    const lines = await checkPublicRecords({ root, fetchImpl, live: silent, retryDelayMs: 0 });
    networkDown = false;
    rmSync(root, { recursive: true, force: true });
    expect(lines.filter(({ status }) => status !== "COULD NOT CHECK").map(formatLine)).toEqual([]);
  });

  it("shows files written before the redemption finished as open or right, not as wrong", async () => {
    const root = recordsFolder(Object.keys(files).filter((name) => /\.json$|SUMS$/.test(name)));
    const { requestTx: tx, holder } = files[DEMO].redeemRequest;
    put(root, DEMO, { ...files[DEMO], status: "completed", updatedAt: "2026-12-26T09:00:00Z", redeemCompletion: { tx, holder } });
    const finished: typeof verify = async (record, deps, options) => {
      const report = await verifyAgain(record, deps, options);
      const checks = report.checks.map((check) => (/^redemption_|^status$/.test(check.id) ? { ...check, ok: true } : check));
      return { ...report, ok: true, result: "PASS", checks };
    };
    const check = async (start: string): Promise<ClaimLine | undefined> =>
      (await checkPublicRecords({ root, fetchImpl, live, verify: finished, retryDelayMs: 0 })).find(({ text }) => text.startsWith(start));
    expect(await check("Site's loan evidence")).toMatchObject({ status: "OPEN", reason: "it was written before the redemption finished" });
    expect(await check("Site's market file")).toMatchObject({ status: "PASS" });
    put(root, EVIDENCE, change(files[EVIDENCE], ["loans", "repaid", "facts", 0, "amount"]));
    expect(await check("Site's loan evidence")).toMatchObject({ status: "FAIL" });
    rmSync(root, { recursive: true, force: true });
  });

  it("names the altered value in the line of the file that the site reads", async () => {
    const root = recordsFolder(Object.keys(files).filter((name) => /\.json$|SUMS$/.test(name)));
    put(root, EVIDENCE, change(files[EVIDENCE], ["loans", "repaid", "facts", 0, "amount"]));
    put(root, MARKET, { ...files[MARKET], lastRun: "20260101000000-000000" });
    const lines = await run(root);
    rmSync(root, { recursive: true, force: true });
    const failed = lines.filter(({ status }) => status === "FAIL");
    expect(failed.map(({ text }) => text.split(":")[0]).sort()).toEqual(["Site's loan evidence", "Site's market file"]);
    expect(failed.map(({ reason }) => reason).sort()).toEqual([
      expect.stringMatching(/^lastRun is recorded as 20260101000000-000000/),
      expect.stringMatching(/^loans\.repaid\.facts\.0\.amount is recorded as 21, expected 20/),
    ]);
  });

  it("fails a record that says somebody else closed a loan that our own account closed", async () => {
    const root = recordsFolder([ISSUER, MARKET, RELEASE, SUMS]);
    const { settleTx: tx, settleLedger: ledger, settleAt: at, settleCaller } = files[ISSUER].loanC;
    const record = structuredClone(files[ISSUER]);
    record.loanC.settledByOther = { tx, ledger, at, caller: settleCaller.address };
    put(root, ISSUER, record);
    const line = (await run(root)).find(({ text }) => text.startsWith("Frozen loan"));
    rmSync(root, { recursive: true, force: true });
    expect(line).toMatchObject({ status: "FAIL", reason: expect.stringMatching(/^loanC\.settledByOther is recorded as somebody else/) });
  });

  it("fails evidence that names another run than the records", async () => {
    const root = recordsFolder(Object.keys(files).filter((name) => /\.json$|SUMS$/.test(name)));
    for (const name of ["demo", "issuer", "quote"]) {
      put(root, EVIDENCE, change(files[EVIDENCE], ["verifier", name, "run"]));
      const line = (await run(root)).find(({ text }) => text.startsWith("Site's loan evidence"));
      expect(line).toMatchObject({ status: "FAIL", reason: expect.stringMatching(new RegExp(`^verifier\\.${name}\\.run is recorded as`)) });
    }
    rmSync(root, { recursive: true, force: true });
  });

  // What the machine that made a run wrote about itself.
  const LOCAL = /^schemaVersion|^createdAt|^updatedAt|Url$|^stateFile|^chainNetwork|(^|\.)(key|\w+Key)$|^txs\.\d+\.label|^pause\.pausedAt/;
  // What the run's own verifier compares, which answers for the unaltered record here.
  const VERIFIER = /^(sourceRevision|networkPassphrase)$|^contractWasmHashes|^loanB\.backstop(Absorbed|DebtAfter)|^loanC\.strangerAuthorizeRefused|^isolation\.untouched|^loanK\.keeper\.address|^keeper\.logSha256/;
  // Readings and simulations, which leave no receipt.
  const UNSENT = /^readings|prematureCompletionCheck|^isolation\.(debt|ledger)|^keeper\.(log|runScript|settleLogLines)|^simulations/;
  const TITLE_WORDS = /^schemaVersion|^recordedAt|^source|^unknown|Provenance$|flags|\.(id|caseLabel|observation)$|^events\.6\.(error|result)/;
  const OLDER_SETUP = /^\w+Url|^contracts\.(factory|backstop|comet|blnd)$|^issuer$|^admin$|^titleEscrows\.(\d\.label|1)|^noteReserve\.index$|^salts/;
  const or = (...parts: RegExp[]): RegExp => new RegExp(parts.map(({ source }) => source).join("|"));

  const notCompared = or(LOCAL, VERIFIER, UNSENT);
  eachValue("repaid and liquidated loan", DEMO, [], notCompared);
  eachValue("frozen and taken-back loan", ISSUER, [], or(notCompared, /^status$/));
  eachValue("keeper loan", KEEPER, [], or(notCompared, /^status$/));
  eachValue("third loan repaid", ISOLATION, [ISSUER], /^$/);
  eachValue("backstop debt", BACKSTOP, [], /^$/);
  eachValue("paid loans", PAID, [], or(LOCAL, UNSENT, /^sourceRevision$|^status$/));
  eachValue("the site's title mode history", TITLE, [], TITLE_WORDS);
  eachValue("the older pool's file", OLDER_POOL, [TITLE], OLDER_SETUP);

  // The first test shows that both files equal what the records give.
  describe("the site's market file", () => {
    const runs = [DEMO, ISSUER, KEEPER].map((name) => ({
      folder: path.basename(path.dirname(name)),
      record: files[name] as RunRecord,
    }));
    it.each(compared(MARKET, /(^|\.)\w+Key$/))("%s", (_name, at) => {
      expect(marketFileProblems(change(files[MARKET], at) as MarketFile, runs, files[TITLE] as TitleHistory)).not.toEqual([]);
    });
  });

  describe("the site's loan evidence", () => {
    const written = files[EVIDENCE] as LoanEvidenceFile;
    it.each(compared(EVIDENCE, /^exportedAt/))("%s", (_name, at) => {
      expect(evidenceProblems(change(written, at) as LoanEvidenceFile, written, false)).not.toEqual([]);
    });
  });
});
