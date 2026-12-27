import { existsSync } from "node:fs";
import type { Plugin, Rolldown } from "vite";
import {
  allRoutes,
  availableRoutes,
  consoleMeta,
  metadata,
  shareImagePath,
  type Route,
} from "./src/routes.ts";
import { homeCard, shareCard } from "./src/share.ts";
import { isLoopbackHost } from "./src/lib/loopback.ts";
import { LANDING_HEADLINE, bootShellHtml } from "./src/boot.ts";
import { buildReleaseMarker, type ReleaseMarkerInput } from "./src/lib/site-build.ts";
import { HEADING } from "./src/sandbox/copy.ts";

export interface SiteMetaOptions {
  /** True for a release build: a public SITE_URL/CF_PAGES_URL is required. */
  release?: boolean;
  command?: "serve" | "build";
  /** Commit, market and contract ids recorded in .release-build.json. */
  buildInfo?: Omit<ReleaseMarkerInput, "origin">;
  /** True only when this build embeds a sandbox market. */
  sandbox?: boolean;
}

/**
 * Resolve the canonical public origin. Release builds refuse to guess or to
 * use a loopback origin; ordinary local builds without SITE_URL emit relative
 * metadata only (never loopback URLs).
 */
function resolveOrigin(release: boolean): string | null {
  const configured = process.env.SITE_URL || process.env.CF_PAGES_URL;
  if (!configured) {
    if (release) {
      throw new Error(
        "Release builds require SITE_URL or CF_PAGES_URL set to the approved public origin (for example RELEASE_BUILD=1 SITE_URL=https://example.org npm run build).",
      );
    }
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error(`SITE_URL/CF_PAGES_URL is not a valid URL: ${configured}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("SITE_URL/CF_PAGES_URL must be an http(s) URL.");
  }
  if (
    release &&
    (isLoopbackHost(parsed.hostname) || parsed.protocol !== "https:")
  ) {
    throw new Error(
      `Release builds require a public https origin; got ${parsed.origin}`,
    );
  }
  return parsed.origin;
}

const practiceApp = existsSync(new URL(`./src/app/market.${process.env.APP_MARKET || "testnet"}.json`, import.meta.url));

/** What main.tsx loads for each page. Other addresses of /app open other pages from the same file. */
const PAGE_MODULES: Record<Route, string[][]> = {
  "/": [["src/Landing.tsx", "src/Site.tsx"]],
  "/try": [["src/sandbox/Sandbox.tsx", "src/Site.tsx", "src/sandbox/sandbox.css"]],
  "/app": practiceApp
    ? [["src/app/PracticeApp.tsx", "src/app/client.ts", "src/Site.tsx", "src/app/app.css"]]
    : [
        ["src/App.tsx", "src/styles.css"],
        ["src/LoanEvidence.tsx", "src/styles.css"],
      ],
  "/how-it-works": [["src/pages/How.tsx", "src/Site.tsx"]],
  "/security": [["src/pages/Security.tsx", "src/Site.tsx"]],
  "/economics": [["src/pages/Economics.tsx", "src/Site.tsx"]],
  "/market": [["src/pages/Market.tsx", "src/Site.tsx"]],
  "/docs": [["src/pages/Docs.tsx", "src/Site.tsx"]],
  "/status": [["src/pages/Status.tsx", "src/Site.tsx"]],
};

/** The built files of these source modules, with everything they import. */
function builtFiles(bundle: Rolldown.OutputBundle, modules: string[]): Set<string> {
  const files = new Set<string>();
  const add = (fileName: string) => {
    const output = bundle[fileName];
    if (files.has(fileName) || output?.type !== "chunk") return;
    files.add(fileName);
    for (const css of output.viteMetadata?.importedCss ?? []) files.add(css);
    output.imports.forEach(add);
  };
  for (const module of modules) {
    const output = Object.values(bundle).find((item) =>
      item.type === "chunk"
        ? item.facadeModuleId?.endsWith(`/${module}`)
        : item.fileName.endsWith(".css") && item.originalFileNames.includes(module),
    );
    if (!output) throw new Error(`No built file for ${module}`);
    if (output.type === "chunk") add(output.fileName);
    else files.add(output.fileName);
  }
  return files;
}

export function siteMeta(options: SiteMetaOptions = {}): Plugin {
  const release = options.release === true;
  const origin = resolveOrigin(release);
  if (release && !options.buildInfo) {
    throw new Error("Release build needs buildInfo for .release-build.json");
  }
  const paths = Object.keys(availableRoutes(options.sandbox === true)) as Route[];
  const assets = new Map<string, [string, string]>();
  for (const path of paths) {
    assets.set(shareImagePath(path, "svg"), [
      "image/svg+xml",
      path === "/" ? homeCard() : shareCard(allRoutes[path][1]),
    ]);
  }

  if (origin) {
    assets.set("/robots.txt", [
      "text/plain",
      `User-agent: *\nAllow: /\nSitemap: ${origin}/sitemap.xml\n`,
    ]);
    assets.set("/sitemap.xml", [
      "application/xml",
      `<?xml version="1.0" encoding="UTF-8"?>
 <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
 ${paths.map((path) => `<url><loc>${origin}${path}</loc></url>`).join("\n")}
 </urlset>`,
    ]);
  }
  return {
    name: "perihelion-pages",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const asset = assets.get((req.url ?? "").split("?")[0]);
        if (!asset) return next();
        res.setHeader("Content-Type", asset[0] + "; charset=utf-8");
        res.end(asset[1]);
      });
    },
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset")
          throw new Error("Missing built index.html");
        const template = String(index.source);
        const emit = (fileName: string, source: string) =>
          this.emitFile({ type: "asset", fileName, source });
        if (!origin) {
          this.warn(
            "SITE_URL/CF_PAGES_URL is not set: built pages omit absolute canonical URLs, share images and sitemap. Set it (and RELEASE_BUILD=1 for releases) before deploying.",
          );
        }
        for (const path of paths) {
          // Without the practice market /app is the console.
          const consoleOnly = path === "/app" && !options.sandbox && !practiceApp;
          const { title, description, image } = consoleOnly
            ? consoleMeta
            : metadata(path);
          const canonical =
            path === "/" ? `${origin ?? ""}/` : `${origin ?? ""}${path}`;
          const headline =
            path === "/"
              ? LANDING_HEADLINE
              : path === "/try"
                ? HEADING
                : consoleOnly
                  ? "Loan console"
                  : allRoutes[path][1];
          const shell = bootShellHtml(headline);
          if (!template.includes('data-boot')) {
            throw new Error("Built index.html is missing the boot shell");
          }
          const booted = template.replace(
            /<div class="boot-shell" data-boot>[\s\S]*?<\/div>/,
            shell,
          );
          const head = `<title>${title}</title>
 <meta name="description" content="${description}" />
 ${origin ? `<link rel="canonical" href="${canonical}" />` : ""}
 <meta property="og:title" content="${title}" />
 <meta property="og:description" content="${description}" />
 ${origin ? `<meta property="og:url" content="${canonical}" />` : ""}
 <meta property="og:image" content="${origin ? `${origin}${image}` : image}" />
 <meta name="twitter:card" content="summary_large_image" />
 <meta name="twitter:image" content="${origin ? `${origin}${image}` : image}" />`;
          // Ask for the page's files with the page, instead of one after another.
          const [first, ...others] = PAGE_MODULES[path].map((modules) =>
            builtFiles(bundle, modules),
          );
          const preloads = [...first!]
            .filter((file) => others.every((files) => files.has(file)))
            .filter((file) => !template.includes(`/${file}"`))
            .map((file) =>
              file.endsWith(".css")
                ? `<link rel="preload" as="style" crossorigin href="/${file}">`
                : `<link rel="modulepreload" crossorigin href="/${file}">`,
            );
          // These two pages read the chain at once, so open the line early too.
          if (path === "/app" || path === "/try")
            preloads.push('<link rel="preconnect" crossorigin href="https://soroban-testnet.stellar.org">');
          const html = booted
            .replace(/<title>.*?<\/title>/, head)
            .replace("</head>", `  ${preloads.join("\n    ")}\n  </head>`);
          if (path === "/") index.source = html;
          else emit(path.slice(1) + "/index.html", html);
        }
        const notFoundShell = template.replace(
          /<div class="boot-shell" data-boot>[\s\S]*?<\/div>/,
          bootShellHtml("Page not found"),
        );
        const notFoundHead = `<title>Page not found · Perihelion</title>
 <meta name="description" content="The requested page was not found on Perihelion." />
 <meta name="robots" content="noindex" />`;
        emit(
          "404.html",
          notFoundShell.replace(/<title>.*?<\/title>/, notFoundHead),
        );
        if (release) {
          if (!options.buildInfo) {
            throw new Error(
              "Release build is missing buildInfo for .release-build.json",
            );
          }
          emit(
            ".release-build.json",
            buildReleaseMarker({
              origin,
              commit: options.buildInfo.commit,
              market: options.buildInfo.market,
              poolId: options.buildInfo.poolId,
              coverId: options.buildInfo.coverId,
              builtAt: options.buildInfo.builtAt,
            }),
          );
        }
        for (const [url, [, source]] of assets) emit(url.slice(1), source);
      },
    },
  };
}
