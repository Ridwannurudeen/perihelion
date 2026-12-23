import { createContext, useContext, type ReactNode } from "react";
import {
  explorerAccountUrl,
  explorerContractUrl,
  explorerTxUrl,
  networkLabel,
  type Deployment,
  type NetworkName,
} from "./deployment";
import { deploymentFileDisplay } from "./market-file";

export interface NetworkInfo {
  network: NetworkName;
  label: string;
  file: string;
  deployment: Deployment;
  /** Null on the local network: there is no public explorer. */
  txUrl: (hash: string) => string | null;
  contractUrl: (id: string) => string | null;
  accountUrl: (id: string) => string | null;
}

const NetworkContext = createContext<NetworkInfo | null>(null);

export function NetworkProvider({
  deployment,
  children,
}: {
  deployment: Deployment;
  children: ReactNode;
}) {
  const network = deployment.network;
  const value: NetworkInfo = {
    network,
    label: networkLabel(network),
    file: "/" + deploymentFileDisplay(network),
    deployment,
    txUrl: (hash) => explorerTxUrl(network, hash),
    contractUrl: (id) => explorerContractUrl(network, id),
    accountUrl: (id) => explorerAccountUrl(network, id),
  };
  return (
    <NetworkContext.Provider value={value}>{children}</NetworkContext.Provider>
  );
}

export function useNetwork(): NetworkInfo {
  const value = useContext(NetworkContext);
  if (!value) {
    throw new Error("useNetwork must be used inside NetworkProvider");
  }
  return value;
}
