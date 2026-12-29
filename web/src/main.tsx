import { StrictMode, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import {
  consoleMeta,
  documentTitle,
  loanEvidenceMeta,
  metadata,
  opensConsole,
  resolveRoute,
} from "./routes";
import { sandboxAvailable } from "./lib/site-features";
import { configuredOrigin } from "./lib/canonical";
import { loadChain, loadDrill, opensPracticeApp, practiceAppHere, wantsWorking } from "./app/available";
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
const appReady = practiceAppHere || sandboxAvailable();
const loanEvidencePage =
  route === "/app" && new URLSearchParams(location.search).has("loan");
const consolePage =
  route === "/app" &&
  !loanEvidencePage &&
  opensConsole(location, appReady);
const appMeta = loanEvidencePage
  ? loanEvidenceMeta
  : consolePage
    ? consoleMeta
    : null;
if (location.pathname === "/") {
  if (route === "/app")
    history.replaceState(null, "", "/app" + location.search + location.hash);
  else
    window.addEventListener("hashchange", () => {
      if (resolveRoute(location, sandboxAvailable()) === "/app")
        location.replace("/app" + location.search + location.hash);
    });
}
if (route === "/app" && !appMeta)
  window.addEventListener("hashchange", () => {
    if (opensConsole(location, true)) location.reload();
  });

document.title = appMeta?.title ?? documentTitle(route);

if (route) {
  const { description, image } = appMeta ?? metadata(route);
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
  if (loanEvidencePage) {
    await import("./styles.css");
    const { default: LoanEvidencePage } = await import("./LoanEvidence");
    return <LoanEvidencePage />;
  }
  if (consolePage) {
    const { default: App } = await loadConsole();
    return <App />;
  }
  if (route === "/app" && opensPracticeApp(location.search)) {
    // Install Buffer before evaluating the Stellar client.
    const { Buffer } = await import("buffer");
    (window as Window & { Buffer?: typeof Buffer }).Buffer ??= Buffer;
    const [{ PracticeApp }, { Site }, chain, drill] = await Promise.all([
      import("./app/PracticeApp"),
      import("./Site"),
      loadChain(location.search),
      loadDrill(location.search),
      import("./app/app.css"),
    ]);
    if (chain)
      return (
        <Site route={route}>
          <PracticeApp
            chain={chain}
            drill={drill && <drill.Screen connect={drill.connect} />}
            working={wantsWorking(location.search)}
          />
        </Site>
      );
  }
  // Builds without a sandbox market leave these pages out of the bundle.
  if (__SANDBOX_AVAILABLE__ && (route === "/try" || route === "/app")) {
    // Install Buffer before evaluating the generated Stellar bindings.
    const { Buffer } = await import("buffer");
    (window as Window & { Buffer?: typeof Buffer }).Buffer ??= Buffer;
    const [{ default: Sandbox }, { Site }] = await Promise.all([
      import("./sandbox/Sandbox"),
      import("./Site"),
      import("./sandbox/sandbox.css"),
    ]);
    return (
      <Site route={route}>
        <Sandbox face={route === "/app" ? "borrower" : "issuer"} />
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
