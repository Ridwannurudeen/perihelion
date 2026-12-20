import { expect, test, type Page } from "@playwright/test";
import { openLocalApp, switchRole, type RoleName } from "./helpers";

interface LayoutAudit {
  overflow: number;
  unlabeledInputs: string[];
}

async function auditLayout(page: Page): Promise<LayoutAudit> {
  return page.evaluate(() => {
    const unlabeledInputs: string[] = [];
    for (const input of document.querySelectorAll("input, select, textarea")) {
      const htmlInput = input as HTMLInputElement;
      if (htmlInput.type === "hidden") continue;
      const labels = htmlInput.labels ? Array.from(htmlInput.labels) : [];
      const named =
        labels.some((label) => label.textContent.trim().length > 0) ||
        Boolean(htmlInput.getAttribute("aria-label")) ||
        Boolean(htmlInput.getAttribute("aria-labelledby"));
      if (!named) {
        unlabeledInputs.push(htmlInput.id || htmlInput.name || htmlInput.type);
      }
    }
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      unlabeledInputs,
    };
  });
}

test("1280x720 polish: labels, visible focus and no horizontal overflow across roles", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 720 });
  await openLocalApp(page);

  const roles: Array<[RoleName, string]> = [
    ["borrower", "Borrower"],
    ["buyer", "Buyer"],
    ["issuer", "Issuer"],
    ["liquidator", "Outsider"],
    ["stranger", "Stranger"],
  ];
  for (const [role, label] of roles) {
    await switchRole(page, role);
    await expect(
      page.locator(".role-console").filter({ hasText: label }),
    ).toBeVisible();
    const audit = await auditLayout(page);
    expect(audit.overflow).toBeLessThanOrEqual(1);
    expect(audit.unlabeledInputs).toEqual([]);
  }

  await expect(page.locator(".landing-intro")).toContainText(
    "What Perihelion does",
  );
  await expect(page.locator(".landing-intro")).toContainText(
    /Borrower[\s\S]*Buyer[\s\S]*Issuer[\s\S]*Outsider[\s\S]*Stranger/,
  );

  await page.locator("body").click({ position: { x: 4, y: 4 } });
  const missingFocus: string[] = [];
  for (let index = 0; index < 30; index += 1) {
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body) return null;
      const style = getComputedStyle(element);
      return {
        outlineStyle: style.outlineStyle,
        outlineWidth: parseFloat(style.outlineWidth),
        label: (element.getAttribute("aria-label") || element.textContent || "")
          .trim()
          .slice(0, 40),
      };
    });
    if (!focused) continue;
    if (focused.outlineStyle === "none" || focused.outlineWidth < 2) {
      missingFocus.push(focused.label);
    }
  }
  expect(missingFocus).toEqual([]);

  await page.getByRole("button", { name: "Title mode", exact: true }).click();
  await page.locator(".title-mode").waitFor();
  const titleAudit = await auditLayout(page);
  expect(titleAudit.overflow).toBeLessThanOrEqual(1);
  expect(titleAudit.unlabeledInputs).toEqual([]);
});
