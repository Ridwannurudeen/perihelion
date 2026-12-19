import { expect, test } from "@playwright/test";
import {
  IDENTITIES,
  ONE,
  addressFor,
  assertConfirmedLocalTx,
  clickAndWaitReceipt,
  deployment,
  expectRejected,
  fillAuctionViaCli,
  formatUnitsLikeApp,
  openCoveredLoanViaUi,
  openLocalApp,
  openLoanViaUi,
  openTitleEscrowViaCli,
  repayStrangerDebtViaCli,
  sacBalance,
  seedLocalSigners,
  selectLoan,
  setOraclePrice,
  shorten,
  startAuction,
  switchRole,
  tprobeContract,
  trackedLoans,
  viewI128,
  waitForAuctionWindow,
} from "./helpers";

test("local reads, covered-loan happy path, cancel and GATED mint", async ({
  page,
}) => {
  test.setTimeout(600_000);
  const dep = deployment();
  await seedLocalSigners(page);
  await setOraclePrice(ONE);
  await openLocalApp(page);

  await test.step("reads the local deployment honestly", async () => {
    await page
      .locator(".network-switch-btn")
      .filter({ hasText: "Testnet" })
      .click();
    await expect(page.locator(".state-card-missing")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator(".state-card-missing")).toContainText(
      "deployments/testnet.json",
    );
    await page
      .locator(".network-switch-btn")
      .filter({ hasText: "Local" })
      .click();
    await expect(page.locator(".deployment-card")).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.locator(".market-strip")).toBeVisible();
    await expect(page.locator(".header-status .network-pill")).toHaveText(
      /Local network/,
    );
    await expect(page.locator(".network-switch-btn.active")).toHaveText(
      "Local",
    );
    await expect(page.locator(".deployment-card")).toContainText(
      "deployments/local.json",
    );
    await expect(page.locator(".deployment-card")).toContainText(dep.rpcUrl);
    await expect(page.locator(".deployment-card")).toContainText(
      dep.networkPassphrase,
    );
    await expect(
      page.locator('.deployment-card a[href*="stellar.expert"]'),
    ).toHaveCount(0);
    const pooledNotes = await viewI128(dep.contracts.cover, "pooled_notes");
    const pooledGated = await viewI128(dep.contracts.cover, "pooled_gated");
    await expect(page.locator(".market-metric").nth(0)).toContainText(
      formatUnitsLikeApp(pooledNotes),
    );
    await expect(page.locator(".market-metric").nth(1)).toContainText(
      formatUnitsLikeApp(pooledGated),
    );
    if (pooledNotes === 0n) {
      await expect(page.locator(".market-metric").nth(2)).toContainText(
        "No pool yet",
      );
    }
    await expect(page.locator(".signer-balances")).toContainText(
      /\d{1,3}(,\d{3})*\.\d{2}/,
    );
    await page.getByRole("button", { name: "Fund XLM" }).click();
    await expect(page.locator(".signer-desk .notice")).toContainText(
      /funded this account with Local network XLM|already funded on Local network/i,
    );
    await switchRole(page, "issuer");
    await expect(
      page.locator(".action-card").filter({ hasText: "On-chain GATED admin" }),
    ).toContainText(shorten(dep.issuer ?? "", 8, 6));
    await expect(
      page.locator(".action-card").filter({ hasText: "Cover on GATED" }),
    ).toContainText("Authorized");
  });

  const buyerGatedBefore = await sacBalance(
    dep.contracts.gated,
    addressFor(IDENTITIES.buyer),
  );
  const buyerUsdcBefore = await sacBalance(
    dep.contracts.usdc,
    addressFor(IDENTITIES.buyer),
  );
  const borrowerGatedBefore = await sacBalance(
    dep.contracts.gated,
    addressFor(IDENTITIES.borrower),
  );

  const escrow = await openCoveredLoanViaUi(page, "1000");

  await test.step("borrower repays and buyer claim after repay (happy path)", async () => {
    await expect(page.locator(".loan-detail-stamps")).toContainText("Open");
    await page.getByRole("button", { name: /Use debt \+ 0\.1%/ }).click();
    const repayReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Repay loan", exact: true }).click(),
      (action) => action === "Repay loan",
    );
    await assertConfirmedLocalTx(repayReceipt);
    await expect(page.locator(".loan-detail-stamps")).toContainText("Settled");
    await expect(
      page.locator(".role-console .receipt .tx-local-badge"),
    ).toHaveText("local network");
    await expect(
      page.locator(".role-console .receipt .tx-link-local code"),
    ).toHaveText(repayReceipt.txHash ?? "");
    await expect
      .poll(async () =>
        (
          await sacBalance(dep.contracts.gated, addressFor(IDENTITIES.borrower))
        ).toString(),
      )
      .toBe(borrowerGatedBefore.toString());
    await expect
      .poll(async () =>
        (
          await sacBalance(dep.contracts.usdc, addressFor(IDENTITIES.buyer))
        ).toString(),
      )
      .toBe(buyerUsdcBefore.toString());

    await switchRole(page, "buyer");
    await selectLoan(page, escrow);
    const claimReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Claim collateral & cash" }).click(),
      (action) => action === "Claim escrow",
    );
    // Repay already returned the reserve to the buyer and the GATED excess to
    // the borrower, so there is nothing left for claim; a successful claim is
    // exercised after settle in the liquidation flow.
    expectRejected(claimReceipt, "EscrowError.NothingToClaim (#4)");
    await expect
      .poll(async () =>
        (
          await sacBalance(dep.contracts.gated, addressFor(IDENTITIES.buyer))
        ).toString(),
      )
      .toBe(buyerGatedBefore.toString());
  });

  await test.step("buyer cancels a funded escrow and recovers the reserve", async () => {
    await switchRole(page, "buyer");
    const usdcBefore = await sacBalance(
      dep.contracts.usdc,
      addressFor(IDENTITIES.buyer),
    );
    const cancelEscrow = await openLoanViaUi(page, "500");
    const cancelReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Cancel & recover reserve" }).click(),
      (action) => action === "Cancel funded escrow",
    );
    await assertConfirmedLocalTx(cancelReceipt);
    await expect(page.locator(".loan-detail-stamps")).toContainText("Settled");
    await expect
      .poll(async () =>
        (
          await sacBalance(dep.contracts.usdc, addressFor(IDENTITIES.buyer))
        ).toString(),
      )
      .toBe(usdcBefore.toString());
    await expect((await trackedLoans(page)).includes(cancelEscrow)).toBe(true);
  });

  await test.step("issuer mints GATED to an authorized account", async () => {
    await switchRole(page, "issuer");
    const borrower = addressFor(IDENTITIES.borrower);
    const before = await sacBalance(dep.contracts.gated, borrower);
    await page.locator("#mint-target").fill(borrower);
    await page.locator("#mint-amount").fill("5");
    const receipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Mint GATED", exact: true }).click(),
      (action) => action === "Mint GATED",
    );
    await assertConfirmedLocalTx(receipt);
    await expect
      .poll(async () =>
        (await sacBalance(dep.contracts.gated, borrower)).toString(),
      )
      .toBe((before + 5n * ONE).toString());
  });
});

