import { expect, test } from "@playwright/test";
import {
  IDENTITIES,
  ONE,
  accountHint,
  addressFor,
  assertConfirmedLocalTx,
  authorizeEscrowViaUi,
  authorizeTprobeTrustline,
  clickAndWaitReceipt,
  confirmedTransactionResources,
  createTrustlineWithLimit,
  deployment,
  escrowLiabilities,
  expectRejected,
  fillAuctionViaCli,
  formatUnitsLikeApp,
  mintTprobe,
  newDisposableAccount,
  openCoveredLoanViaUi,
  openLocalApp,
  openLoanViaUi,
  openTitleEscrowViaCli,
  plainUnits,
  repayStrangerDebtViaCli,
  sacBalance,
  secretFor,
  seedLocalSigners,
  selectLoan,
  sellAllTprobe,
  setBuyerUsdcLimit,
  setOraclePrice,
  shorten,
  startAuction,
  storedRoleSecret,
  switchRole,
  createTrustlines,
  titleAttempts,
  transactionSigners,
  transferUsdcFromWhale,
  tprobeContract,
  trackedLoans,
  viewI128,
  waitForAuctionWindow,
  type ReceiptRecord,
  type StoredTitleAttempt,
} from "./helpers";

async function expectTitleResources(
  attempt: StoredTitleAttempt | undefined,
  receipt: ReceiptRecord,
): Promise<void> {
  if (!attempt?.resources) {
    throw new Error(
      `no resource measurement stored for ${attempt?.verdict ?? "attempt"}`,
    );
  }
  const resources = attempt.resources;
  expect(resources.writeMargin).toBe(4096);
  expect(resources.feeMargin).toBe("1000000");
  expect(resources.submittedWriteBytes).toBe(
    resources.simulatedWriteBytes + resources.writeMargin,
  );
  expect(resources.submittedResourceFee).toBe(
    (BigInt(resources.simulatedResourceFee) + BigInt(resources.feeMargin)).toString(),
  );
  expect(BigInt(resources.submittedFee)).toBeGreaterThanOrEqual(
    BigInt(resources.simulatedFee) + BigInt(resources.feeMargin),
  );
  expect(BigInt(resources.submittedFee)).toBeGreaterThanOrEqual(
    BigInt(resources.submittedResourceFee),
  );
  const chain = await confirmedTransactionResources(receipt.txHash as string);
  expect(chain.writeBytes).toBe(resources.submittedWriteBytes);
  expect(chain.resourceFee).toBe(resources.submittedResourceFee);
  expect(BigInt(chain.fee)).toBe(BigInt(resources.submittedFee));
  expect(chain.writeBytes).toBe(resources.simulatedWriteBytes + 4096);
  expect(chain.resourceFee).toBe(
    (BigInt(resources.simulatedResourceFee) + 1_000_000n).toString(),
  );
}

