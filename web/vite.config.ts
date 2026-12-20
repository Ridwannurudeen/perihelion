import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEPLOYMENT_ROUTES: Record<string, string> = {
  "/deployments/testnet.json": fileURLToPath(
    new URL("../deployments/testnet.json", import.meta.url),
  ),
  "/deployments/local.json": fileURLToPath(
    new URL("../deployments/local.json", import.meta.url),
  ),
};

function readDeployment(route: string): Buffer | null {
  const file = DEPLOYMENT_ROUTES[route];
  if (!file) return null;
  return existsSync(file) ? readFileSync(file) : null;
}

/**
 * Serve `../deployments/testnet.json` (written by the ops lane) and
 * `../deployments/local.json` (written by `scripts/local/deploy.sh`) in dev
 * and preview, and copy each into the build when it exists. A missing file
 * answers 404 so the app can show its honest "not deployed yet" screen.
 */
function deploymentFilePlugin(): Plugin {
  const middleware = (
    req: { url?: string },
    res: {
      statusCode: number;
      setHeader: (name: string, value: string) => void;
      end: (body: string | Buffer) => void;
    },
    next: () => void,
  ) => {
    const route = (req.url ?? "").split("?")[0] ?? "";
    if (!(route in DEPLOYMENT_ROUTES)) {
      next();
      return;
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const body = readDeployment(route);
    if (body === null) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_deployed" }));
      return;
    }
    res.statusCode = 200;
    res.end(body);
  };

  return {
    name: "perihelion-deployment-files",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
    generateBundle() {
      let emitted = 0;
      for (const route of Object.keys(DEPLOYMENT_ROUTES)) {
        const body = readDeployment(route);
        if (body === null) continue;
        emitted += 1;
        this.emitFile({
          type: "asset",
          fileName: route.replace(/^\//, ""),
          source: body,
        });
      }
      if (emitted === 0) {
        this.warn(
          `no deployment files exist yet under ../deployments (${Object.values(
            DEPLOYMENT_ROUTES,
          )
            .map((path) => path.split(/[\\/]/).pop())
            .join(", ")}); the build will show the not-deployed state.`,
        );
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), deploymentFilePlugin()],
});
