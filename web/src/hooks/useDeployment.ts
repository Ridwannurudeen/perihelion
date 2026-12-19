import { useEffect, useState } from "react";
import {
  DEPLOYMENT_URL,
  parseDeploymentText,
  type DeploymentState,
} from "../lib/deployment";
import { extractErrorMessage } from "../lib/errors";

export type DeploymentLoadState = { status: "loading" } | DeploymentState;

async function fetchDeployment(): Promise<DeploymentState> {
  try {
    const response = await fetch(DEPLOYMENT_URL, { cache: "no-store" });
    if (response.status === 404) return { status: "missing" };
    if (!response.ok) {
      return {
        status: "invalid",
        error: `Could not read deployments/testnet.json (HTTP ${response.status}).`,
      };
    }
    const text = await response.text();
    if (/^\s*<!doctype html/i.test(text)) {
      // A static host without the file can answer with the SPA shell; that is
      // still "not deployed", never a valid deployment.
      return { status: "missing" };
    }
    return parseDeploymentText(text);
  } catch (error) {
    return {
      status: "invalid",
      error: `Could not load deployments/testnet.json: ${extractErrorMessage(error)}`,
    };
  }
}

export function useDeployment(): {
  state: DeploymentLoadState;
  reload: () => void;
} {
  const [state, setState] = useState<DeploymentLoadState>({ status: "loading" });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    void fetchDeployment().then((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
    };
  }, [tick]);

  return {
    state,
    reload: () => setTick((value) => value + 1),
  };
}
