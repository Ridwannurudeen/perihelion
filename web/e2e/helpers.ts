import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { maskSecrets } from "./mask-secrets";
import { openMarketDetails } from "./market-details";
import { Address, Keypair, type xdr } from "@stellar/stellar-sdk";
import { Server } from "@stellar/stellar-sdk/rpc";

export type RoleName =
  | "borrower"
  | "buyer"
  | "issuer"
  | "liquidator"
  | "stranger";

export interface LocalDeployment {
  network: "local";
  rpcUrl: string;
  networkPassphrase: string;
  friendbotUrl: string;
  protocolVersion?: number;
  generation?: string;
  contracts: {
    pool: string;
    cover: string;
    note: string;
    gated: string;
    usdc: string;
    titleDesk?: string;
    governor?: string;
    oracle?: string;
  };
  loans: Array<{ escrow: string; label?: string }>;
  titleEscrows: Array<{ escrow: string; label?: string }>;
  issuer?: string;
  titleAdmin?: string;
  roles?: Record<RoleName, string>;
}

export const ONE = 10_000_000n;

export const IDENTITIES: Record<RoleName, string> = {
  borrower: "perihelion-local-borrower",
  buyer: "perihelion-local-buyer",
  issuer: "perihelion-local-gissuer",
  liquidator: "perihelion-local-liquidator",
  stranger: "perihelion-local-stranger",
};

const ROLE_LABEL: Record<RoleName, string> = {
  borrower: "Borrower",
  buyer: "Buyer",
  issuer: "Issuer",
  liquidator: "Outsider",
  stranger: "Stranger",
};

export function deployment(): LocalDeployment {
  const file = path.resolve(process.cwd(), "../deployments/local.json");
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("deployments/local.json is not an object");
  }
  return parsed as LocalDeployment;
}

function localNetworkArgs(): string[] {
  const dep = deployment();
  return ["--rpc-url", dep.rpcUrl, "--network-passphrase", dep.networkPassphrase];
}

export function stellarBin(): string {
  if (process.env.STELLAR_BIN) return process.env.STELLAR_BIN;
  const local = path.join(os.homedir(), ".local", "bin", "stellar");
  return existsSync(local) ? local : "stellar";
}

export interface StellarRun {
  status: number;
  stdout: string;
  stderr: string;
  output: string;
}

