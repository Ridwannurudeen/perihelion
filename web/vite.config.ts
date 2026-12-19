import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DEPLOYMENT_ROUTE = "/deployments/testnet.json";
const deploymentFile = fileURLToPath(
  new URL("../deployments/testnet.json", import.meta.url),
);

function readDeployment(): Buffer | null {
  return existsSync(deploymentFile) ? readFileSync(deploymentFile) : null;
}

/**
 * Serve `../deployments/testnet.json` (written by the ops lane at the repo
 * root) in dev and preview, and copy it into the build when it exists. When
 * the file is missing the route answers 404 so the app can show its honest
 * "not deployed yet" screen.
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
    if ((req.url ?? "").split("?")[0] !== DEPLOYMENT_ROUTE) {
      next();
      return;
    }
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const body = readDeployment();
    if (body === null) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_deployed" }));
      return;
    }
    res.statusCode = 200;
    res.end(body);
  };

  return {
    name: "tidelock-deployment-file",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
    generateBundle() {
      const body = readDeployment();
      if (body === null) {
        this.warn(
          `../deployments/testnet.json is not there yet; the build will show the not-deployed state until ops writes it and the app is rebuilt.`,
        );
        return;
      }
      this.emitFile({
        type: "asset",
        fileName: "deployments/testnet.json",
        source: body,
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), deploymentFilePlugin()],
});
