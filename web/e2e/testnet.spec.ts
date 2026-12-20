import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

interface TestnetDeployment {
  rpcUrl: string;
  contracts: {
    pool: string;
    oracle: string;
    note: string;
    cover: string;
    governor: string;
    titleDesk?: string;
  };
  noteReserve?: {
    queuedLedger?: number;
    queueTx?: string;
    unlockAt?: string;
  };
}

function testnetDeployment(): TestnetDeployment {
  const file = path.resolve(process.cwd(), "../deployments/testnet.json");
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("deployments/testnet.json is not an object");
  }
  return parsed as TestnetDeployment;
}

async function testnetOnline(rpcUrl: string): Promise<boolean> {
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getHealth",
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return false;
    const result = (body as { result?: unknown }).result;
    return (
      typeof result === "object" &&
      result !== null &&
      (result as { status?: unknown }).status === "healthy"
    );
  } catch {
    return false;
  }
}

test("testnet read-only preview shows the queued reserve and makes no testnet writes", async ({
  page,
}) => {
  const dep = testnetDeployment();
  test.skip(
    !(await testnetOnline(dep.rpcUrl)),
    `testnet RPC ${dep.rpcUrl} is unreachable; skipping read-only testnet test`,
  );

  const rpcMethods: string[] = [];
  const horizonPosts: string[] = [];
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("horizon")) {
      horizonPosts.push(request.url());
    }
    try {
      const body: unknown = request.postDataJSON();
      if (
        typeof body === "object" &&
        body !== null &&
        typeof (body as { method?: unknown }).method === "string"
      ) {
        rpcMethods.push((body as { method: string }).method);
      }
    } catch {
      // Non-JSON requests (assets, HTML) are not RPC calls.
    }
  });

  await page.goto("/app?network=testnet");
  await expect(page.locator(".prelaunch-hero")).toBeVisible({
    timeout: 90_000,
  });
  await expect(page.locator(".prelaunch-hero h1")).toHaveText(
    /Market opens after the 26 Dec reserve unlock/i,
  );
  await expect(page.locator(".prelaunch-facts")).toContainText(
    /Read only · no transactions/i,
  );
  await expect(page.locator(".prelaunch-deploy-list")).toContainText(
    /Cover[\s\S]*waiting · after 26 Dec unlock/i,
  );
  await expect(page.locator(".prelaunch-deploy-list")).toContainText(
    /Governor[\s\S]*waiting · after 26 Dec unlock/i,
  );

  await test.step("pool status and reserves are read from chain", async () => {
    const card = page.locator(
      '.testnet-card[aria-label="Pool status and reserves"]',
    );
    await expect(card).toContainText(/admin active/i);
    await expect(card).toContainText(dep.contracts.pool);
    const reserves = card.locator(".testnet-reserve-item");
    await expect(reserves.nth(0)).toContainText("USDC");
    await expect(reserves.nth(0)).toContainText("index 0");
    await expect(reserves.nth(1)).toContainText("GATED");
    await expect(reserves.nth(1)).toContainText("index 1");
  });

  await test.step("NOTE metadata is read from the deployed token", async () => {
    const card = page.locator('.testnet-card[aria-label="NOTE token metadata"]');
    await expect(card).toContainText(dep.contracts.note);
    await expect(card.locator(".note-meta-name")).toHaveText("Note");
    await expect(card.locator(".note-meta-symbol")).toHaveText("NOTE");
    await expect(card.locator(".note-meta-decimals")).toHaveText("7");
  });

  await test.step("NOTE reserve queued state and unlock countdown are shown", async () => {
    const card = page.locator(
      '.testnet-card[aria-label="NOTE reserve queued state"]',
    );
    await expect(card.locator(".note-reserve-state")).toContainText(
      /queued · waiting for timelock/i,
    );
    await expect(card.locator(".unlock-countdown")).toContainText(
      /in \d+d( \d+h)?/,
    );
    await expect(card).toContainText("26 Dec 2026 · 13:47 UTC");
    await expect(card).toContainText("l_factor 0%");
    await expect(card).toContainText("max 0.00001%");
    if (dep.noteReserve?.queuedLedger) {
      await expect(card).toContainText(
        dep.noteReserve.queuedLedger.toLocaleString("en-US"),
      );
    }
    if (dep.noteReserve?.queueTx) {
      await expect(
        card.locator(`a[href*="${dep.noteReserve.queueTx}"]`),
      ).toBeVisible();
    }
  });

  await test.step("oracle prices are shown for its listed assets", async () => {
    const card = page.locator('.testnet-card[aria-label="Oracle prices"]');
    await expect(card).toContainText("Base USD");
    await expect(card).toContainText(dep.contracts.oracle);
    const prices = card.locator(".oracle-price-item");
    await expect(prices).toHaveCount(2);
    await expect(prices.nth(0)).toContainText("USDC");
    await expect(prices.nth(1)).toContainText("GATED");
    await expect(prices.nth(0).locator(".oracle-price")).toContainText(
      /\d+\.\d{2} USD/,
    );
  });

  await test.step("the page is read-only and sends no testnet transactions", async () => {
    await expect(page.locator(".deployment-card")).toContainText(
      "deployments/testnet.json",
    );
    await expect(page.locator(".role-console")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /Open loan|Settle loan|Repay loan/i }),
    ).toHaveCount(0);
    expect(rpcMethods.filter((method) => method === "sendTransaction")).toEqual(
      [],
    );
    expect(horizonPosts).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
