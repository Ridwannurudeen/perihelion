import { useCallback, useEffect, useState } from "react";
import {
  DEPLOYMENT_FILES,
  deploymentFileFor,
  isNetworkName,
  localDeploymentAvailable,
  parseDeploymentText,
  preferredNetwork,
  type DeploymentState,
  type NetworkName,
} from "../lib/deployment";
import { extractErrorMessage } from "../lib/errors";
import { readStoredValue, writeStoredValue } from "../lib/storage";

export type DeploymentLoadState = { status: "loading" } | DeploymentState;

function readQueryNetwork(): NetworkName | null {
  if (typeof window === "undefined") return null;
  try {
    const value = new URLSearchParams(window.location.search).get("network");
    return isNetworkName(value) ? value : null;
  } catch {
    return null;
  }
}

async function testnetFileExists(): Promise<boolean> {
  try {
    const response = await fetch(DEPLOYMENT_FILES.testnet, { cache: "no-store" });
    if (!response.ok) return false;
    const text = await response.text();
    return !/^\s*<!doctype html/i.test(text);
  } catch {
    return false;
  }
}

async function fetchDeployment(network: NetworkName): Promise<DeploymentState> {
  const file = deploymentFileFor(network);
  try {
    const response = await fetch(file, { cache: "no-store" });
    if (response.status === 404) return { status: "missing" };
    if (!response.ok) {
      return {
        status: "invalid",
        error: `Could not read ${file} (HTTP ${response.status}).`,
      };
    }
    const text = await response.text();
    if (/^\s*<!doctype html/i.test(text)) {
      // A static host without the file can answer with the SPA shell; that is
      // still "not deployed", never a valid deployment.
      return { status: "missing" };
    }
    const parsed = parseDeploymentText(text);
    if (parsed.status === "ready" && parsed.deployment.network !== network) {
      return {
        status: "invalid",
        error: `${file} describes the ${parsed.deployment.network} network, but this view expects ${network}.`,
      };
    }
    return parsed;
  } catch (error) {
    return {
      status: "invalid",
      error: `Could not load ${file}: ${extractErrorMessage(error)}`,
    };
  }
}

/**
 * Picks the active network and loads its deployment file. On a first visit
 * with no explicit choice it defaults to testnet when deployments/testnet.json
 * exists, otherwise local. An explicit switch (or ?network=local|testnet) is
 * remembered in localStorage.
 */
export function useDeployment(): {
  network: NetworkName | null;
  setNetwork: (network: NetworkName) => void;
  state: DeploymentLoadState;
  reload: () => void;
} {
  const [network, setNetworkState] = useState<NetworkName | null>(() =>
    preferredNetwork({
      query: readQueryNetwork(),
      stored: readStoredValue("network"),
      localAvailable: localDeploymentAvailable(),
    }),
  );
  const [state, setState] = useState<DeploymentLoadState>({ status: "loading" });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    async function resolve() {
      if (network === null) {
        setState({ status: "loading" });
        const hasTestnet = await testnetFileExists();
        if (cancelled) return;
        setNetworkState(hasTestnet ? "testnet" : "local");
        return;
      }
      setState({ status: "loading" });
      const next = await fetchDeployment(network);
      if (!cancelled) setState(next);
    }
    void resolve();
    return () => {
      cancelled = true;
    };
  }, [network, tick]);

  const setNetwork = useCallback((next: NetworkName) => {
    if (next === "local" && !localDeploymentAvailable()) return;
    writeStoredValue("network", next);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("network", next);
      window.history.replaceState(null, "", url.toString());
    } catch {
      // History is optional in sandboxed frames; the state switch still works.
    }
    setNetworkState(next);
  }, []);

  return {
    network,
    setNetwork,
    state,
    reload: () => setTick((value) => value + 1),
  };
}
