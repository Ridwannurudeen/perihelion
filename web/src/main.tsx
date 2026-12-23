import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  documentTitle,
  loanEvidenceMeta,
  metadata,
  resolveRoute,
} from "./routes";
import { sandboxAvailable } from "./lib/site-features";
import { configuredOrigin } from "./lib/canonical";
import "./fonts.css";
import "./motion.css";
import { installMotion } from "./motion";

installMotion();

async function loadConsole() {
  const loops = new IntersectionObserver((entries) => {
    for (const entry of entries)
      entry.target.toggleAttribute("data-paused", !entry.isIntersecting);
  });
  document.addEventListener("animationstart", ({ target, animationName }) => {
    if (target instanceof Element && ["spin", "pulse"].includes(animationName))
      loops.observe(target);
  });
  document.addEventListener("animationcancel", ({ target, animationName }) => {
    if (
      target instanceof Element &&
      ["spin", "pulse"].includes(animationName)
    ) {
      loops.unobserve(target);
      target.removeAttribute("data-paused");
    }
  });
  // Install Buffer before evaluating the generated Stellar bindings.
  const { Buffer } = await import("buffer");
  (window as Window & { Buffer?: typeof Buffer }).Buffer ??= Buffer;
  const [app] = await Promise.all([
    import("./App"),
    import("./styles.css"),
  ]);
  return app;
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("Perihelion could not find the #root element.");
}

const route = resolveRoute(location, sandboxAvailable());
const loanEvidencePage =
  route === "/app" && new URLSearchParams(location.search).has("loan");
if (location.pathname === "/") {
  if (route === "/app")
    history.replaceState(null, "", "/app" + location.search + location.hash);
  else
    window.addEventListener("hashchange", () => {
      if (resolveRoute(location, sandboxAvailable()) === "/app")
        location.replace("/app" + location.search + location.hash);
    });
}

document.title = loanEvidencePage
  ? loanEvidenceMeta.title
  : documentTitle(route);

if (route) {
  const { description, image } = loanEvidencePage
    ? loanEvidenceMeta
    : metadata(route);
  const meta =
    document.querySelector<HTMLMetaElement>('meta[name="description"]') ??
    document.createElement("meta");
  meta.name = "description";
  meta.content = description;
  document.head.append(meta);
  const existingCanonical =
    document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  const origin = configuredOrigin(
    existingCanonical?.getAttribute("href"),
    location.origin,
  );
  const canonical = existingCanonical ?? document.createElement("link");
  canonical.rel = "canonical";
  canonical.href = new URL(route === "/" ? "/" : route, origin).href;
  if (!existingCanonical) document.head.append(canonical);
  const imageUrl = new URL(image, origin).href;
  for (const [name, value] of Object.entries({
    title: document.title,
    description,
    url: canonical.href,
    image: imageUrl,
  })) {
    const tag =
      document.querySelector<HTMLMetaElement>(
        'meta[property="og:' + name + '"]',
      ) ?? document.createElement("meta");
    tag.setAttribute("property", "og:" + name);
    tag.content = value;
    document.head.append(tag);
  }
  for (const [name, value] of Object.entries({
    card: "summary_large_image",
    image: imageUrl,
  })) {
    const tag =
      document.querySelector<HTMLMetaElement>(
        'meta[name="twitter:' + name + '"]',
      ) ?? document.createElement("meta");
    tag.setAttribute("name", "twitter:" + name);
    tag.content = value;
    document.head.append(tag);
  }
}

async function loadPage() {
  if (route === "/app") {
    if (new URLSearchParams(location.search).has("loan")) {
      await import("./styles.css");
      const { default: LoanEvidencePage } = await import("./LoanEvidence");
      return <LoanEvidencePage />;
    }
    const { default: App } = await loadConsole();
    return <App />;
  }
  if (route === "/try") {
    const pages = import.meta.glob("./sandbox/Sandbox.tsx");
    const loadPage = pages["./sandbox/Sandbox.tsx"];
    const { Site } = await import("./Site");
    const { default: NotFound } = await import("./pages/NotFound");
    if (!loadPage) {
      return (
        <Site route={null}>
          <NotFound />
        </Site>
      );
    }
    const { Buffer } = await import("buffer");
    (window as Window & { Buffer?: typeof Buffer }).Buffer ??= Buffer;
    import.meta.glob("./sandbox/sandbox.css", { eager: true });
    const loaded = (await loadPage()) as { default: ComponentType };
    const Sandbox = loaded.default;
    return (
      <Site route={null}>
        <main id="content" tabIndex={-1} className="try-page">
          <Sandbox />
        </main>
      </Site>
    );
  }
  const { Site } = await import("./Site");
  if (!route) {
    const { default: NotFound } = await import("./pages/NotFound");
    return (
      <Site route={null}>
        <NotFound />
      </Site>
    );
  }
  const { default: Page } = await loaders[route]();
  return (
    <Site route={route}>
      <Page />
    </Site>
  );
}

const loaders: Record<string, () => Promise<{ default: ComponentType }>> = {
  "/": () => import("./Landing"),
  "/how-it-works": () => import("./pages/How"),
  "/security": () => import("./pages/Security"),
  "/economics": () => import("./pages/Economics"),
  "/market": () => import("./pages/Market"),
  "/docs": () => import("./pages/Docs"),
  "/status": () => import("./pages/Status"),
};

loadPage()
  .then((page) => createRoot(container).render(<StrictMode>{page}</StrictMode>))
  .catch(() => {
    container.textContent =
      "Perihelion could not load. Refresh the page to try again.";
  });