test("stranger attacks, liquidation settle redeem and title deliver on local network", async ({
  page,
}) => {
  test.setTimeout(900_000);
  const dep = deployment();
  await seedLocalSigners(page);
  await setOraclePrice(ONE);
  await openLocalApp(page);

  const loanA = await openCoveredLoanViaUi(page, "1000");
  const loanB = await openCoveredLoanViaUi(page, "1000");
  expect(loanA).not.toBe(loanB);
  let loanBAuctionHash = "";
  await selectLoan(page, loanB);

  await test.step("stranger attacks are rejected with chain errors", async () => {
    await switchRole(page, "stranger");
    await expect(page.locator(".signer-balances")).toContainText(
      /\d{1,3}(,\d{3})*\.\d{2}/,
    );

    const registerReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page
          .getByRole("button", { name: "Try to register as redeemer" })
          .click(),
      (action) => action === "Take GATED · register",
    );
    expectRejected(registerReceipt, "CoverError.NotAuthorized (#7)");

    const redeemReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page
          .getByRole("button", { name: "Try to redeem", exact: true })
          .click(),
      (action) => action === "Redeem against open loan",
    );
    expectRejected(redeemReceipt, "CoverError.ExceedsOutstanding (#6)");

    const borrowReceipt = await clickAndWaitReceipt(
      page,
      () => page.getByRole("button", { name: "Try to borrow NOTE" }).click(),
      (action) => action === "Borrow NOTE",
    );
    expectRejected(borrowReceipt, "PoolError.InvalidUtilRate (#1207)");
  });

  await test.step("liquidation, outsider fill, settle and redeem", async () => {
    const priceTx = await setOraclePrice(9_000_000n);
    expect(priceTx).toMatch(/^[0-9a-f]{64}$/);
    const auctionTx = await startAuction(loanA);
    expect(auctionTx).toMatch(/^[0-9a-f]{64}$/);
    loanBAuctionHash = await startAuction(loanB);
    expect(loanBAuctionHash).toMatch(/^[0-9a-f]{64}$/);
    await waitForAuctionWindow(loanA);
    // Oracle prices are valid for 24h on-chain; refreshing keeps the fill
    // simulation well inside the mock oracle's 300s resolution window.
    const refreshedPriceTx = await setOraclePrice(9_000_000n);
    expect(refreshedPriceTx).toMatch(/^[0-9a-f]{64}$/);

    await selectLoan(page, loanA);
    await page.locator(".btn-header").click();
    await expect(page.locator(".loan-detail .auction-live")).toBeVisible({
      timeout: 30_000,
    });

    await switchRole(page, "liquidator");
    await expect(page.locator(".signer-balances")).toContainText(
      /\d{1,3}(,\d{3})*\.\d{2}/,
    );
    const fillReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Fill auction", exact: true }).click(),
      (action) => action === "Fill liquidation auction",
    );
    await assertConfirmedLocalTx(fillReceipt);

    await expect(
      page.getByRole("button", { name: /^Repay .* USDC$/ }),
    ).toBeEnabled({ timeout: 30_000 });
    const repayBlendReceipt = await clickAndWaitReceipt(
      page,
      () => page.getByRole("button", { name: /^Repay .* USDC$/ }).click(),
      (action) => action === "Repay Blend USDC debt",
    );
    await assertConfirmedLocalTx(repayBlendReceipt);

    const liquidator = addressFor(IDENTITIES.liquidator);
    await switchRole(page, "issuer");
    await page.locator(".chip-btn").filter({ hasText: "Outsider" }).click();
    await expect(page.locator("#gated-custom")).toHaveValue(liquidator);
    const authorizeReceipt = await clickAndWaitReceipt(
      page,
      () => page.getByRole("button", { name: "Authorize address" }).click(),
      (action) => action === "Authorize on GATED",
    );
    await assertConfirmedLocalTx(authorizeReceipt);

    await switchRole(page, "liquidator");
    await selectLoan(page, loanA);
    await expect(page.locator("#register-holder")).toHaveValue(liquidator);
    const registerReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page
          .getByRole("button", { name: "Register redeemer", exact: true })
          .click(),
      (action) => action === "Register redeemer",
    );
    await assertConfirmedLocalTx(registerReceipt);

    await expect(
      page.getByRole("button", { name: /^Withdraw .* NOTE$/ }),
    ).toBeEnabled({ timeout: 30_000 });
    const noteBefore = await sacBalance(dep.contracts.note, liquidator);
    const withdrawReceipt = await clickAndWaitReceipt(
      page,
      () => page.getByRole("button", { name: /^Withdraw .* NOTE$/ }).click(),
      (action) => action === "Withdraw seized NOTE",
    );
    await assertConfirmedLocalTx(withdrawReceipt);
    await expect
      .poll(async () =>
        (await sacBalance(dep.contracts.note, liquidator)).toString(),
      )
      .not.toBe(noteBefore.toString());
    const noteAfter = await sacBalance(dep.contracts.note, liquidator);
    const noteWithdrawn = noteAfter - noteBefore;
    expect(noteWithdrawn).toBeGreaterThan(0n);
    expect(noteWithdrawn).toBeLessThanOrEqual(1_000n * ONE);

    const pooledNotesBefore = await viewI128(
      dep.contracts.cover,
      "pooled_notes",
    );
    await switchRole(page, "borrower");
    await selectLoan(page, loanA);
    const settleReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Settle loan", exact: true }).click(),
      (action) => action === "Settle loan",
    );
    await assertConfirmedLocalTx(settleReceipt);
    await expect(page.locator(".loan-detail-stamps")).toContainText("Settled");
    // Settle pools loan A's orphaned NOTE (the NOTE the outsider seized).
    const pooledNotes = await viewI128(dep.contracts.cover, "pooled_notes");
    const pooledGated = await viewI128(dep.contracts.cover, "pooled_gated");
    expect(pooledNotes).toBe(pooledNotesBefore + noteWithdrawn);
    await expect
      .poll(async () => page.locator(".market-metric").nth(0).innerText(), {
        timeout: 30_000,
      })
      .toContain(formatUnitsLikeApp(pooledNotes));
    await expect(page.locator(".market-metric").nth(1)).toContainText(
      formatUnitsLikeApp(pooledGated),
    );

    await switchRole(page, "liquidator");
    await selectLoan(page, loanA);
    const gatedBefore = await sacBalance(dep.contracts.gated, liquidator);
    await page.locator("#redeem-holder").fill(liquidator);
    await page.getByRole("button", { name: /Use wallet NOTE/ }).click();
    await expect(page.locator("#redeem-amount")).not.toHaveValue("");
    const redeemReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Redeem NOTE", exact: true }).click(),
      (action) => action === "Redeem from shared pool",
    );
    await assertConfirmedLocalTx(redeemReceipt);
    await expect
      .poll(async () =>
        (await sacBalance(dep.contracts.gated, liquidator)).toString(),
      )
      .toBe((gatedBefore + (noteAfter * pooledGated) / pooledNotes).toString());

    const buyerGatedBefore = await sacBalance(
      dep.contracts.gated,
      addressFor(IDENTITIES.buyer),
    );
    await switchRole(page, "buyer");
    await selectLoan(page, loanA);
    const claimReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Claim collateral & cash" }).click(),
      (action) => action === "Claim escrow",
    );
    await assertConfirmedLocalTx(claimReceipt);
    await expect
      .poll(async () =>
        (
          await sacBalance(dep.contracts.gated, addressFor(IDENTITIES.buyer))
        ).toString(),
      )
      .toBe((buyerGatedBefore + (1_000n * ONE - noteWithdrawn)).toString());
  });

  await test.step("stranger cannot withdraw seized NOTE from Blend", async () => {
    expect(loanBAuctionHash).toMatch(/^[0-9a-f]{64}$/);
    await waitForAuctionWindow(loanB);
    const refreshedLoanBPriceTx = await setOraclePrice(9_000_000n);
    expect(refreshedLoanBPriceTx).toMatch(/^[0-9a-f]{64}$/);
    const fillTx = await fillAuctionViaCli(loanB, 100);
    expect(fillTx).toMatch(/^[0-9a-f]{64}$/);
    // Clear the USDC debt that came with the fill so Blend's health check
    // passes and the withdraw reaches NOTE's registered-holder guard.
    const repayTx = await repayStrangerDebtViaCli(10_000n * ONE);
    expect(repayTx).toMatch(/^[0-9a-f]{64}$/);

    await selectLoan(page, loanB);
    await page.locator(".btn-header").click();
    await switchRole(page, "stranger");
    const withdrawButton = page.getByRole("button", {
      name: "Try to withdraw seized NOTE from Blend",
    });
    await expect(withdrawButton).toBeEnabled({ timeout: 30_000 });
    const receipt = await clickAndWaitReceipt(
      page,
      () => withdrawButton.click(),
      (action) => action === "Take GATED · withdraw",
    );
    expectRejected(receipt, "NoteError.NotAllowed (#1)");
  });

  await test.step("TitleDesk.deliver happy path", async () => {
    const titleEscrow = await openTitleEscrowViaCli();
    const recipient = addressFor("tidelock-local-recipient");
    const tprobe = tprobeContract();
    const before = await sacBalance(tprobe, recipient);

    await page.getByRole("button", { name: "Title mode", exact: true }).click();
    await expect(page.locator(".title-mode")).toBeVisible();
    await switchRole(page, "issuer");
    await page.locator("#track-title-escrow").fill(titleEscrow);
    await page.getByRole("button", { name: "Track", exact: true }).click();
    const item = page
      .locator(".title-escrow-item")
      .filter({ hasText: shorten(titleEscrow, 8, 6) });
    await expect(item).toBeVisible();
    const receipt = await clickAndWaitReceipt(
      page,
      () => item.getByRole("button", { name: "Deliver shares" }).click(),
      (action) => action.startsWith("TitleDesk.deliver"),
    );
    await assertConfirmedLocalTx(receipt);
    await expect(item.locator(".verdict-stamp")).toHaveText("Delivered");
    await expect(item.locator(".verdict-outcomes")).toHaveText(
      "pull Ok · probe Not run",
    );
    await expect(item.locator(".tx-local-badge")).toHaveText("local network");
    await expect
      .poll(async () => (await sacBalance(tprobe, recipient)).toString())
      .toBe((before + 1_000n * ONE).toString());
  });

  await setOraclePrice(ONE);
});
