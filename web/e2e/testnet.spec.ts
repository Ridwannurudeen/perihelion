import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  deploymentForFixture,
  handleRpcFixture,
  type FixtureKind,
} from "./rpc-fixtures";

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

test("testnet unavailable reads and malformed deployment files stay explicit", async ({
  page,
}) => {
  await page.route("**/deployments/testnet.json", (route) =>
    route.fulfill({ status: 404, body: "not found" }),
  );
  await page.goto("/app?network=testnet");
  await expect(page.locator(".state-card-missing")).toContainText(
    "Not deployed yet",
  );

  await page.unroute("**/deployments/testnet.json");
  await page.route("**/deployments/testnet.json", (route) =>
    route.fulfill({ status: 200, body: "{ not json" }),
  );
  await page.reload();
  await expect(page.locator(".state-card-invalid")).toContainText(
    "deployment file needs attention",
  );

  const dep = testnetDeployment();
  await page.unroute("**/deployments/testnet.json");
  await page.route("**/deployments/testnet.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        network: "testnet",
        rpcUrl: "http://127.0.0.1:9/rpc",
        networkPassphrase: "Test SDF Network ; September 2015",
        contracts: {
          pool: dep.contracts.pool,
          cover: dep.contracts.cover,
          note: dep.contracts.note,
          gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
          usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
          oracle: dep.contracts.oracle,
        },
        loans: [],
        titleEscrows: [],
      }),
    }),
  );
  await page.reload();
  await expect(page.getByRole("alert")).toContainText(
    /Testnet is not answering/,
    { timeout: 30_000 },
  );
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("deterministic RPC fixtures exercise the actual app routing and readiness states", async ({
  page,
}) => {
  test.setTimeout(180_000);
  let kind: FixtureKind = "queued";
  await page.route("**/deployments/testnet.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(deploymentForFixture(kind)),
    }),
  );
  await page.route("http://127.0.0.1:9/rpc", async (route) => {
    const body: unknown = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(handleRpcFixture(kind, body)),
    });
  });

  const open = async (next: FixtureKind) => {
    kind = next;
    await page.goto("/app?network=testnet");
    await expect(
      page.locator(".prelaunch-panel h1, .market-strip").first(),
    ).toBeVisible({ timeout: 60_000 });
  };

  await open("queued");
  await expect(page.locator(".prelaunch-panel h1")).toContainText(
    "The four loans have not run yet.",
  );
  await expect(page.locator(".prelaunch-panel")).toContainText(
    "The lending pool and the receipt contract are on Stellar testnet.",
  );
  await expect(page.locator(".prelaunch-ledger")).toContainText(
    /Read from testnet at ledger [\d,]+/,
  );
  await expect(page.locator(".contract-details")).not.toHaveAttribute(
    "open",
    "",
  );
  await page.locator(".contract-details summary").click();
  await expect(page.locator(".deployment-readiness-card")).toContainText(
    "not deployed · needs a new pool",
  );
  await expect(page.locator(".deployment-card")).toBeVisible();
  // Title tab keeps its role selector during the prelaunch state.
  await page.getByRole("button", { name: "Share delivery", exact: true }).click();
  await expect(page.locator(".title-mode")).toBeVisible();
  await expect(page.locator(".title-mode .contract-details .role-strip")).toHaveCount(1);
  await expect(page.locator(".console-jump")).toHaveCount(0);

  await open("unlocked");
  await page.locator(".contract-details summary").click();
  await expect(page.locator(".note-reserve-state")).toContainText(
    "timelock passed",
  );

  await open("applied");
  await page.locator(".contract-details summary").click();
  await expect(page.locator(".testnet-card").filter({ hasText: "NOTE reserve" })).toContainText(
    "applied at index 2",
  );

  await open("partial");
  await page.locator(".contract-details summary").click();
  await expect(page.locator(".deployment-readiness-card")).toContainText(
    "not deployed · needs a new pool",
  );

  await open("operational");
  await expect(page.locator(".market-strip")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(".readiness-strip")).toBeVisible();
  await expect(page.locator(".readiness-strip")).toContainText("Origination");
  await expect(page.locator(".readiness-strip .state-ready")).toContainText(
    "ready",
  );
  await expect(page.locator(".prelaunch-panel")).toHaveCount(0);

  kind = "unavailable";
  await page.goto("/app?network=testnet");
  await expect(page.getByRole("alert")).toContainText(
    /Testnet is not answering/,
    { timeout: 30_000 },
  );
});

