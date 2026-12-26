import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";

// The site has a /try page only with the sandbox's public market file.
const sandboxDeployed = existsSync(path.resolve("src/sandbox/market.testnet.json"));

async function serveDirectory(root: string): Promise<{ url: string; server: Server }> {
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json",
    ".xml": "application/xml",
    ".txt": "text/plain",
  };
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
    const relative = urlPath === "/" ? "index.html" : urlPath.replace(/^\//, "");
    let file = path.join(root, relative);
    if (!existsSync(file)) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    if (statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!existsSync(file)) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader(
      "Content-Type",
      types[path.extname(file)] ?? "application/octet-stream",
    );
    res.end(readFileSync(file));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}`, server };
}

test("landing stays independent of the console and accepts legacy tab links", async ({
  page,
}) => {
  const scripts: string[] = [];
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });
  await page.goto("/");
  await expect(page.locator(".live-proof")).toBeVisible();
  await page.locator("#price a").first().click();
  await expect(page.locator("main.reader h1")).toHaveText("Security");
  await expect(page.locator("#price")).toBeVisible();
  await page.goBack();
  await expect(page.locator(".live-proof")).toBeVisible();
  expect(
    scripts.filter((url) => /\/App[.-]|stellar-sdk|\/contracts\//.test(url)),
  ).toEqual([]);

  await page.goto("/#title");
  const current = page.locator('.main-tab[aria-current="page"]');
  await expect(current).toHaveText("Extra tool: share delivery");
  await page.evaluate(() => {
    window.location.hash = "loans";
  });
  await expect(current).toHaveText("Covered loans");
  await page.getByRole("link", { name: "Perihelion home" }).click();
  await expect(page.locator(".live-proof")).toBeVisible();
});

test("proof buttons keep focus with aria-disabled and Try again returns focus", async ({
  page,
}) => {
  await page.route("https://soroban-testnet.stellar.org/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 700));
    await route.fulfill({ status: 502, body: "bad gateway" }).catch(() => undefined);
  });
  await page.goto("/");
  const question = page.locator("#live-proof .proof-btn").first();
  await expect(question).toHaveText("Try to send it");
  await question.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".proof-pending")).toHaveText("Asking testnet…");
  await expect(question).toHaveText("Simulating…");
  await expect(question).toHaveAttribute("aria-disabled", "true");
  await expect(question).toHaveCSS("cursor", "wait");
  expect(
    await page.evaluate(() => document.activeElement?.textContent),
  ).toBe("Simulating…");
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await retry.focus();
  await page.keyboard.press("Enter");
  await expect(question).toHaveText("Simulating…");
  expect(
    await page.evaluate(() => document.activeElement?.textContent),
  ).toBe("Simulating…");
  await expect(question).toHaveAttribute("aria-disabled", "true");
});

test("the live question is answered in a Safari older than 17.4", async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(AbortSignal, "any");
  });
  await page.route("https://soroban-testnet.stellar.org/**", (route) =>
    route.fulfill({ status: 502, body: "bad gateway" }),
  );
  await page.goto("/");
  await page.locator("#live-proof .proof-btn").first().click();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("public navigation reaches real routes, sections and deployment files", async ({
  page,
}) => {
  const paths = [
    "/",
    "/how-it-works",
    "/security",
    "/economics",
    "/market",
    "/docs",
    "/status",
    "/app",
    // With the practice market, /app is the borrow page and the console has its own address.
    ...(sandboxDeployed ? ["/app?view=console", "/try"] : []),
  ];
  const consolePath = sandboxDeployed ? "/app?view=console" : "/app";
  const ids = new Map<string, string[]>();
  const links = new Set<string>();
  const titles = new Set<string>();
  const failures: string[] = [];
  let count = 0;
  page.on("response", (response) => {
    if (
      response.status() >= 400 &&
      new URL(response.url()).origin === new URL(page.url()).origin
    )
      failures.push(response.url());
  });
  for (const path of paths) {
    const response = await page.goto(path);
    expect(response?.ok()).toBe(true);
    await expect(
      page.locator(path === consolePath ? "#main-workspace" : "main h1").first(),
    ).toBeVisible();
    if (path !== consolePath)
      await expect(page.locator("#main-workspace")).toHaveCount(0);
    titles.add(await page.title());
    if (path !== consolePath) {
      const current = page.locator('header [aria-current="page"], footer [aria-current="page"]').first();
      await expect(current).toHaveAttribute("href", path);
      const origin = new URL(page.url()).origin;
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        new URL(path === "/" ? "/" : path, origin).href,
      );
      const ogImage = await page
        .locator('meta[property="og:image"]')
        .getAttribute("content");
      expect(ogImage).toContain("/share/");
      expect(ogImage).toMatch(/\.png$/);
      const imageResponse = await page.request.get(ogImage ?? "");
      expect(imageResponse.ok()).toBe(true);
      expect(imageResponse.headers()["content-type"]).toContain("image/png");
      await expect(
        page.locator('meta[name="twitter:card"]'),
      ).toHaveAttribute("content", "summary_large_image");
      await expect(
        page.locator('meta[name="twitter:image"]'),
      ).toHaveAttribute("content", ogImage ?? "");
      // These two sign practice transactions, so only they load the SDK here.
      if (path !== "/try" && path !== "/app") expect(
        await page.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .map((entry) => entry.name)
            .filter((url) =>
              /\/App[.-]|stellar-sdk|\/contracts\/|\/xdr-/.test(url),
            ),
        ),
      ).toEqual([]);
    }
    const { pathname } = new URL(page.url());
    ids.set(pathname, [
      ...(ids.get(pathname) ?? []),
      ...(await page
        .locator("[id]")
        .evaluateAll((nodes) => nodes.map((node) => node.id))),
    ]);
    for (const href of await page
      .locator("a[href]")
      .evaluateAll((nodes) =>
        nodes.map((node) => (node as HTMLAnchorElement).href),
      )) {
      expect(href).not.toMatch(/github\.com\/Ridwannurudeen\/perihelion/i);
      if (new URL(href).origin === new URL(page.url()).origin) {
        links.add(href);
        count++;
      }
    }
  }
  expect(titles.size).toBe(paths.length);
  for (const href of links) {
    const { pathname, hash } = new URL(href);
    if (pathname.endsWith(".json")) {
      const file = await page.request.get(href);
      expect(file.ok()).toBe(true);
      expect((await file.json()).network).toBe("testnet");
    } else {
      const path = pathname.replace(/\/$/, "") || "/";
      expect(ids.has(path), href).toBe(true);
      if (hash) expect(ids.get(path), href).toContain(hash.slice(1));
    }
  }
  expect(failures).toEqual([]);
  console.log(
    `${paths.length} routes, ${count} internal links, ${links.size} distinct destinations, no failed requests or private repository links`,
  );
});

test("the first screen of a laptop shows both buttons, also with the line on the public loans", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  // This line is there only when the site is built with the public records.
  await page.locator(".intro h1").evaluate((title) => {
    if (title.nextElementSibling?.classList.contains("intro-second")) return;
    const line = document.createElement("p");
    line.className = "intro-second";
    line.textContent =
      "The issuer took another loan's shares back. That loan closed too, and a third open loan was untouched.";
    title.after(line);
  });
  for (const note of await page.locator(".intro-note").all()) await expect(note).toBeInViewport({ ratio: 1 });
});

test("phone menus reach articles and their sections", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Menu" });
  await menu.click();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await menu.click();
  await page.locator("#menu").getByText("Security").click();
  await page.getByRole("button", { name: "On this page" }).click();
  await page.locator("#contents").getByText("Keeper responsibilities").click();
  await expect(page.locator("#keeper h2")).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("phone menu opens and closes with keyboard and touch", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  await page.goto("/");
  const menu = page.locator('nav[aria-label="Main"] > button');
  const menuBox = page.locator("#menu");
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect(menuBox).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(menu).toBeFocused();
  await expect(menuBox).toBeHidden();
  await menu.tap();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect(menuBox).toBeVisible();
  const close = page.getByRole("button", { name: "Close" });
  await close.tap();
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(menuBox).toBeHidden();
  const links = await menuBox.locator("a").count();
  expect(links).toBeLessThanOrEqual(6);
  // The black header button carries the main link, so the menu does not repeat it.
  const launch = page.locator("header a.launch");
  await expect(launch).toHaveAttribute(
    "href",
    sandboxDeployed ? "/app" : /^\/(app\?loan=frozen|security#measured)$/,
  );
  await expect(
    menuBox.locator(`a[href="${await launch.getAttribute("href")}"]`),
  ).toHaveCount(0);
  await context.close();
});

test("public pages stay usable when testnet and the deployment file do not answer", async ({
  page,
}) => {
  await page.route(
    /(soroban-testnet\.stellar\.org|horizon-testnet\.stellar\.org|friendbot\.stellar\.org)/,
    (route) => route.abort(),
  );
  await page.route("**/deployments/testnet.json", (route) =>
    route.fulfill({ status: 503, body: "not answering" }),
  );
  await page.goto("/");
  await expect(page.locator("h1")).toHaveText(
    "The issuer froze the shares. The loan still closed.",
  );
  await expect(page.locator("#proof")).toBeVisible();
  await expect(page.locator(".limits-panel")).toBeVisible();
  const question = page.locator("#live-proof .proof-btn").first();
  await question.click();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await page.goto("/status");
  await expect(page.locator("main.reader h1")).toHaveText("Testnet status");
  await expect(page.locator("#transactions")).toBeVisible();
  await page.goto("/docs");
  await expect(page.locator("main.reader h1")).toHaveText("Developer docs");
  await expect(page.locator("#addresses")).toBeVisible();
});

test("the console says when testnet never answers, also while it tries again", async ({
  page,
}) => {
  await page.clock.install();
  await page.route(
    /soroban-testnet\.stellar\.org|horizon-testnet\.stellar\.org/,
    () => undefined,
  );
  await page.goto("/app?view=console");
  await expect(page.getByRole("button", { name: "Reading…" })).toBeVisible();
  await page.clock.runFor(16_000);
  await expect(page.getByText("Testnet is not answering", { exact: true })).toBeVisible();
  await page.clock.runFor(16_000);
  await expect(page.getByText("Testnet is not answering", { exact: true })).toBeVisible();
});

test("the price table keeps its columns apart on a wide screen", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  for (const path of ["/", "/security"]) {
    await page.goto(path);
    const row = page.locator("#price .price-table tbody tr").first();
    await expect(row).toBeVisible();
    const [plain, covered] = await row
      .locator("td")
      .evaluateAll((cells) => cells.map((cell) => cell.getBoundingClientRect()));
    expect(covered!.left, path).toBeGreaterThanOrEqual(plain!.right);
    expect(covered!.top, path).toBe(plain!.top);
  }
});

test("a link to one group of tests opens it", async ({ page }) => {
  await page.goto("/security#redemption");
  await expect(page.locator("details#redemption")).toHaveAttribute("open", "");
});

test("status and market tables do not scroll the page sideways on a phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const path of ["/status", "/market"]) {
    await page.goto(path);
    await expect(page.locator("table").first()).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
      path,
    ).toBeLessThanOrEqual(375);
  }
});

function runViteBuild(
  outDir: string,
  extraEnv: Record<string, string | undefined>,
): { status: number; output: string } {
  const env: NodeJS.ProcessEnv = { MARKET: "fresh", ...process.env };
  delete env.SITE_URL;
  delete env.CF_PAGES_URL;
  delete env.CF_PAGES;
  delete env.RELEASE_BUILD;
  delete env.SITE_REPO_URL;
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const result = spawnSync(
    npx,
    ["vite", "build", "--outDir", outDir, "--emptyOutDir"],
    { cwd: process.cwd(), env, encoding: "utf8", shell: process.platform === "win32" },
  );
  if (result.error) throw result.error;
  return {
    status: result.status ?? 1,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

test("release build requires a public origin and emits canonical HTML, share images, sitemap and deployment JSON", async ({
  page,
}) => {
  test.skip(
    existsSync(path.resolve(process.cwd(), "../deployments/local.json")),
    "deployments/local.json exists in this worktree, so the release guard refuses the build by design. Remove it or run this spec on a clean checkout.",
  );
  test.setTimeout(300_000);
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "perihelion-build-"));
  try {
    const origin = "https://release.example";
    const releaseOut = path.join(tempRoot, "release");
    const release = runViteBuild(releaseOut, {
      SITE_URL: origin,
      RELEASE_BUILD: "1",
      SITE_REPO_URL: "https://github.com/example/perihelion-shared",
    });
    expect(release.status, release.output).toBe(0);
    const paths = [
      "/",
      "/how-it-works",
      "/security",
      "/economics",
      "/market",
      "/docs",
      "/status",
      "/app",
    ];
    const pageChunk: Record<string, string> = {
      "/": "Landing",
      "/how-it-works": "How",
      "/security": "Security",
      "/economics": "Economics",
      "/market": "Market",
      "/docs": "Docs",
      "/status": "Status",
      "/app": "loan-evidence",
    };
    for (const route of paths) {
      const file =
        route === "/"
          ? path.join(releaseOut, "index.html")
          : path.join(releaseOut, route.slice(1), "index.html");
      expect(existsSync(file), file).toBe(true);
      const html = readFileSync(file, "utf8");
      const url = `${origin}${route === "/" ? "/" : route}`;
      expect(html).toContain(`<link rel="canonical" href="${url}" />`);
      expect(html).toContain(`<meta property="og:url" content="${url}" />`);
      const shareImage =
        route === "/" ? "home.png" : `${route.slice(1)}.png`;
      expect(html).toContain(
        `<meta property="og:image" content="${origin}/share/${shareImage}" />`,
      );
      expect(html).toContain(
        '<meta name="twitter:card" content="summary_large_image" />',
      );
      expect(html).toContain(
        `<meta name="twitter:image" content="${origin}/share/${shareImage}" />`,
      );
      expect(
        existsSync(path.join(releaseOut, "share", shareImage)),
        shareImage,
      ).toBe(true);
      expect(html).not.toContain("127.0.0.1");
      expect(html).not.toContain("localhost");
      // The page's own code is asked for with the page, not one file after another.
      const preloaded = [...html.matchAll(/<link rel="(?:module)?preload"[^>]*href="([^"]+)"/g)].map(
        (match) => match[1]!,
      );
      for (const file of preloaded) expect(existsSync(path.join(releaseOut, file)), file).toBe(true);
      const own = pageChunk[route];
      if (own) expect(preloaded.some((file) => file.startsWith(`/assets/${own}-`)), route).toBe(true);
      expect(html.includes('rel="preconnect"'), route).toBe(route === "/app");
      // /app also serves the four loan stories, which do not need the console.
      expect(preloaded.some((file) => file.startsWith("/assets/App-"))).toBe(false);
      if (route === "/") {
        expect(html).toContain(
          "<h1>The issuer froze the shares. The loan still closed.</h1>",
        );
      } else {
        expect(html).not.toContain(
          "<h1>The issuer froze the shares. The loan still closed.</h1>",
        );
        expect(html).toContain("data-boot");
      }
    }
    const shareFiles = readdirSync(path.join(releaseOut, "share"));
    const pngFiles = shareFiles.filter((name) => name.endsWith(".png"));
    const svgFiles = shareFiles.filter((name) => name.endsWith(".svg"));
    expect(pngFiles.length).toBeGreaterThanOrEqual(8);
    expect(svgFiles.length).toBeGreaterThanOrEqual(8);
    for (const name of pngFiles) {
      const png = readFileSync(path.join(releaseOut, "share", name));
      expect(
        png.subarray(0, 8),
        name,
      ).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
    }
    for (const name of svgFiles) {
      const svg = readFileSync(path.join(releaseOut, "share", name), "utf8");
      expect(svg.startsWith("<svg")).toBe(true);
    }
    const sitemap = readFileSync(path.join(releaseOut, "sitemap.xml"), "utf8");
    for (const route of paths) {
      expect(sitemap).toContain(`<loc>${origin}${route}</loc>`);
    }
    expect(readFileSync(path.join(releaseOut, "robots.txt"), "utf8")).toContain(
      `Sitemap: ${origin}/sitemap.xml`,
    );
    expect(existsSync(path.join(releaseOut, "404.html"))).toBe(true);
    const deployment = JSON.parse(
      readFileSync(path.join(releaseOut, "deployments", "testnet.json"), "utf8"),
    ) as { network?: string };
    expect(deployment.network).toBe("testnet");
    const assets = readdirSync(path.join(releaseOut, "assets"));
    const bundles = assets
      .filter((name) => name.endsWith(".js"))
      .map((name) => readFileSync(path.join(releaseOut, "assets", name), "utf8"))
      .join("\n");
    expect(bundles).toContain("https://github.com/example/perihelion-shared");
    expect(bundles).not.toContain("127.0.0.1:4173");

    // Render the release build and assert the clickable source link plus the
    // preserved configured canonical origin while visiting localhost.
    const served = await serveDirectory(releaseOut);
    try {
      await page.goto(`${served.url}/`);
      await expect(page.locator(".live-proof")).toBeVisible();
      const source = page.locator('footer a', { hasText: "Source" });
      await expect(source).toBeVisible();
      await expect(source).toHaveAttribute(
        "href",
        "https://github.com/example/perihelion-shared",
      );
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        `${origin}/`,
      );
      await page.goto(`${served.url}/status`);
      await expect(page.locator("#trace")).toBeVisible();
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        `${origin}/status`,
      );
    } finally {
      const closed = new Promise<void>((resolve) => served.server.close(() => resolve()));
      // close() alone waits for sockets the browser opened but never used.
      served.server.closeAllConnections();
      await closed;
    }

    for (const url of [
      "https://127.0.0.1:4173",
      "https://[::1]:4173",
      "https://127.0.0.42:4173",
      "https://localhost.:4173",
      "http://localhost:4173",
    ]) {
      const loopbackOut = path.join(
        tempRoot,
        `loopback-${Buffer.from(url).toString("hex").slice(0, 12)}`,
      );
      const loopback = runViteBuild(loopbackOut, {
        SITE_URL: url,
        RELEASE_BUILD: "1",
      });
      expect(loopback.status, url).not.toBe(0);
      expect(loopback.output, url).toContain("public https origin");
    }

    const missingOut = path.join(tempRoot, "missing");
    const missing = runViteBuild(missingOut, { RELEASE_BUILD: "1" });
    expect(missing.status).not.toBe(0);
    expect(missing.output).toContain("SITE_URL or CF_PAGES_URL");

    const localOut = path.join(tempRoot, "local");
    const local = runViteBuild(localOut, {});
    expect(local.status, local.output).toBe(0);
    const localHtml = readFileSync(path.join(localOut, "index.html"), "utf8");
    expect(localHtml).not.toContain("127.0.0.1");
    expect(localHtml).not.toContain("localhost");
    expect(localHtml).not.toContain('rel="canonical"');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("the security page looks for a linked part only when the address names one", async ({ page }) => {
  await page.addInitScript(() => {
    const find = document.getElementById.bind(document);
    document.getElementById = (id) => {
      if (id === "") document.documentElement.dataset.emptyLookup = "yes";
      return find(id);
    };
  });
  await page.goto("/security");
  await expect(page.locator("#redemption")).toBeAttached();
  await expect(page.locator("html")).not.toHaveAttribute("data-empty-lookup", "yes");
});
