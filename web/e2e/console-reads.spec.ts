/** What /app asks the network for before a visitor can choose a role. */
import { expect, test, type Page } from "@playwright/test";
import { deploymentForFixture, handleRpcFixture, type FixtureKind } from "./rpc-fixtures";

const LOAN = "CADQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQP5KR";

interface RpcCall {
  method: string;
  params?: { keys?: string[] };
}

async function openConsole(
  page: Page,
  hold?: (call: RpcCall) => Promise<void>,
  kind: () => FixtureKind = () => "operational",
) {
  const calls: RpcCall[] = [];
  await page.route("**/deployments/testnet.json", (route) =>
    route.fulfill({
      json: { ...deploymentForFixture("operational"), loans: [{ escrow: LOAN, label: "One loan" }] },
    }),
  );
  await page.route("http://127.0.0.1:9/rpc", async (route) => {
    const call = route.request().postDataJSON() as RpcCall;
    calls.push(call);
    await hold?.(call);
    await route.fulfill({ json: handleRpcFixture(kind(), call) });
  });
  await page.goto("/app?network=testnet");
  return calls;
}

test("the console never downloads a whole ledger to learn its number and time", async ({ page }) => {
  const calls = await openConsole(page);
  await expect(page.locator("#role-console")).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
  const methods = calls.map((call) => call.method);
  expect(methods).toContain("getHealth");
  expect(methods).not.toContain("getLatestLedger");
  expect(methods).not.toContain("getLedgers");
});

test("a market with loans shows them and the roles without waiting for the contract overview", async ({
  page,
}) => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  // Only the overview asks for all the market's contracts in one read. The
  // development build starts reading twice and shows the second.
  let overviews = 0;
  await openConsole(page, async ({ params }) => {
    if ((params?.keys?.length ?? 0) > 3 && ++overviews > 1) await held;
  });
  await expect(page.locator("#role-console")).toBeVisible();
  expect(overviews).toBe(2);
  answer();
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
  await expect(page.locator("#role-console")).toBeVisible();
});

test("a late overview that finds the contracts gone takes the loans and the roles away", async ({
  page,
}) => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let overviews = 0;
  let gone = false;
  await openConsole(
    page,
    async ({ params }) => {
      if ((params?.keys?.length ?? 0) > 3 && ++overviews > 1) await held;
    },
    () => (gone ? "queued" : "operational"),
  );
  await expect(page.locator("#role-console")).toBeVisible();
  gone = true;
  answer();
  await expect(page.locator("#role-console")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
});