test("tracked title escrows load and save under the desk-scoped key wired in App", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const kind: FixtureKind = "operational";
  const fixture = deploymentForFixture(kind);
  const contracts = fixture.contracts as Record<string, string>;
  const cover = contracts.cover ?? "";
  const pool = contracts.pool ?? "";
  const titleDesk = contracts.titleDesk ?? "";
  const market = `testnet.${cover}.${pool}`;
  const titleScope = `${market}.${titleDesk}`;
  const preloaded = "CBS7VFVVGF4MRHEF6FNBUNG6ZARMWRI5FA3BVOL5KPWE3AWMKLCKRLHU";
  const second = "CA7U5XLM5BI2W2NVB7JM2IFGSYRTUKHCRRSYWIJQFAKHDMAXOTDR2PVO";
  const titleKey = `perihelion.v1.trackedTitleEscrows.${titleScope}`;
  const marketKey = `perihelion.v1.trackedTitleEscrows.${market}`;
  await page.addInitScript(
    ({ key, values }) => {
      window.localStorage.setItem(key, JSON.stringify(values));
    },
    { key: titleKey, values: [preloaded] },
  );
  await page.route("**/deployments/testnet.json", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(fixture),
    }),
  );
  await page.route("http://127.0.0.1:9/rpc", async (route) => {
    const body: unknown = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(handleRpcFixture(kind, body)),
    });
  });
  await page.goto("/app?network=testnet");
  await expect(page.locator(".market-strip")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Share delivery", exact: true }).click();
  await expect(page.locator(".title-mode")).toBeVisible();
  await page.locator(".title-mode > .contract-details > summary").click();
  const items = page.locator(".title-escrow-item");
  const itemFor = (escrow: string) =>
    items.filter({
      has: page.locator(`.code-chip[title="${escrow}"]`),
    });
  await expect(itemFor(preloaded)).toBeVisible();

  await page.locator("#track-title-escrow").fill(second);
  await page.getByRole("button", { name: "Track", exact: true }).click();
  await expect(itemFor(second)).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate((key) => {
        const raw = window.localStorage.getItem(key);
        return raw ? (JSON.parse(raw) as unknown[]) : [];
      }, titleKey),
    )
    .toContain(second);
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), marketKey),
  ).toBeNull();
});

test("live testnet read-only preview makes no testnet writes", async ({
  page,
}) => {
  const dep = testnetDeployment();
  const online = await testnetOnline(dep.rpcUrl);
  if (!online && process.env.REQUIRE_LIVE_TESTNET === "1") {
    expect(
      online,
      `live testnet RPC ${dep.rpcUrl} is unreachable and REQUIRE_LIVE_TESTNET=1 is set`,
    ).toBe(true);
  }
  test.skip(
    !online,
    `live testnet RPC ${dep.rpcUrl} is unreachable; live read-only check skipped (set REQUIRE_LIVE_TESTNET=1 to fail instead of skip)`,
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
  // Require an actual chain observation: an error notice must not pass this
  // live read test (failure states are asserted by the separate test above).
  await expect(
    page.locator(".prelaunch-panel, .market-strip").first(),
  ).toBeVisible({ timeout: 90_000 });
  await expect(page.locator(".notice-error")).toHaveCount(0);
  const prelaunch = page.locator(".prelaunch-panel");
  if ((await prelaunch.count()) > 0) {
    await expect(prelaunch.locator("h1")).toHaveText(/\S+/);
    await expect(page.locator(".prelaunch-ledger")).toContainText(
      /Read from testnet at ledger [\d,]+/,
    );
    await expect(page.locator(".contract-details")).toBeVisible();
    await expect(page.locator(".role-console")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /Open loan|Settle loan|Repay loan/i }),
    ).toHaveCount(0);
  } else {
    await expect(page.locator(".market-strip")).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.locator(".readiness-strip")).toBeVisible();
  }
  // Exercise both tabs in the live read-only check.
  await page.getByRole("button", { name: "Share delivery", exact: true }).click();
  await expect(page.locator(".title-mode")).toBeVisible();
  await expect(page.locator(".title-mode .contract-details .role-strip")).toHaveCount(1);
  await page.getByRole("button", { name: "Covered loans", exact: true }).click();
  await expect(
    page.locator(".prelaunch-panel, .market-strip").first(),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(".contract-details")).toContainText(
    "deployments/testnet.json",
  );
  expect(rpcMethods.filter((method) => method === "sendTransaction")).toEqual(
    [],
  );
  expect(horizonPosts).toEqual([]);
  expect(pageErrors).toEqual([]);
});