test("local reads, covered-loan happy path, cancel and GATED mint", async ({
  page,
}) => {
  test.setTimeout(600_000);
  const dep = deployment();
  await seedLocalSigners(page);
  await setOraclePrice(ONE);
  await openLocalApp(page);

  await test.step("reads the local deployment honestly", async () => {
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
      await expect(page.locator(".market-metric").nth(3)).toContainText(
        "No pool yet",
      );
    } else {
      await expect(page.locator(".market-metric").nth(3)).toContainText(
        formatUnitsLikeApp(pooledGated),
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

  await test.step("repay holds the buyer's reserve when it cannot be sent, claim pays it", async () => {
    await expect(page.locator(".loan-detail-stamps")).toContainText("Open");
    const buyer = addressFor(IDENTITIES.buyer);
    const reserve = 1_000n * ONE;
    // The buyer's USDC trustline is capped at its current balance, so the
    // escrow's reserve transfer back to the buyer fails inside repay.
    const buyerUsdcFunded = await sacBalance(dep.contracts.usdc, buyer);
    expect(buyerUsdcFunded).toBe(buyerUsdcBefore - reserve);
    try {
      await setBuyerUsdcLimit(buyerUsdcFunded);
      await page.getByRole("button", { name: /Use debt \+ 0\.1%/ }).click();
      const repayReceipt = await clickAndWaitReceipt(
        page,
        () =>
          page.getByRole("button", { name: "Repay loan", exact: true }).click(),
        (action) => action === "Repay loan",
      );
      await assertConfirmedLocalTx(repayReceipt);
      expect(repayReceipt.summary).toContain("cash_held");
      expect(repayReceipt.summary).toContain(formatUnitsLikeApp(reserve));
      await expect(page.locator(".loan-detail-stamps")).toContainText(
        "Settled",
      );
      await expect(
        page.locator(".role-console .receipt .tx-local-badge"),
      ).toHaveText("local network");
      await expect(
        page.locator(".role-console .receipt .tx-link-local code"),
      ).toHaveText(repayReceipt.txHash ?? "");
      expect(await sacBalance(dep.contracts.usdc, escrow)).toBe(reserve);
      expect(await sacBalance(dep.contracts.usdc, buyer)).toBe(buyerUsdcFunded);
      await expect
        .poll(async () =>
          (
            await sacBalance(
              dep.contracts.gated,
              addressFor(IDENTITIES.borrower),
            )
          ).toString(),
        )
        .toBe(borrowerGatedBefore.toString());
      await expect(page.locator(".loan-detail")).toContainText(
        "USDC the buyer can still claim",
        { timeout: 30_000 },
      );
      const activity = page.locator(".recent-activity");
      const cashHeldRow = activity
        .locator(".activity-item")
        .filter({ hasText: "cash_held" });
      await expect(cashHeldRow).toBeVisible({ timeout: 30_000 });
      await expect(cashHeldRow).toContainText("USDC cash held for buyer");
      await expect(cashHeldRow).toContainText(formatUnitsLikeApp(reserve));
      await expect(cashHeldRow.locator(".tx-link-local code")).toHaveText(
        repayReceipt.txHash ?? "",
      );
      await expect(cashHeldRow).toContainText(
        `ledger ${(repayReceipt.ledger ?? 0).toLocaleString("en-US")}`,
      );
    } finally {
      await setBuyerUsdcLimit(null);
    }

    await switchRole(page, "buyer");
    await selectLoan(page, escrow);
    await expect(page.locator(".held-cash")).toContainText(
      formatUnitsLikeApp(reserve),
    );
    const claimReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Claim collateral & cash" }).click(),
      (action) => action === "Claim escrow",
    );
    await assertConfirmedLocalTx(claimReceipt);
    await expect
      .poll(async () =>
        (await sacBalance(dep.contracts.usdc, buyer)).toString(),
      )
      .toBe((buyerUsdcFunded + reserve).toString());
    expect(await sacBalance(dep.contracts.usdc, escrow)).toBe(0n);
    await expect
      .poll(async () =>
        (await sacBalance(dep.contracts.gated, buyer)).toString(),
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

  await test.step("borrower withdraws held GATED after the issuer reauthorizes the escrow", async () => {
    const borrower = addressFor(IDENTITIES.borrower);
    const before = await sacBalance(dep.contracts.gated, borrower);
    const heldEscrow = await openCoveredLoanViaUi(page);
    await switchRole(page, "issuer");
    const revoke = await clickAndWaitReceipt(
      page,
      () => page.getByRole("button", { name: "Revoke escrow", exact: true }).click(),
      (action) => action === "Revoke on GATED",
    );
    await assertConfirmedLocalTx(revoke);
    await switchRole(page, "borrower");
    const maxRepay = page.locator("#repay-max");
    await maxRepay.fill("900");
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeVisible();
    await expect(maxRepay).toHaveValue("900");
    const repay = await clickAndWaitReceipt(
      page,
      () => page.getByRole("button", { name: "Repay loan", exact: true }).click(),
      (action) => action === "Repay loan",
    );
    await assertConfirmedLocalTx(repay);

    const withdraw = page.getByRole("button", { name: "Withdraw GATED", exact: true });
    const card = page.locator(".action-card").filter({ has: withdraw });
    await expect(card).toContainText("1,000.00 GATED");
    await expect(card).toContainText("issuer must authorize this escrow");
    await expect(withdraw).toBeDisabled();
    await expect(page.locator(".loan-detail")).toContainText("buyer can claim 0.00");
    expect(await sacBalance(dep.contracts.gated, borrower)).toBe(before - 1_000n * ONE);
    const activity = page.locator(".recent-activity");
    await expect(activity.locator(".activity-item").filter({ hasText: "borrower_gated_held" }))
      .toContainText("GATED held for borrower");

    await authorizeEscrowViaUi(page, heldEscrow);
    await switchRole(page, "borrower");
    const receipt = await clickAndWaitReceipt(
      page,
      () => withdraw.click(),
      (action) => action === "Withdraw GATED",
    );
    await assertConfirmedLocalTx(receipt);
    expect(await sacBalance(dep.contracts.gated, borrower)).toBe(before);
    await expect(withdraw).toHaveCount(0);
    await expect(activity.locator(".activity-item").filter({ hasText: "gated_withdrawn" }))
      .toContainText("GATED withdrawn");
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

test("stranger attacks, liquidation settle, two-step redeem, sync, cover-fill settle and title deliver on local network", async ({
  page,
}) => {
  test.setTimeout(900_000);
  const dep = deployment();
  await seedLocalSigners(page);
  await setOraclePrice(ONE);
  await openLocalApp(page);

  const loanA = await openCoveredLoanViaUi(page, "1000");
  const loanB = await openCoveredLoanViaUi(page, "1000");
  const loanC = await openCoveredLoanViaUi(page, "1000");
  expect(new Set([loanA, loanB, loanC]).size).toBe(3);
  let loanBAuctionHash = "";
  let loanCAuctionHash = "";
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
          .getByRole("button", {
            name: "Try to request redemption",
            exact: true,
          })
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

  await test.step("liquidation, outsider fill, settle and two-step redeem request", async () => {
    const priceTx = await setOraclePrice(9_000_000n);
    expect(priceTx).toMatch(/^[0-9a-f]{64}$/);
    const auctionTx = await startAuction(loanA);
    expect(auctionTx).toMatch(/^[0-9a-f]{64}$/);
    loanBAuctionHash = await startAuction(loanB);
    expect(loanBAuctionHash).toMatch(/^[0-9a-f]{64}$/);
    loanCAuctionHash = await startAuction(loanC);
    expect(loanCAuctionHash).toMatch(/^[0-9a-f]{64}$/);
    await waitForAuctionWindow(loanA);
    // Oracle prices are valid for 24h on-chain; refreshing keeps the fill
    // simulation well inside the mock oracle's 300s resolution window.
    const refreshedPriceTx = await setOraclePrice(9_000_000n);
    expect(refreshedPriceTx).toMatch(/^[0-9a-f]{64}$/);

    await selectLoan(page, loanA);
    await page.locator(".console-refresh").click();
    await expect(page.locator(".loan-detail .auction-live")).toBeVisible({
      timeout: 30_000,
    });

    await switchRole(page, "liquidator");
    await expect(page.locator(".signer-balances")).toContainText(
      /\d{1,3}(,\d{3})*\.\d{2}/,
    );
    // A 100% fill deletes loan A's auction and seizes all its NOTE, so loan
    // A settles with no live auction (not the cover-fill path).
    await page.locator("#fill-percent").fill("100");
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
    const borrower = addressFor(IDENTITIES.borrower);
    const escrowCashBefore = await sacBalance(dep.contracts.usdc, loanA);
    const borrowerCashBefore = await sacBalance(dep.contracts.usdc, borrower);
    // After a 100% fill the escrow has no collateral left and Blend has
    // already cleared its remaining debt, so settle has nothing to repay.
    expect(await escrowLiabilities(loanA)).toBe(0n);
    await switchRole(page, "borrower");
    await selectLoan(page, loanA);
    await expect(page.locator(".settle-branch-reserve")).toContainText(
      "Blend holds no debt for this escrow",
      { timeout: 30_000 },
    );
    const settleReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page.getByRole("button", { name: "Settle loan", exact: true }).click(),
      (action) => action === "Settle loan",
    );
    await assertConfirmedLocalTx(settleReceipt);
    await expect(page.locator(".loan-detail-stamps")).toContainText("Settled");
    // Nothing was paid: the reserve stays whole for the buyer's claim. The
    // receipt reports the observed flows without claiming no debt existed.
    expect(settleReceipt.summary).toContain(
      "did not establish the settlement branch",
    );
    expect(await sacBalance(dep.contracts.usdc, loanA)).toBe(escrowCashBefore);
    expect(await sacBalance(dep.contracts.usdc, borrower)).toBe(
      borrowerCashBefore,
    );
    // Settle pools loan A's orphaned NOTE (the NOTE the outsider seized).
    const pooledNotes = await viewI128(dep.contracts.cover, "pooled_notes");
    const pooledGated = await viewI128(dep.contracts.cover, "pooled_gated");
    expect(pooledNotes).toBe(pooledNotesBefore + noteWithdrawn);
    await expect
      .poll(async () => page.locator(".market-metric").nth(0).innerText(), {
        timeout: 30_000,
      })
      .toContain(formatUnitsLikeApp(pooledNotes));
    await expect(page.locator(".market-metric").nth(3)).toContainText(
      formatUnitsLikeApp(pooledGated),
    );

    await switchRole(page, "liquidator");
    await selectLoan(page, loanA);
    const gatedBefore = await sacBalance(dep.contracts.gated, liquidator);
    // Request all but 1 NOTE so the pool keeps room for a second request,
    // which must then fail on the pending request, not on the pool cap.
    const requested = noteAfter - ONE;
    expect(requested).toBeGreaterThan(0n);
    await page.locator("#redeem-holder").fill(liquidator);
    await expect(
      page.getByRole("button", { name: /Use wallet NOTE/ }),
    ).toBeVisible();
    await page.locator("#redeem-amount").fill(plainUnits(requested));
    const requestReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page
          .getByRole("button", { name: "Request redemption", exact: true })
          .click(),
      (action) => action === "Request redemption",
    );
    await assertConfirmedLocalTx(requestReceipt);
    const requestLedger = requestReceipt.ledger ?? 0;
    expect(requestLedger).toBeGreaterThan(0);
    // The NOTE is burned at request time; no GATED moves until completion.
    expect(await sacBalance(dep.contracts.note, liquidator)).toBe(ONE);
    expect(await sacBalance(dep.contracts.gated, liquidator)).toBe(gatedBefore);
    expect(await viewI128(dep.contracts.cover, "pooled_notes")).toBe(
      pooledNotes,
    );

    const pending = page
      .locator(".action-card")
      .filter({ hasText: "Pending redemption" });
    await expect(pending.locator(".pending-ready-ledger")).toHaveText(
      (requestLedger + 17_280).toLocaleString("en-US"),
      { timeout: 30_000 },
    );
    await expect(pending.locator(".pending-redeem")).toContainText(
      formatUnitsLikeApp(requested),
    );
    await expect(pending.locator(".redeem-countdown")).toContainText(
      /ledgers left \(now ledger [\d,]+; [\d,]+ ledgers elapsed since the request\), about \d+ h( \d+ min)? at [\d.]+ s per ledger/,
    );
    await expect(page.locator(".market-metric").nth(0)).toContainText(
      formatUnitsLikeApp(pooledNotes),
    );

    const activity = page.locator(".recent-activity");
    await expect(activity.locator("#activity-holder")).toHaveValue(liquidator);
    const redeemRow = activity
      .locator(".activity-item")
      .filter({ hasText: "redeem_requested" });
    await expect(redeemRow).toBeVisible({ timeout: 30_000 });
    await expect(redeemRow).toContainText("Redemption requested");
    await expect(redeemRow).toContainText("burned");
    await expect(redeemRow).toContainText(formatUnitsLikeApp(requested));
    await expect(redeemRow).toContainText("min payout");
    await expect(redeemRow.locator(".tx-link-local code")).toHaveText(
      requestReceipt.txHash ?? "",
    );
    await expect(redeemRow).toContainText(
      `ledger ${requestLedger.toLocaleString("en-US")}`,
    );

    const completeReceipt = await clickAndWaitReceipt(
      page,
      () =>
        pending.getByRole("button", { name: /^Complete redemption/ }).click(),
      (action) => action === "Complete redemption",
    );
    expectRejected(completeReceipt, "CoverError.RedeemTooEarly (#12)");
    expect(await sacBalance(dep.contracts.gated, liquidator)).toBe(gatedBefore);

    await page.locator("#redeem-amount").fill("1");
    await expect(
      page.locator(".action-card").filter({ hasText: "Request redemption" }),
    ).toContainText("already has a pending request");
    const secondReceipt = await clickAndWaitReceipt(
      page,
      () =>
        page
          .getByRole("button", { name: "Request redemption", exact: true })
          .click(),
      (action) => action === "Request redemption",
    );
    expectRejected(secondReceipt, "CoverError.RedeemPending (#10)");
    expect(await sacBalance(dep.contracts.note, liquidator)).toBe(ONE);
    console.log(
      `[verified] redemption requested at ledger ${requestLedger}; ready at ${requestLedger + 17_280}. Completion after the 17,280-ledger delay is not run end to end.`,
    );

    await test.step("holder cancels the request and gets the burned NOTE back", async () => {
      await expect(pending).toContainText("17,280 ledgers (about a day)");
      const cancel = await clickAndWaitReceipt(
        page,
        () => pending.getByRole("button", { name: "Cancel request", exact: true }).click(),
        (action) => action === "Cancel request",
      );
      await assertConfirmedLocalTx(cancel);
      expect(await sacBalance(dep.contracts.note, liquidator)).toBe(noteAfter);
      expect(await sacBalance(dep.contracts.gated, liquidator)).toBe(gatedBefore);
      await expect(pending.locator(".pending-redeem-none")).toBeVisible();
      const cancelledRow = activity
        .locator(".activity-item")
        .filter({ hasText: "redeem_cancelled" });
      await expect(cancelledRow).toContainText("Redemption cancelled");
      await expect(cancelledRow).toContainText(formatUnitsLikeApp(requested));
    });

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
    await page.locator(".console-refresh").click();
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

  await test.step("anyone syncs loan B's orphaned NOTE into the shared pool", async () => {
    const pooledBefore = await viewI128(dep.contracts.cover, "pooled_notes");
    const outstandingBefore = await viewI128(
      dep.contracts.cover,
      "outstanding",
      ["--escrow", loanB],
    );
    expect(outstandingBefore).toBeGreaterThan(0n);
    await switchRole(page, "stranger");
    await selectLoan(page, loanB);
    const syncCard = page
      .locator(".action-card")
      .filter({ hasText: "Move leftover loan receipts to the pool" });
    await expect(syncCard.locator(".orphan-count")).toHaveText(
      formatUnitsLikeApp(outstandingBefore),
    );
    const receipt = await clickAndWaitReceipt(
      page,
      () => syncCard.getByRole("button", { name: "Move leftover loan receipts" }).click(),
      (action) => action === "Move leftover loan receipts to the pool",
    );
    await assertConfirmedLocalTx(receipt);
    expect(receipt.summary).toContain(formatUnitsLikeApp(outstandingBefore));
    expect(await viewI128(dep.contracts.cover, "pooled_notes")).toBe(
      pooledBefore + outstandingBefore,
    );
    expect(
      await viewI128(dep.contracts.cover, "outstanding", ["--escrow", loanB]),
    ).toBe(0n);
  });

  await test.step("settle has the cover fill a decayed auction and the backstop absorb the rest", async () => {
    expect(loanCAuctionHash).toMatch(/^[0-9a-f]{64}$/);
    await switchRole(page, "stranger");
    await selectLoan(page, loanC);
    const settleCard = page
      .locator(".action-card")
      .filter({ hasText: "Settle loan" });
    const topupField = settleCard.locator('input[id^="settle-topup-"]');
    await expect(topupField).toBeVisible({ timeout: 30_000 });
    await topupField.fill("5");
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(topupField).toHaveValue("5");
    await expect(settleCard.locator(".estimate-update")).toBeVisible();
    await settleCard
      .getByRole("button", { name: /Use updated estimate/ })
      .click();
    await expect(topupField).not.toHaveValue("5");

    // Past block +300 the bid has decayed to half, so a 50% fill repays
    // only a quarter of the debt while taking half the NOTE.
    await waitForAuctionWindow(loanC, 100);
    expect(await setOraclePrice(9_000_000n)).toMatch(/^[0-9a-f]{64}$/);
    expect(await fillAuctionViaCli(loanC, 50)).toMatch(/^[0-9a-f]{64}$/);

    await selectLoan(page, loanC);
    await page.locator(".console-refresh").click();
    await expect(page.locator(".loan-detail .auction-live")).toBeVisible({
      timeout: 30_000,
    });
    const stranger = addressFor(IDENTITIES.stranger);
    const escrowCashBefore = await sacBalance(dep.contracts.usdc, loanC);
    const strangerCashBefore = await sacBalance(dep.contracts.usdc, stranger);
    const loanCDTokens = await escrowLiabilities(loanC);
    expect(loanCDTokens).toBeGreaterThan(0n);
    await switchRole(page, "stranger");
    await selectLoan(page, loanC);
    await expect(settleCard.locator(".settle-branch-coverFill")).toContainText(
      "the cover fills the decayed auction and the backstop absorbs the residual debt",
      { timeout: 30_000 },
    );
    const receipt = await clickAndWaitReceipt(
      page,
      () =>
        settleCard
          .getByRole("button", { name: "Settle loan", exact: true })
          .click(),
      (action) => action === "Settle loan",
    );
    await assertConfirmedLocalTx(receipt);
    await expect(page.locator(".loan-detail-stamps")).toContainText("Settled");
    expect(receipt.summary).toContain("Settled through the cover fill");
    expect(receipt.summary).toContain("confirmed USDC transfer");
    // Blend's debt is gone although the escrow and the caller together paid
    // less than its dTokens (debt >= dTokens): only the cover's decayed bid
    // was paid, and the rest of the debt went to the backstop.
    expect(await escrowLiabilities(loanC)).toBe(0n);
    const paid =
      escrowCashBefore -
      (await sacBalance(dep.contracts.usdc, loanC)) +
      (strangerCashBefore - (await sacBalance(dep.contracts.usdc, stranger)));
    console.log(
      `[verified] loan C settle paid ${paid} stroops against ${loanCDTokens} dTokens of debt`,
    );
    expect(paid).toBeGreaterThan(0n);
    expect(paid).toBeLessThan(loanCDTokens);
    expect(
      await viewI128(dep.contracts.cover, "outstanding", ["--escrow", loanC]),
    ).toBe(0n);
  });

  await test.step("TitleDesk.deliver happy path", async () => {
    const titleEscrow = await openTitleEscrowViaCli();
    const recipient = addressFor("perihelion-local-recipient");
    const tprobe = tprobeContract();
    const before = await sacBalance(tprobe, recipient);

    await page.getByRole("button", { name: "Extra tool: share delivery", exact: true }).click();
    await expect(page.locator(".title-mode")).toBeVisible();
    await page.locator(".title-mode > .contract-details > summary").click();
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

test("accepted max top-up stays fixed across two successive estimate changes", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await seedLocalSigners(page);
  await setOraclePrice(ONE);
  await openLocalApp(page);
  const loan = await openCoveredLoanViaUi(page, "17", "20", "17");
  await switchRole(page, "borrower");
  await selectLoan(page, loan);
  const settleCard = page
    .locator(".action-card")
    .filter({ hasText: "Settle loan" });
  const topupField = settleCard.locator('input[id^="settle-topup-"]');
  const stripUsdc = (text: string) =>
    text.replace(/\s*USDC\s*$/, "").trim();
  const readChangedEstimate = async (previous: string): Promise<string> => {
    let found = "";
    await expect
      .poll(
        async () => {
          const refresh = page.getByRole("button", {
            name: "Refresh",
            exact: true,
          });
          if (await refresh.isEnabled()) await refresh.click();
          await page.waitForTimeout(800);
          const strong = settleCard.locator(".estimate-update strong");
          if ((await strong.count()) === 0) return false;
          const shown = stripUsdc(await strong.first().innerText());
          if (shown !== "" && shown !== previous) {
            found = shown;
            return true;
          }
          return false;
        },
        { timeout: 60_000, intervals: [1000] },
      )
      .toBe(true);
    return found;
  };
  // Interest moves the estimate by 0.0000001 every few seconds, so a newer one
  // can appear right after a click. Accept until no newer estimate is waiting.
  const acceptEstimate = async (): Promise<string> => {
    const notice = settleCard.locator(".estimate-update strong");
    let accepted = "";
    await expect(async () => {
      accepted = stripUsdc(await notice.innerText({ timeout: 1000 }));
      await settleCard
        .getByRole("button", {
          name: `Use updated estimate (${accepted} USDC)`,
          exact: true,
        })
        .click({ timeout: 1000 });
      await expect(topupField).toHaveValue(accepted, { timeout: 1000 });
      await expect(notice).toHaveCount(0, { timeout: 1000 });
    }).toPass({ timeout: 15_000 });
    return accepted;
  };

  await expect(topupField).toBeVisible({ timeout: 30_000 });
  await topupField.fill("1");
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(topupField).toHaveValue("1");
  await expect(settleCard.locator(".estimate-update")).toBeVisible();
  const acceptedFirst = await acceptEstimate();
  expect(acceptedFirst).not.toBe("1");

  transferUsdcFromWhale(loan, 50_000n);
  const estimateSecond = await readChangedEstimate(acceptedFirst);
  expect(estimateSecond).not.toBe(acceptedFirst);
  await expect(topupField).toHaveValue(acceptedFirst);
  const acceptedSecond = await acceptEstimate();

  transferUsdcFromWhale(loan, 40_000n);
  const estimateThird = await readChangedEstimate(acceptedSecond);
  expect(estimateThird).not.toBe(acceptedSecond);
  await expect(topupField).toHaveValue(acceptedSecond);

  const receipt = await clickAndWaitReceipt(
    page,
    () =>
      settleCard
        .getByRole("button", { name: "Settle loan", exact: true })
        .click(),
    (action) => action === "Settle loan",
  );
  await assertConfirmedLocalTx(receipt);
  await expect(page.locator(".loan-detail-stamps")).toContainText("Settled");
});

test("guided 20/20/17 preset rehearsal: disposable participants, trustlines, approvals, draw preview and repay", async ({
  page,
}) => {
  test.setTimeout(600_000);
  await setOraclePrice(ONE);
  await openLocalApp(page);
  const dep = deployment();
  const usdcLine = `USDC:${addressFor("perihelion-local-admin")}`;
  const gatedLine = `GATED:${dep.issuer ?? addressFor("perihelion-local-gissuer")}`;

  // Start with no browser signers at all: the checklist is blocked until a
  // disposable participant is generated and funded.
  await expect(page.locator(".role-strip")).toBeVisible();
  await expect(page.locator(".participant-guide")).toContainText(
    "Steps to run a loan yourself",
  );
  await expect(
    page.locator('.participant-step[data-step="fund"]'),
  ).toHaveAttribute("data-state", "blocked");
  await expect(
    page.locator('.participant-step[data-step="trustline"]'),
  ).toHaveAttribute("data-state", "blocked");

  await switchRole(page, "buyer");
  const buyerDesk = page.locator(".role-console .signer-desk");
  await buyerDesk
    .getByRole("button", { name: "Generate local key", exact: true })
    .click();
  await expect(buyerDesk.locator(".signer-address code")).toBeVisible();
  const buyerAddress = (
    await buyerDesk.locator(".signer-address code").innerText()
  ).trim();
  await expect(
    page.locator('.participant-step[data-step="fund"]'),
  ).toHaveAttribute("data-state", "todo", { timeout: 30_000 });
  await expect(
    page.locator('.participant-step[data-step="trustline"]'),
  ).toHaveAttribute("data-state", "todo");
  await buyerDesk.getByRole("button", { name: "Fund XLM", exact: true }).click();
  await expect(buyerDesk.locator(".notice")).toContainText(
    /funded this account|already funded/i,
    { timeout: 60_000 },
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.locator('.participant-step[data-step="fund"]'),
  ).toHaveAttribute("data-state", "done", { timeout: 60_000 });

  const buyerSecret = await storedRoleSecret(page, "buyer");
  createTrustlines(buyerSecret, [gatedLine, usdcLine]);
  transferUsdcFromWhale(buyerAddress, 100n * ONE);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.locator('.participant-step[data-step="trustline"]'),
  ).toHaveAttribute("data-state", "done", { timeout: 60_000 });

  await switchRole(page, "borrower");
  const borrowerDesk = page.locator(".role-console .signer-desk");
  await borrowerDesk
    .getByRole("button", { name: "Generate local key", exact: true })
    .click();
  await expect(borrowerDesk.locator(".signer-address code")).toBeVisible();
  const borrowerAddress = (
    await borrowerDesk.locator(".signer-address code").innerText()
  ).trim();
  await expect(
    page.locator('.participant-step[data-step="fund"]'),
  ).toHaveAttribute("data-state", "todo", { timeout: 30_000 });
  await borrowerDesk
    .getByRole("button", { name: "Fund XLM", exact: true })
    .click();
  await expect(borrowerDesk.locator(".notice")).toContainText(
    /funded this account|already funded/i,
    { timeout: 60_000 },
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.locator('.participant-step[data-step="fund"]'),
  ).toHaveAttribute("data-state", "done", { timeout: 60_000 });
  const borrowerSecret = await storedRoleSecret(page, "borrower");
  createTrustlines(borrowerSecret, [gatedLine, usdcLine]);
  transferUsdcFromWhale(borrowerAddress, 10n * ONE);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.locator('.participant-step[data-step="trustline"]'),
  ).toHaveAttribute("data-state", "done", { timeout: 60_000 });
  await expect(
    page.locator('.participant-step[data-step="account-approval"]'),
  ).toHaveAttribute("data-state", "todo", { timeout: 60_000 });

  // The issuer authorizes the disposable borrower, then the borrower sees the
  // authorization transition and receives test GATED from the issuer mint.
  await switchRole(page, "issuer");
  const issuerDesk = page.locator(".role-console .signer-desk");
  await issuerDesk
    .getByRole("button", { name: "Import key", exact: true })
    .click();
  await issuerDesk
    .locator('input[id^="import-secret-issuer"]')
    .fill(secretFor("issuer"));
  await issuerDesk.getByRole("button", { name: "Use key", exact: true }).click();
  await expect(issuerDesk.locator(".signer-address code")).toBeVisible();
  await page.locator("#gated-custom").fill(borrowerAddress);
  const authorizeBorrower = await clickAndWaitReceipt(
    page,
    () =>
      page.getByRole("button", { name: "Authorize address", exact: true }).click(),
    (action) => action === "Authorize on GATED",
  );
  await assertConfirmedLocalTx(authorizeBorrower);

  await switchRole(page, "borrower");
  await expect(
    page.locator('.participant-step[data-step="account-approval"]'),
  ).toHaveAttribute("data-state", "done", { timeout: 60_000 });

  await switchRole(page, "issuer");
  await page.locator("#mint-target").fill(borrowerAddress);
  await page.locator("#mint-amount").fill("20");
  const mintReceipt = await clickAndWaitReceipt(
    page,
    () => page.getByRole("button", { name: "Mint GATED", exact: true }).click(),
    (action) => action === "Mint GATED",
  );
  await assertConfirmedLocalTx(mintReceipt);

  await switchRole(page, "buyer");
  await expect(page.locator(".readiness-strip")).toContainText("New loans");
  await expect(page.locator(".readiness-strip")).toContainText("ready");
  await expect(page.locator("#loan-borrower")).toHaveValue(borrowerAddress, {
    timeout: 30_000,
  });
  await expect(page.locator("#loan-reserve")).toHaveValue("20");
  await expect(page.locator("#loan-term")).toHaveValue("30");
  await page.locator("#loan-reserve").fill("1,50");
  await expect(page.locator("#loan-reserve")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(page.locator("#loan-reserve")).toHaveAttribute(
    "aria-describedby",
    /loan-reserve-error/,
  );
  await expect(
    page.locator("#loan-reserve-error"),
  ).toContainText("commas");
  await expect(
    page.getByRole("button", { name: "Open loan (reserve USDC)" }),
  ).toBeDisabled();
  await page.locator("#loan-reserve").fill("20");

  const escrow = await openLoanViaUi(page, "20");
  await expect(
    page.locator('.participant-step[data-step="buyer-signature"]'),
  ).toHaveAttribute("data-state", "done");
  await expect(
    page.locator('.participant-step[data-step="borrower-signature"]'),
  ).toHaveAttribute("data-state", "done");
  await expect(
    page.locator('.participant-step[data-step="escrow-approval"]'),
  ).toHaveAttribute("data-state", "todo");
  await authorizeEscrowViaUi(page, escrow);

  await switchRole(page, "borrower");
  await selectLoan(page, escrow);
  await expect(
    page.locator('.participant-step[data-step="escrow-approval"]'),
  ).toHaveAttribute("data-state", "done", { timeout: 30_000 });
  await expect(page.locator("#open-collateral")).toHaveValue("20");
  await expect(page.locator("#open-borrow")).toHaveValue("17");
  await expect(page.locator(".role-console")).toContainText("Reserve cap");
  await expect(page.locator(".draw-preview")).toContainText(
    "Simulated draw: accepted",
    { timeout: 20_000 },
  );
  const openReceipt = await clickAndWaitReceipt(
    page,
    () => page.getByRole("button", { name: "Open loan", exact: true }).click(),
    (action) => action === "Open loan",
  );
  await assertConfirmedLocalTx(openReceipt);
  await expect(
    page.locator('.participant-step[data-step="draw"]'),
  ).toHaveAttribute("data-state", "done");
  await page.getByRole("button", { name: /Use debt \+ 0\.1%/ }).click();
  const repayReceipt = await clickAndWaitReceipt(
    page,
    () => page.getByRole("button", { name: "Repay loan", exact: true }).click(),
    (action) => action === "Repay loan",
  );
  await assertConfirmedLocalTx(repayReceipt);
  await expect(page.locator(".loan-detail-stamps")).toContainText("Settled");
  await expect(
    page.locator('.participant-step[data-step="exit"]'),
  ).toHaveAttribute("data-state", "done");
});

test("two classic-account signing sessions require renewed approval when loan terms change", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await seedLocalSigners(page);
  await setOraclePrice(ONE);
  await openLocalApp(page);
  const buyer = addressFor(IDENTITIES.buyer);
  const borrower = addressFor(IDENTITIES.borrower);

  await switchRole(page, "buyer");
  const card = page
    .locator(".action-card")
    .filter({ hasText: "Open a covered loan" });
  await expect(card.locator("#loan-borrower")).toHaveValue(borrower);
  await card.locator("#loan-reserve").fill("20");
  await card.locator("#loan-term").fill("30");
  const openButton = card.getByRole("button", {
    name: "Open loan (reserve USDC)",
  });
  await expect(openButton).toBeDisabled();

  await card.getByRole("button", { name: "Borrower approves terms" }).click();
  await expect(card).toContainText("Borrower approved these exact terms", {
    timeout: 60_000,
  });
  await expect(card).toContainText(shorten(borrower, 6, 5));
  await expect(openButton).toBeEnabled();

  await card.locator("#loan-reserve").fill("21");
  await expect(card).toContainText(
    "Terms changed: renewed borrower approval required",
  );
  await expect(openButton).toBeDisabled();

  await card.locator("#loan-reserve").fill("20");
  await expect(card).toContainText(
    "Terms changed: renewed borrower approval required",
  );
  await expect(
    card.getByRole("button", { name: "Borrower approves terms" }),
  ).toBeVisible();
  await expect(openButton).toBeDisabled();
  await card.locator("#loan-reserve").fill("21");
  await expect(openButton).toBeDisabled();

  await card.getByRole("button", { name: "Borrower approves terms" }).click();
  await expect(card).toContainText("Borrower approved these exact terms", {
    timeout: 60_000,
  });
  await expect(card).toContainText("21.00 USDC");
  await expect(openButton).toBeEnabled();
  const approvalNotice = await card.getByText(/signed the authorization entry for/).textContent();
  const approvedMaturity = approvalNotice?.match(/maturity (\d+)/)?.[1];
  expect(approvedMaturity).toBeDefined();

  const receipt = await clickAndWaitReceipt(
    page,
    () => openButton.click(),
    (action) => action === "Open loan (cover.open_loan)",
  );
  await assertConfirmedLocalTx(receipt);
  expect(receipt.actionKey).toBe(`open-loan:${borrower}:${21n * ONE}:30|${buyer}`);
  expect(receipt.operationMaturity).toBe(Number(approvedMaturity));
  expect(receipt.summary).toContain("21.00 USDC");
  expect(receipt.detail).toContain("Two independent classic-account sessions");
  expect(receipt.detail).toContain(borrower);
  expect(receipt.detail).toContain(buyer);
  const signers = await transactionSigners(receipt.txHash as string);
  expect(
    signers.authEntries.some(
      (entry) => entry.address === borrower && entry.signatureBytes > 0,
    ),
  ).toBe(true);
  expect(signers.envelopeHints).toContain(accountHint(buyer));
});

test("title history, admin restriction, readiness diagnostics and measured delivery outcomes", async ({
  page,
}) => {
  test.setTimeout(900_000);
  const dep = deployment();
  await seedLocalSigners(page);
  await setOraclePrice(ONE);
  await openLocalApp(page);
  const tprobe = tprobeContract();
  const issuer = addressFor(IDENTITIES.issuer);

  const happyEscrow = await openTitleEscrowViaCli();
  const missingRecipient = await newDisposableAccount();
  const missingEscrow = await openTitleEscrowViaCli({
    recipient: missingRecipient.address,
  });
  const limitRecipient = await newDisposableAccount();
  createTrustlineWithLimit(
    limitRecipient.secret,
    `TPROBE:${issuer}`,
    500n * ONE,
  );
  authorizeTprobeTrustline(limitRecipient.address);
  const limitEscrow = await openTitleEscrowViaCli({
    recipient: limitRecipient.address,
  });
  const lockedUnderwriter = await newDisposableAccount();
  createTrustlines(lockedUnderwriter.secret, [`TPROBE:${issuer}`]);
  authorizeTprobeTrustline(lockedUnderwriter.address);
  mintTprobe(lockedUnderwriter.address, 1_000n * ONE);
  const lockedEscrow = await openTitleEscrowViaCli({
    underwriter: lockedUnderwriter.address,
    approveSecret: lockedUnderwriter.secret,
  });
  sellAllTprobe(lockedUnderwriter.secret, 1_000n * ONE);
  const unlockedUnderwriter = addressFor("perihelion-local-underwriter");
  const defaultRecipient = addressFor("perihelion-local-recipient");

  await page.getByRole("button", { name: "Extra tool: share delivery", exact: true }).click();
  await expect(page.locator(".title-mode")).toBeVisible();
  await page.locator(".title-mode > .contract-details > summary").click();

  await test.step("recorded Gate F history is published chronologically", async () => {
    const history = page.locator(".title-history");
    await expect(history).toContainText("Historical deliveries, chronologically");
    await expect(history.locator(".title-history-item")).toHaveCount(7);
    const ledgers = await history
      .locator(".title-history-top .eyebrow")
      .allInnerTexts();
    const numbers = ledgers
      .map((text) => /Ledger ([\d,]+)/.exec(text)?.[1] ?? "")
      .map((value) => Number(value.replace(/,/g, "")));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    await expect(history.locator('[data-event="case5-delivered"]')).toContainText(
      "Delivered",
    );
    await expect(
      history.locator('[data-event="case5-retry-already-pulled"]'),
    ).toContainText("Inconclusive");
    await expect(
      history.locator('[data-event="case5-retry-already-pulled"]'),
    ).toContainText("AlreadyPulled");
    await expect(
      history.locator('[data-event="case1-underwriter-side"]'),
    ).toContainText("pull Contract #10");
    await expect(
      history.locator('[data-event="case2-borrower-side-limit"]'),
    ).toContainText("probe Contract #9001");
    await expect(
      history.locator('[data-event="stray-unknown-escrow"]'),
    ).toContainText("UnknownEscrow");
    await expect(
      history.locator('[data-event="stray-unknown-escrow"]'),
    ).toContainText("no transaction");
    await expect(history).toContainText("Earlier superseded Gate F versions");
    await expect(history).toContainText("Title mode dry run listed");
  });

  const itemFor = (escrow: string) =>
    page
      .locator(".title-escrow-item")
      .filter({ hasText: shorten(escrow, 8, 6) });

  await test.step("only the recorded desk administrator can sign deliver", async () => {
    await switchRole(page, "buyer");
    for (const escrow of [happyEscrow, missingEscrow, limitEscrow, lockedEscrow]) {
      await page.locator("#track-title-escrow").fill(escrow);
      await page.getByRole("button", { name: "Track", exact: true }).click();
    }
    for (const escrow of [happyEscrow, missingEscrow, limitEscrow, lockedEscrow]) {
      await expect(itemFor(escrow)).toBeVisible();
    }
    const happyItem = itemFor(happyEscrow);
    await expect(
      happyItem.getByRole("button", { name: "Deliver shares" }),
    ).toBeDisabled();
    await expect(happyItem).toContainText("Only the desk administrator");
    await switchRole(page, "issuer");
    await expect(
      itemFor(happyEscrow).getByRole("button", { name: "Deliver shares" }),
    ).toBeEnabled();
  });

  await test.step("readiness reports every diagnostic outcome before delivery", async () => {
    for (const escrow of [happyEscrow, missingEscrow, limitEscrow, lockedEscrow]) {
      await expect(
        itemFor(escrow).locator(".title-readiness, .notice-warn").first(),
      ).toBeVisible({ timeout: 60_000 });
    }
    const happyItem = itemFor(happyEscrow);
    for (const id of [
      "seller-shares",
      "exchange-liabilities",
      "allowance",
      "seller-authorization",
      "receiver-authorization",
      "receiver-capacity",
    ]) {
      await expect(
        happyItem.locator(`[data-check="${id}"]`),
      ).toHaveAttribute("data-status", "ok");
    }
    await expect(happyItem.locator(".readiness-status")).toHaveText(
      "Ready at this observation",
    );
    await expect(happyItem.locator(".title-readiness-sim")).toContainText(
      "Simulated deliver: Delivered",
    );

    const missingItem = itemFor(missingEscrow);
    await expect(
      missingItem.locator('[data-check="receiver-authorization"]'),
    ).toHaveAttribute("data-status", "blocked");
    await expect(
      missingItem.locator('[data-check="receiver-authorization"]'),
    ).toContainText("no trustline");
    await expect(
      missingItem.locator('[data-check="receiver-capacity"]'),
    ).toHaveAttribute("data-status", "blocked");
    await expect(missingItem.locator(".title-readiness-sim")).toContainText(
      "Simulated deliver: BorrowerSide",
    );
    await expect(missingItem.locator(".title-readiness-sim")).toContainText(
      "pull Contract #13 (trustline missing)",
    );

    const limitItem = itemFor(limitEscrow);
    await expect(
      limitItem.locator('[data-check="seller-shares"]'),
    ).toHaveAttribute("data-status", "ok");
    await expect(
      limitItem.locator('[data-check="receiver-capacity"]'),
    ).toHaveAttribute("data-status", "blocked");
    await expect(limitItem.locator(".title-readiness-sim")).toContainText(
      "Simulated deliver: BorrowerSide",
    );
    await expect(limitItem.locator(".title-readiness-sim")).toContainText(
      "pull Contract #10 (balance insufficient or moved)",
    );
    await expect(limitItem.locator(".title-readiness-sim")).toContainText(
      "probe Contract #9001 (ProbeOk)",
    );

    const lockedItem = itemFor(lockedEscrow);
    await expect(
      lockedItem.locator('[data-check="seller-shares"]'),
    ).toHaveAttribute("data-status", "blocked");
    await expect(
      lockedItem.locator('[data-check="exchange-liabilities"]'),
    ).toHaveAttribute("data-status", "blocked");
    await expect(
      lockedItem.locator('[data-check="exchange-liabilities"]'),
    ).toContainText("resting SDEX sell offer");
    await expect(lockedItem.locator(".title-readiness-sim")).toContainText(
      "Simulated deliver: UnderwriterSide",
    );
    await expect(lockedItem.locator(".title-readiness-sim")).toContainText(
      "probe Contract #10 (balance insufficient or moved)",
    );
  });

  const deliverViaUi = async (escrow: string) => {
    const item = itemFor(escrow);
    const button = item.getByRole("button", { name: "Deliver shares" });
    await expect(button).toBeEnabled({ timeout: 30_000 });
    return clickAndWaitReceipt(
      page,
      () => button.click(),
      (action) => action.startsWith("TitleDesk.deliver"),
    );
  };

  await test.step("deliver outcomes are produced through the browser sender and resources are measured", async () => {
    const happyReceipt = await deliverViaUi(happyEscrow);
    await assertConfirmedLocalTx(happyReceipt);
    await expect(itemFor(happyEscrow).locator(".verdict-stamp")).toHaveText(
      "Delivered",
    );
    await expect(
      itemFor(happyEscrow).locator(".verdict-outcomes"),
    ).toContainText("pull Ok · probe Not run");
    const happyAttempts = await titleAttempts(page, happyEscrow);
    expect(happyAttempts).toHaveLength(1);
    const happyAttempt = happyAttempts[0];
    await expectTitleResources(happyAttempt, happyReceipt);
    console.log("[title-resources] Delivered", happyAttempt?.resources);

    const limitUnderwriterBefore = await sacBalance(
      tprobe,
      unlockedUnderwriter,
    );
    const limitRecipientBefore = await sacBalance(tprobe, limitRecipient.address);
    const limitReceipt = await deliverViaUi(limitEscrow);
    await assertConfirmedLocalTx(limitReceipt);
    await expect(itemFor(limitEscrow).locator(".verdict-stamp")).toHaveText(
      "Receiver's side (BorrowerSide)",
    );
    await expect(
      itemFor(limitEscrow).locator(".verdict-outcomes"),
    ).toContainText("pull Contract #10 (balance insufficient or moved)");
    await expect(
      itemFor(limitEscrow).locator(".verdict-outcomes"),
    ).toContainText("probe Contract #9001 (ProbeOk)");
    expect(await sacBalance(tprobe, unlockedUnderwriter)).toBe(
      limitUnderwriterBefore,
    );
    expect(await sacBalance(tprobe, limitRecipient.address)).toBe(
      limitRecipientBefore,
    );
    const limitAttempt = (await titleAttempts(page, limitEscrow))[0];
    if (!limitAttempt?.resources) {
      throw new Error("no limit-case resource measurement");
    }
    expect(limitAttempt.resources.simulatedWriteBytes).toBe(0);
    expect(limitAttempt.resources.submittedWriteBytes).toBe(4096);
    await expectTitleResources(limitAttempt, limitReceipt);
    console.log("[title-resources] BorrowerSide limit", limitAttempt.resources);

    const missingUnderwriterBefore = await sacBalance(
      tprobe,
      unlockedUnderwriter,
    );
    const missingReceipt = await deliverViaUi(missingEscrow);
    await assertConfirmedLocalTx(missingReceipt);
    await expect(itemFor(missingEscrow).locator(".verdict-stamp")).toHaveText(
      "Receiver's side (BorrowerSide)",
    );
    await expect(
      itemFor(missingEscrow).locator(".verdict-outcomes"),
    ).toContainText("pull Contract #13 (trustline missing)");
    await expect(
      itemFor(missingEscrow).locator(".verdict-outcomes"),
    ).toContainText("probe Contract #9001 (ProbeOk)");
    expect(await sacBalance(tprobe, unlockedUnderwriter)).toBe(
      missingUnderwriterBefore,
    );
    const missingAttempt = (await titleAttempts(page, missingEscrow))[0];
    if (!missingAttempt?.resources) {
      throw new Error("no missing-trustline resource measurement");
    }
    expect(missingAttempt.resources.simulatedWriteBytes).toBe(0);
    expect(missingAttempt.resources.submittedWriteBytes).toBe(4096);
    await expectTitleResources(missingAttempt, missingReceipt);
    console.log(
      "[title-resources] BorrowerSide missing trustline",
      missingAttempt.resources,
    );

    const lockedUnderwriterBefore = await sacBalance(
      tprobe,
      lockedUnderwriter.address,
    );
    const lockedRecipientBefore = await sacBalance(tprobe, defaultRecipient);
    const lockedReceipt = await deliverViaUi(lockedEscrow);
    await assertConfirmedLocalTx(lockedReceipt);
    await expect(itemFor(lockedEscrow).locator(".verdict-stamp")).toHaveText(
      "Sender's side (UnderwriterSide)",
    );
    await expect(
      itemFor(lockedEscrow).locator(".verdict-outcomes"),
    ).toContainText("pull Contract #10 (balance insufficient or moved)");
    await expect(
      itemFor(lockedEscrow).locator(".verdict-outcomes"),
    ).toContainText("probe Contract #10 (balance insufficient or moved)");
    expect(await sacBalance(tprobe, lockedUnderwriter.address)).toBe(
      lockedUnderwriterBefore,
    );
    expect(await sacBalance(tprobe, defaultRecipient)).toBe(
      lockedRecipientBefore,
    );
    const lockedAttempt = (await titleAttempts(page, lockedEscrow))[0];
    if (!lockedAttempt?.resources) {
      throw new Error("no underwriter-side resource measurement");
    }
    expect(lockedAttempt.resources.simulatedWriteBytes).toBe(0);
    expect(lockedAttempt.resources.submittedWriteBytes).toBe(4096);
    await expectTitleResources(lockedAttempt, lockedReceipt);
    console.log("[title-resources] UnderwriterSide", lockedAttempt.resources);

    const retryReceipt = await deliverViaUi(happyEscrow);
    await assertConfirmedLocalTx(retryReceipt);
    await expect(itemFor(happyEscrow).locator(".verdict-stamp").last()).toHaveText(
      "Inconclusive",
    );
    await expect(
      itemFor(happyEscrow).locator(".verdict-outcomes").last(),
    ).toContainText("pull Contract #9003 (AlreadyPulled)");
    const retried = await titleAttempts(page, happyEscrow);
    expect(retried.map((attempt) => attempt.verdict)).toEqual([
      "Delivered",
      "Inconclusive",
    ]);
    await expectTitleResources(retried[1], retryReceipt);
    await expect(itemFor(happyEscrow)).toContainText(
      "Browser-local attempts (2)",
    );
  });

  await test.step("an escrow the desk did not open is rejected in simulation through the browser", async () => {
    const deskId = dep.contracts.titleDesk;
    if (!deskId) throw new Error("no title desk in local deployment");
    await switchRole(page, "issuer");
    await page.locator("#track-title-escrow").fill(deskId);
    await page.getByRole("button", { name: "Track", exact: true }).click();
    const item = itemFor(deskId);
    await expect(item).toBeVisible();
    const receipt = await clickAndWaitReceipt(
      page,
      () => item.getByRole("button", { name: "Deliver shares" }).click(),
      (action) => action.startsWith("TitleDesk.deliver"),
    );
    expectRejected(receipt, "DeskError.UnknownEscrow (#9101)");
    expect(receipt.txHash).toBeUndefined();
  });
});
