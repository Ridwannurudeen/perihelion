/// <reference types="vite/client" />

declare const __EVIDENCE__: unknown;
declare const __LOAN_EVIDENCE__: unknown;
declare const __EARN_LOANS__: unknown;
declare const __RUN_LOANS__: import("./lib/run-loans").RunLoans;
declare const __TITLE_HISTORY__: unknown;
declare const __SAVED_EVENTS__: unknown;
declare const __SITE_REPO_URL__: string;
declare const __TESTNET_PROOFS__: import("./lib/liveProof").LiveProofReads | null;
declare const __LOCAL_DEPLOYMENT__: boolean;
declare const __SANDBOX_AVAILABLE__: boolean | "local";
declare const __SANDBOX_MARKETS__: Record<string, unknown>;
declare const __PRICE_PANEL_FIXTURE__: unknown;
declare const __MARKET_FILE__: "testnet.json" | "fresh.json";
declare const __DEPLOYMENT_FILE__: string;
