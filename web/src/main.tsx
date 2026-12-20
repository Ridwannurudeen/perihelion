import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./fonts.css";

async function loadConsole() {
  // Install Buffer before evaluating the generated Stellar bindings.
  const { Buffer } = await import("buffer");
  (window as Window & { Buffer?: typeof Buffer }).Buffer ??= Buffer;
  const [app, storage] = await Promise.all([
    import("./App"),
    import("./lib/storage"),
    import("./styles.css"),
  ]);
  storage.migrateLegacyStorage();
  return app;
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("Perihelion could not find the #root element.");
}

function hasConsoleHash() {
  return location.hash === "#title" || location.hash === "#loans";
}

const { pathname, search } = window.location;
const consoleRoute =
  pathname === "/app" ||
  pathname === "/app/" ||
  new URLSearchParams(search).has("network") ||
  hasConsoleHash();

if (pathname === "/" && consoleRoute) {
  history.replaceState(null, "", "/app" + search + location.hash);
} else if (!consoleRoute) {
  window.addEventListener("hashchange", () => {
    if (hasConsoleHash()) location.replace("/app" + search + location.hash);
  });
}

const page = consoleRoute ? loadConsole() : import("./Landing");
page
  .then(({ default: Page }) => {
    createRoot(container).render(
      <StrictMode>
        <Page />
      </StrictMode>,
    );
  })
  .catch(() => {
    container.textContent =
      "Perihelion could not load. Refresh the page to try again.";
  });