export function runStellar(args: string[]): StellarRun {
  const result = spawnSync(stellarBin(), args, {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.join(os.homedir(), ".local", "bin")}:${process.env.PATH ?? ""}`,
    },
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return {
    status: result.status ?? 1,
    stdout,
    stderr,
    output: `${stdout}\n${stderr}`,
  };
}

export function stellar(args: string[]): StellarRun {
  const result = runStellar(args);
  if (result.status !== 0) {
    throw new Error(
      maskSecrets(
        `stellar ${args.join(" ")} failed (${result.status}):\n${result.stderr}\n${result.stdout}`,
      ),
    );
  }
  return result;
}

export function secretForIdentity(identity: string): string {
  return stellar(["keys", "secret", identity]).stdout.trim();
}

export function secretFor(role: RoleName): string {
  return secretForIdentity(IDENTITIES[role]);
}

export function addressFor(identity: string): string {
  return stellar(["keys", "address", identity]).stdout.trim();
}

export function latestLedger(): number {
  const run = stellar([
    "ledger",
    "latest",
    ...localNetworkArgs(),
    "--output",
    "json",
  ]);
  const parsed: unknown = JSON.parse(run.stdout);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { sequence?: unknown }).sequence !== "number"
  ) {
    throw new Error(`unexpected ledger response: ${run.stdout}`);
  }
  return (parsed as { sequence: number }).sequence;
}

export function extractContractId(text: string): string {
  const match = /C[A-Z2-7]{55}/.exec(text);
  if (!match) throw new Error(`no contract id in output: ${text}`);
  return match[0];
}

export function extractTxHash(text: string): string {
  const match = /[0-9a-f]{64}/.exec(text);
  if (!match) throw new Error(`no tx hash in output: ${text}`);
  return match[0];
}

/** Mirrors `marketKey` for a local deployment (network + market + generation). */
export function localDeploymentScope(dep: LocalDeployment): string {
  const generation =
    dep.generation ?? `${dep.contracts.gated}.${dep.issuer ?? "noissuer"}`;
  return `local.${dep.contracts.cover}.${dep.contracts.pool}.${generation}`;
}

/** Seed the browser's role signer slots with the local seeded identities. */
export async function seedLocalSigners(page: Page): Promise<void> {
  const dep = deployment();
  const signers: Record<RoleName, { mode: "imported"; secret: string }> = {
    borrower: { mode: "imported", secret: secretFor("borrower") },
    buyer: { mode: "imported", secret: secretFor("buyer") },
    issuer: { mode: "imported", secret: secretFor("issuer") },
    liquidator: { mode: "imported", secret: secretFor("liquidator") },
    stranger: { mode: "imported", secret: secretFor("stranger") },
  };
  const scope = localDeploymentScope(dep);
  await page.addInitScript(
    ({ seed, signerScope }) => {
      try {
        const signerKey = "perihelion.v1.signers." + signerScope;
        const roleKey = "perihelion.v1.activeRole." + signerScope;
        window.localStorage.setItem(signerKey, JSON.stringify(seed));
        if (!window.localStorage.getItem(roleKey)) {
          window.localStorage.setItem(roleKey, JSON.stringify("buyer"));
        }
      } catch {
        // localStorage may be blocked on about:blank; origin pages work.
      }
    },
    { seed: signers, signerScope: scope },
  );
}

/** Read a role's stored secret for the current local deployment scope. */
export async function storedRoleSecret(
  page: Page,
  role: RoleName,
): Promise<string> {
  const dep = deployment();
  const scope = localDeploymentScope(dep);
  const secret = await page.evaluate(
    ({ signerScope, roleName }) => {
      try {
        const raw = window.localStorage.getItem(
          "perihelion.v1.signers." + signerScope,
        );
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const slot = parsed[roleName] as { secret?: unknown } | undefined;
        return typeof slot?.secret === "string" ? slot.secret : null;
      } catch {
        return null;
      }
    },
    { signerScope: scope, roleName: role },
  );
  if (!secret) throw new Error(`no stored secret for ${role} in ${scope}`);
  return secret;
}

/** Create classic trustlines for a disposable account via the Stellar CLI. */
export function createTrustlines(
  secret: string,
  lines: string[],
): string[] {
  return lines.map((line) => {
    const run = stellar([
      "tx",
      "new",
      "change-trust",
      ...localNetworkArgs(),
    "--source-account",
      secret,
      "--line",
      line,
    ]);
    const hash = extractTxHash(run.output);
    console.log(`[setup tx] trustline ${line}: ${hash}`);
    return hash;
  });
}

/** Send USDC from the seeded local whale to a disposable account. */
export function transferUsdcFromWhale(to: string, amount: bigint): string {
  const dep = deployment();
  const whale = addressFor("perihelion-local-whale");
  const run = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-whale",
    "--id",
    dep.contracts.usdc,
    "--",
    "transfer",
    "--from",
    whale,
    "--to",
    to,
    "--amount",
    amount.toString(),
  ]);
  const hash = extractTxHash(run.output);
  console.log(`[setup tx] whale USDC transfer to ${to}: ${hash}`);
  return hash;
}

export async function openLocalApp(page: Page): Promise<void> {
  await page.goto("/app?network=local&motion=off");
  await openMarketDetails(page);
  await expect(page.locator(".deployment-card")).toBeVisible();
  await expect(page.locator(".role-console")).toBeVisible();
}

export async function switchRole(page: Page, role: RoleName): Promise<void> {
  await page.locator(".role-tab").filter({ hasText: ROLE_LABEL[role] }).click();
  await expect(
    page.locator(".role-tab.active").filter({ hasText: ROLE_LABEL[role] }),
  ).toBeVisible();
}

export interface ReceiptRecord {
  actionKey?: string;
  operationMaturity?: number;
  id: string;
  action: string;
  status:
    | "confirmed"
    | "rejected"
    | "failed"
    | "cancelled"
    | "pending"
    | "unknown";
  ok: boolean;
  summary: string;
  txHash?: string;
  ledger?: number | null;
  errorLabel?: string;
  rawError?: string;
  detail?: string;
  network?: string | null;
  scope?: string;
}

export async function latestReceipt(page: Page): Promise<ReceiptRecord | null> {
  return page.evaluate(() => {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key?.startsWith("perihelion.v1.receipts.")) continue;
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || parsed.length === 0) continue;
      const first: unknown = parsed[0];
      if (typeof first === "object" && first !== null) {
        return first as ReceiptRecord;
      }
    }
    return null;
  });
}

export async function clickAndWaitReceipt(
  page: Page,
  click: () => Promise<void>,
  actionMatches: (action: string) => boolean,
): Promise<ReceiptRecord> {
  const before = await latestReceipt(page);
  const beforeId = before?.id ?? "";
  await click();
  await expect
    .poll(
      async () => {
        const current = await latestReceipt(page);
        if (!current || current.id === beforeId) return null;
        if (!actionMatches(current.action)) return null;
        // Wait for the receipt to settle past the immediate pending record.
        if (current.status === "pending") return null;
        return `${current.id}:${current.status}`;
      },
      { timeout: 150_000, intervals: [300, 600, 1000, 2000] },
    )
    .not.toBeNull();
  const after = await latestReceipt(page);
  if (!after) throw new Error("receipt vanished after action");
  return after;
}

const server = new Server(deployment().rpcUrl, {
  allowHttp: deployment().rpcUrl.startsWith("http://"),
});

export async function assertConfirmedLocalTx(
  receipt: ReceiptRecord,
): Promise<string> {
  expect(receipt.status).toBe("confirmed");
  expect(receipt.ok).toBe(true);
  expect(receipt.txHash).toMatch(/^[0-9a-f]{64}$/);
  const hash = receipt.txHash as string;
  const tx = await server.getTransaction(hash);
  expect(tx.status).toBe("SUCCESS");
  console.log(`[tx] ${receipt.action}: ${hash}`);
  return hash;
}

export function expectRejected(
  receipt: ReceiptRecord,
  errorLabel: string,
): void {
  expect(receipt.status).toBe("rejected");
  expect(receipt.ok).toBe(false);
  expect(receipt.errorLabel).toBe(errorLabel);
  expect(receipt.txHash).toBeUndefined();
  console.log(`[rejected] ${receipt.action}: ${receipt.errorLabel}`);
}

export async function trackedLoans(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (key?.startsWith("perihelion.v1.trackedLoans.")) {
        const raw = window.localStorage.getItem(key);
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        return Array.isArray(parsed)
          ? parsed.filter((item): item is string => typeof item === "string")
          : [];
      }
    }
    return [];
  });
}

export function shorten(value: string, leading = 7, trailing = 6): string {
  return `${value.slice(0, leading)}…${value.slice(value.length - trailing)}`;
}

export function formatUnitsLikeApp(raw: bigint): string {
  const negative = raw < 0n;
  const absolute = negative ? -raw : raw;
  const whole = (absolute / ONE)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  let fraction = (absolute % ONE)
    .toString()
    .padStart(7, "0")
    .replace(/0+$/, "");
  if (fraction.length < 2) fraction = fraction.padEnd(2, "0");
  return `${negative ? "-" : ""}${whole}.${fraction}`;
}

export async function selectLoan(page: Page, escrow: string): Promise<void> {
  const item = page
    .locator(".loan-rail-item")
    .filter({ hasText: shorten(escrow) });
  await item.click();
  await expect(item).toHaveClass(/active/);
  await expect(page.locator(".loan-detail-ids")).toContainText(
    shorten(escrow, 10, 8),
  );
}

export async function selectLoanByRailIndex(
  page: Page,
  index: number,
): Promise<string> {
  const loans = await trackedLoans(page);
  const escrow = loans[index];
  if (!escrow) throw new Error(`no tracked loan at index ${index}`);
  await selectLoan(page, escrow);
  return escrow;
}

export async function openLoanViaUi(
  page: Page,
  reserve = "1000",
): Promise<string> {
  await switchRole(page, "buyer");
  await expect(page.locator("#loan-borrower")).not.toHaveValue("");
  const before = (await trackedLoans(page)).length;
  await page.locator("#loan-reserve").fill(reserve);
  await page.locator("#loan-term").fill("30");
  const openCard = page
    .locator(".action-card")
    .filter({ hasText: "Open a covered loan" });
  if ((await openCard.getByText("Borrower approved these exact terms").count()) === 0) {
    await openCard.getByRole("button", { name: "Borrower approves terms" }).click();
    await expect(openCard).toContainText("Borrower approved these exact terms", {
      timeout: 60_000,
    });
  }
  const receipt = await clickAndWaitReceipt(
    page,
    () =>
      page.getByRole("button", { name: "Open loan (reserve USDC)" }).click(),
    (action) => action === "Open loan (cover.open_loan)",
  );
  await assertConfirmedLocalTx(receipt);
  await expect
    .poll(async () => (await trackedLoans(page)).length, { timeout: 20_000 })
    .toBe(before + 1);
  const loans = await trackedLoans(page);
  const escrow = loans[loans.length - 1];
  if (!escrow) throw new Error("new loan escrow was not tracked");
  await selectLoan(page, escrow);
  return escrow;
}

export async function authorizeEscrowViaUi(
  page: Page,
  escrow: string,
): Promise<void> {
  await selectLoan(page, escrow);
  await switchRole(page, "issuer");
  await expect(
    page
      .locator(".action-card")
      .filter({ hasText: "Selected loan escrow on GATED" }),
  ).toContainText(shorten(escrow, 8, 6));
  const receipt = await clickAndWaitReceipt(
    page,
    () =>
      page
        .getByRole("button", { name: "Authorize escrow", exact: true })
        .click(),
    (action) => action === "Authorize on GATED",
  );
  await assertConfirmedLocalTx(receipt);
}

export async function openCoveredLoanViaUi(
  page: Page,
  reserve = "1000",
  collateral = "1000",
  borrow = "850",
): Promise<string> {
  const escrow = await openLoanViaUi(page, reserve);
  await authorizeEscrowViaUi(page, escrow);
  await switchRole(page, "borrower");
  await selectLoan(page, escrow);
  await page.locator("#open-collateral").fill(collateral);
  await page.locator("#open-borrow").fill(borrow);
  const receipt = await clickAndWaitReceipt(
    page,
    () => page.getByRole("button", { name: "Open loan", exact: true }).click(),
    (action) => action === "Open loan",
  );
  await assertConfirmedLocalTx(receipt);
  return escrow;
}

export function readOracleDecimals(oracle: string): number {
  const run = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-admin",
    "--send=no",
    "--id",
    oracle,
    "--",
    "decimals",
  ]);
  const decimals = Number(run.stdout.trim().replace(/^"|"$/g, ""));
  if (!Number.isSafeInteger(decimals) || decimals < 7 || decimals > 18) {
    throw new Error(`oracle returned invalid decimals: ${run.stdout}`);
  }
  return decimals;
}

/**
 * Set the mock oracle to a 1.00 USDC quote and `notePrice` quoted in the
 * 7-decimal token unit. The raw oracle price is scaled by the decimals read
 * from the oracle contract (the new pool uses 14, never an assumed 7).
 */
export async function setOraclePrice(notePrice: bigint): Promise<string> {
  const dep = deployment();
  if (!dep.contracts.oracle) throw new Error("no oracle in deployment");
  const decimals = readOracleDecimals(dep.contracts.oracle);
  const oracleOne = 10n ** BigInt(decimals);
  const rawNotePrice = notePrice * 10n ** BigInt(decimals - 7);
  const run = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-admin",
    "--id",
    dep.contracts.oracle,
    "--",
    "set_price_stable",
    "--prices",
    JSON.stringify([oracleOne.toString(), rawNotePrice.toString()]),
  ]);
  const hash = extractTxHash(run.output);
  console.log(
    `[setup tx] oracle set_price_stable ${rawNotePrice.toString()} (${decimals} decimals): ${hash}`,
  );
  return hash;
}

export async function startAuction(escrow: string): Promise<string> {
  const dep = deployment();
  const build = (percent: number, simulate: boolean): string[] => {
    const args = [
      "contract",
      "invoke",
      ...localNetworkArgs(),
    "--source",
      "perihelion-local-admin",
      "--id",
      dep.contracts.pool,
    ];
    if (simulate) args.push("--send=no");
    args.push(
      "--",
      "new_auction",
      "--auction_type",
      "0",
      "--user",
      escrow,
      "--bid",
      JSON.stringify([dep.contracts.usdc]),
      "--lot",
      JSON.stringify([dep.contracts.note]),
      "--percent",
      String(percent),
    );
    return args;
  };
  const percents = [100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 1];
  for (const percent of percents) {
    const sim = runStellar(build(percent, true));
    if (sim.status === 0) {
      const sent = stellar(build(percent, false));
      const hash = extractTxHash(sent.output);
      console.log(`[setup tx] new_auction ${escrow} at ${percent}%: ${hash}`);
      return hash;
    }
  }
  for (let percent = 99; percent >= 2; percent -= 1) {
    const sim = runStellar(build(percent, true));
    if (sim.status === 0) {
      const sent = stellar(build(percent, false));
      const hash = extractTxHash(sent.output);
      console.log(`[setup tx] new_auction ${escrow} at ${percent}%: ${hash}`);
      return hash;
    }
  }
  throw new Error(`no liquidation percent accepted for ${escrow}`);
}

export async function waitForAuctionWindow(
  escrow: string,
  extraBlocks = 35,
): Promise<number> {
  const dep = deployment();
  const run = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-admin",
    "--send=no",
    "--id",
    dep.contracts.pool,
    "--",
    "get_auction",
    "--auction_type",
    "0",
    "--user",
    escrow,
  ]);
  const text = run.stdout;
  const parsed: unknown = JSON.parse(
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  );
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { block?: unknown }).block !== "number"
  ) {
    throw new Error(`unexpected get_auction response: ${text}`);
  }
  const block = (parsed as { block: number }).block;
  const target = block + 200 + extraBlocks;
  console.log(
    `[setup] auction started at ledger ${block}; waiting for ledger ${target} (full lot past +200 and enough bid discount for a healthy fill)`,
  );
  let lastLogged = 0;
  for (;;) {
    const current = latestLedger();
    if (current >= target) {
      console.log(`[setup] ledger ${current} has reached the auction window`);
      return current;
    }
    if (current - lastLogged >= 40) {
      console.log(
        `[setup] waiting for auction window: ledger ${current}/${target}`,
      );
      lastLogged = current;
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

/** Submit Blend pool requests as the seeded stranger account. */
function strangerPoolSubmit(
  requests: Array<{ request_type: number; address: string; amount: string }>,
  label: string,
): string {
  const dep = deployment();
  const operator = addressFor(IDENTITIES.stranger);
  const run = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    IDENTITIES.stranger,
    "--id",
    dep.contracts.pool,
    "--",
    "submit",
    "--from",
    operator,
    "--spender",
    operator,
    "--to",
    operator,
    "--requests",
    JSON.stringify(requests),
  ]);
  const hash = extractTxHash(run.output);
  console.log(`[setup tx] stranger ${label}: ${hash}`);
  return hash;
}

export async function fillAuctionViaCli(
  escrow: string,
  percent: number,
): Promise<string> {
  return strangerPoolSubmit(
    [{ request_type: 6, address: escrow, amount: String(percent) }],
    `fill ${escrow} ${percent}%`,
  );
}

/**
 * Repay the stranger's whole USDC debt in Blend. Blend takes only the live
 * debt from `maxAmount` and refunds the rest.
 */
export async function repayStrangerDebtViaCli(maxAmount: bigint): Promise<string> {
  return strangerPoolSubmit(
    [
      {
        request_type: 5,
        address: deployment().contracts.usdc,
        amount: maxAmount.toString(),
      },
    ],
    `repay up to ${maxAmount} USDC`,
  );
}

export function tprobeContract(): string {
  return stellar([
    "contract",
    "id",
    "asset",
    ...localNetworkArgs(),
    "--asset",
    `TPROBE:${addressFor("perihelion-local-gissuer")}`,
  ])
    .stdout.trim()
    .replace(/^"|"$/g, "");
}

export interface OpenTitleEscrowOptions {
  underwriter?: string;
  recipient?: string;
  shares?: bigint;
  /** Secret key used to approve the escrow allowance; false skips approval. */
  approveSecret?: string | false;
  approveAmount?: bigint;
}

export async function openTitleEscrowViaCli(
  options: OpenTitleEscrowOptions = {},
): Promise<string> {
  const dep = deployment();
  if (!dep.contracts.titleDesk) throw new Error("no TitleDesk in deployment");
  const tprobe = tprobeContract();
  const underwriter =
    options.underwriter ?? addressFor("perihelion-local-underwriter");
  const recipient =
    options.recipient ?? addressFor("perihelion-local-recipient");
  const shares = options.shares ?? 1_000n * ONE;
  const salt = randomBytes(32).toString("hex");
  const opened = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-gissuer",
    "--id",
    dep.contracts.titleDesk,
    "--",
    "open_escrow",
    "--salt",
    salt,
    "--asset",
    tprobe,
    "--cash",
    dep.contracts.usdc,
    "--underwriter",
    underwriter,
    "--recipient",
    recipient,
    "--shares",
    shares.toString(),
  ]);
  const escrow = extractContractId(opened.stdout);
  const approveSecret =
    options.approveSecret === false
      ? false
      : (options.approveSecret ??
        secretForIdentity("perihelion-local-underwriter"));
  if (approveSecret !== false) {
    const liveUntil = latestLedger() + 120_960;
    stellar([
      "contract",
      "invoke",
      ...localNetworkArgs(),
    "--source-account",
      approveSecret,
      "--id",
      tprobe,
      "--",
      "approve",
      "--from",
      underwriter,
      "--spender",
      escrow,
      "--amount",
      (options.approveAmount ?? shares).toString(),
      // stellar-cli 27 names this argument expiration_ledger; later versions use live_until_ledger.
      /^stellar 27\./.test(stellar(["--version"]).stdout)
        ? "--expiration_ledger"
        : "--live_until_ledger",
      String(liveUntil),
    ]);
  }
  return escrow;
}

/** Generate and fund a disposable classic account on the local network. */
export async function newDisposableAccount(): Promise<{
  secret: string;
  address: string;
}> {
  const keypair = Keypair.random();
  const url = `${deployment().friendbotUrl}?addr=${encodeURIComponent(keypair.publicKey())}`;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok || /already|exist/i.test(await response.text())) {
        return { secret: keypair.secret(), address: keypair.publicKey() };
      }
    } catch {
      // The local friendbot can take a moment to answer after startup.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error("local friendbot did not fund the disposable account");
}

export function createTrustlineWithLimit(
  secret: string,
  line: string,
  limit: bigint,
): string {
  const run = stellar([
    "tx",
    "new",
    "change-trust",
    ...localNetworkArgs(),
    "--source-account",
    secret,
    "--line",
    line,
    "--limit",
    limit.toString(),
  ]);
  const hash = extractTxHash(run.output);
  console.log(`[setup tx] trustline ${line} limit ${limit}: ${hash}`);
  return hash;
}

export function authorizeTprobeTrustline(trustor: string): string {
  const issuer = addressFor("perihelion-local-gissuer");
  const asset = `TPROBE:${issuer}`;
  const run = stellar([
    "tx",
    "new",
    "set-trustline-flags",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-gissuer",
    "--trustor",
    trustor,
    "--asset",
    asset,
    "--set-authorize",
  ]);
  const hash = extractTxHash(run.output);
  console.log(`[setup tx] authorize TPROBE trustline for ${trustor}: ${hash}`);
  return hash;
}

export function mintTprobe(to: string, amount: bigint): string {
  const tprobe = tprobeContract();
  const run = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-gissuer",
    "--id",
    tprobe,
    "--",
    "mint",
    "--to",
    to,
    "--amount",
    amount.toString(),
  ]);
  const hash = extractTxHash(run.output);
  console.log(`[setup tx] mint ${amount} TPROBE to ${to}: ${hash}`);
  return hash;
}

export function sellAllTprobe(secret: string, amount: bigint): string {
  const issuer = addressFor("perihelion-local-gissuer");
  const run = stellar([
    "tx",
    "new",
    "manage-sell-offer",
    ...localNetworkArgs(),
    "--source-account",
    secret,
    "--selling",
    `TPROBE:${issuer}`,
    "--buying",
    "native",
    "--amount",
    amount.toString(),
    "--price",
    "1000:1",
  ]);
  const hash = extractTxHash(run.output);
  console.log(`[setup tx] selling offer locking ${amount} TPROBE: ${hash}`);
  return hash;
}

export interface TransactionSigners {
  envelopeHints: string[];
  authEntries: Array<{ address: string; signatureBytes: number }>;
}

/** Inspect the confirmed envelope and auth entries for a submitted transaction. */
export async function transactionSigners(
  hash: string,
): Promise<TransactionSigners> {
  const tx = await server.getTransaction(hash);
  if (tx.status !== "SUCCESS") {
    throw new Error(`transaction ${hash} is ${tx.status}`);
  }
  if (tx.feeBump) throw new Error("fee-bump transactions are not expected");
  const envelope = tx.envelopeXdr;
  if (envelope.switch().name !== "envelopeTypeTx") {
    throw new Error("unexpected transaction envelope type");
  }
  const v1 = envelope.v1();
  const envelopeHints = v1.signatures().map((sig) =>
    Buffer.from(sig.hint()).toString("hex"),
  );
  const op = v1.tx().operations()[0];
  if (!op || op.body().switch().name !== "invokeHostFunction") {
    throw new Error("transaction has no invokeHostFunction operation");
  }
  const invoke = op.body().invokeHostFunctionOp();
  const auth = invoke.auth();
  const bytesIn = (value: xdr.ScVal): number => {
    const kind = value.switch().name;
    if (kind === "scvBytes") return value.bytes().length;
    if (kind === "scvVec") {
      return (value.vec() ?? []).reduce((total, item) => total + bytesIn(item), 0);
    }
    if (kind === "scvMap") {
      return (value.map() ?? []).reduce(
        (total, item) => total + bytesIn(item.key()) + bytesIn(item.val()),
        0,
      );
    }
    return 0;
  };
  const authEntries = auth.map((entry) => {
    const credentials = entry.credentials();
    if (credentials.switch().name !== "sorobanCredentialsAddress") {
      return { address: "", signatureBytes: 0 };
    }
    const addressCredentials = credentials.address();
    const address = Address.fromScAddress(addressCredentials.address()).toString();
    return {
      address,
      signatureBytes: bytesIn(addressCredentials.signature()),
    };
  });
  return { envelopeHints, authEntries };
}

/** Derive the 4-byte signature hint of a classic account. */
export function accountHint(address: string): string {
  return Buffer.from(Keypair.fromPublicKey(address).signatureHint()).toString(
    "hex",
  );
}

export interface StoredTitleAttempt {
  escrow: string;
  verdict: string;
  pull: { tag: string; code?: number };
  probe: { tag: string; code?: number };
  txHash: string;
  ledger: number | null;
  time: number;
  resources?: {
    simulatedWriteBytes: number;
    submittedWriteBytes: number;
    writeMargin: number;
    simulatedResourceFee: string;
    submittedResourceFee: string;
    feeMargin: string;
    simulatedFee: string;
    submittedFee: string;
  };
}

export async function titleAttempts(
  page: Page,
  escrow: string,
): Promise<StoredTitleAttempt[]> {
  return page.evaluate((target) => {
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key?.startsWith("perihelion.v1.titleDeliveries.")) continue;
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const entry = parsed[target];
      if (!entry) continue;
      return (Array.isArray(entry) ? entry : [entry]) as StoredTitleAttempt[];
    }
    return [];
  }, escrow);
}

export interface OnChainResources {
  writeBytes: number;
  resourceFee: string;
  fee: string;
}

/** Read the submitted Soroban resource figures from a confirmed transaction. */
export async function confirmedTransactionResources(
  hash: string,
): Promise<OnChainResources> {
  const tx = await server.getTransaction(hash);
  if (tx.status !== "SUCCESS") {
    throw new Error(`transaction ${hash} is ${tx.status}`);
  }
  const envelope = tx.envelopeXdr;
  if (envelope.switch().name !== "envelopeTypeTx") {
    throw new Error("unexpected transaction envelope type");
  }
  const v1 = envelope.v1();
  const ext = v1.tx().ext();
  if (ext.switch() !== 1) {
    throw new Error("transaction has no Soroban resource data");
  }
  const data = ext.sorobanData();
  return {
    writeBytes: data.resources().writeBytes(),
    resourceFee: data.resourceFee().toString(),
    fee: String(v1.tx().fee()),
  };
}

/** Simulate a read-only contract call that returns an i128. */
export async function viewI128(
  contractId: string,
  fn: string,
  args: string[] = [],
): Promise<bigint> {
  const run = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-admin",
    "--send=no",
    "--id",
    contractId,
    "--",
    fn,
    ...args,
  ]);
  const text = run.stdout.trim().replace(/^"|"$/g, "");
  return BigInt(text);
}

export async function sacBalance(
  contractId: string,
  account: string,
): Promise<bigint> {
  return viewI128(contractId, "balance", ["--id", account]);
}

/** Raw stroops as a plain decimal the app's amount inputs accept. */
export function plainUnits(raw: bigint): string {
  const fraction = (raw % ONE).toString().padStart(7, "0").replace(/0+$/, "");
  return fraction === "" ? (raw / ONE).toString() : `${raw / ONE}.${fraction}`;
}

/**
 * Set the buyer's USDC trustline limit (stroops); with no limit it is reset
 * to the maximum. A limit equal to the balance makes incoming USDC fail.
 */
export async function setBuyerUsdcLimit(limit: bigint | null): Promise<string> {
  const run = stellar([
    "tx",
    "new",
    "change-trust",
    ...localNetworkArgs(),
    "--source",
    IDENTITIES.buyer,
    "--line",
    `USDC:${addressFor("perihelion-local-admin")}`,
    ...(limit === null ? [] : ["--limit", limit.toString()]),
  ]);
  const hash = extractTxHash(run.output);
  console.log(
    `[setup tx] buyer USDC trustline limit ${limit === null ? "max" : limit.toString()}: ${hash}`,
  );
  return hash;
}

/** Sum of the escrow's Blend liabilities (dTokens) across reserves. */
export async function escrowLiabilities(escrow: string): Promise<bigint> {
  const run = stellar([
    "contract",
    "invoke",
    ...localNetworkArgs(),
    "--source",
    "perihelion-local-admin",
    "--send=no",
    "--id",
    deployment().contracts.pool,
    "--",
    "get_positions",
    "--address",
    escrow,
  ]);
  const text = run.stdout;
  const parsed: unknown = JSON.parse(
    text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1),
  );
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`unexpected get_positions response: ${text}`);
  }
  const liabilities = (parsed as { liabilities?: unknown }).liabilities;
  if (typeof liabilities !== "object" || liabilities === null) {
    throw new Error(`get_positions has no liabilities map: ${text}`);
  }
  return Object.values(liabilities).reduce<bigint>(
    (sum, value) => sum + BigInt(String(value)),
    0n,
  );
}
