/**
 * Header wallet control tests. No DOM environment or Testing Library is in
 * devDependencies, so this file keeps the repository's local hook harness:
 * a small element walker renders the component, runs effects after host refs
 * are attached, and drives re-renders through the fake React hooks.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hookRuntime = vi.hoisted(() => {
  const runtime = {
    current: null as {
      states: unknown[];
      stateIndex: number;
      refs: Array<{ current: unknown }>;
      refIndex: number;
      pendingEffects: Array<{
        fn: () => void | (() => void);
        deps?: unknown[];
      }>;
    } | null,
  };

  function depsChanged(
    previous: unknown[] | undefined,
    next: unknown[] | undefined,
  ): boolean {
    if (!previous || !next || previous.length !== next.length) return true;
    return previous.some((value, index) => !Object.is(value, next[index]));
  }

  return { runtime, depsChanged };
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T,>(initial: T | (() => T)) => {
      const current = hookRuntime.runtime.current;
      if (!current) throw new Error("useState called outside a test render");
      const states = current.states;
      const index = current.stateIndex++;
      if (index >= states.length) {
        states[index] =
          typeof initial === "function"
            ? (initial as () => T)()
            : initial;
      }
      const setState = (next: T | ((previous: T) => T)) => {
        const previous = states[index] as T;
        states[index] =
          typeof next === "function"
            ? (next as (previous: T) => T)(previous)
            : next;
      };
      return [states[index] as T, setState] as const;
    },
    useRef: <T,>(initial: T) => {
      const current = hookRuntime.runtime.current;
      if (!current) throw new Error("useRef called outside a test render");
      const index = current.refIndex++;
      if (index >= current.refs.length) {
        current.refs[index] = { current: initial };
      }
      return current.refs[index] as { current: T };
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const current = hookRuntime.runtime.current;
      if (!current) throw new Error("useEffect called outside a test render");
      current.pendingEffects.push({ fn, deps });
    },
  };
});

const freighter = vi.hoisted(() => ({
  getAddress: vi.fn(),
  getNetwork: vi.fn(),
  requestAccess: vi.fn(),
  signTransaction: vi.fn(),
  signAuthEntry: vi.fn(),
  isConnected: vi.fn(),
}));

vi.mock("@stellar/freighter-api", () => freighter);

const chain = vi.hoisted(() => ({
  readWalletChain: vi.fn(),
}));

vi.mock("../lib/chain", () => chain);

import { Keypair } from "@stellar/stellar-sdk";
import {
  createElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { shortAddress } from "../lib/format";
import type { Deployment } from "../lib/deployment";
import type { WalletApi } from "../lib/useWallet";
import {
  freighterSigner,
  FREIGHTER_INSTALL_URL,
  localSigner,
} from "../lib/wallet";
import { WalletControl } from "./WalletControl";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const PUBLIC_PASSPHRASE = "Public Global Stellar Network ; September 2015";
const ADDRESS = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
const SHORT = shortAddress(ADDRESS);

const DEPLOYMENT: Deployment = {
  network: "testnet",
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: TESTNET_PASSPHRASE,
  friendbotUrl: "https://friendbot.stellar.org",
  contracts: {
    pool: "CCMOGYRS62B33N33PIJOHPUVVGEE4ZCLBFFRTRBJWGO7LN3KQY6OHZK2",
    cover: "CBDCKAM7MNRFYRZTW744GW7452FEZ2WGG42WHESKEFQXZXAXVKPIJ3AW",
    note: "CAHGCS5O3SGQ3FORDGAVZTLY2S5HVUC3UGYCYYLAZXH2BVNE4CSMNDDD",
    gated: "CBJPS6B7DWTFDLK6KJRXF6BJDFB6L7SZL7NVTCTYVQVVQPOF3BC4A7SB",
    usdc: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
  },
  loans: [],
  titleEscrows: [],
};

function makeWallet(overrides: Partial<WalletApi> = {}): WalletApi {
  const connectFreighter = vi.fn(async () => ({ ok: true }));
  return {
    slots: {},
    slotsError: null,
    activeRole: "borrower",
    setActiveRole: () => undefined,
    signersByRole: {
      borrower: null,
      buyer: null,
      issuer: null,
      liquidator: null,
      stranger: null,
    },
    activeSigner: null,
    freighterStatus: {
      address: null,
      networkPassphrase: null,
      network: null,
      error: null,
    },
    activeSignerIssue: null,
    issueForRole: () => null,
    generateLocalKey: () => undefined,
    importSecret: () => ({ ok: true }),
    connectFreighter,
    clearSigner: () => undefined,
    resolveSigner: () => null,
    ...overrides,
  };
}

interface EffectRecord {
  deps?: unknown[];
  cleanup?: () => void;
}

interface HookStore {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  effects: EffectRecord[];
  pendingEffects: Array<{ fn: () => void | (() => void); deps?: unknown[] }>;
}

function createStore(): HookStore {
  return { states: [], refs: [], effects: [], pendingEffects: [] };
}

interface FakeElement {
  focus: ReturnType<typeof vi.fn>;
  contains: ReturnType<typeof vi.fn>;
}

interface ButtonRecord {
  label: string;
  onClick?: () => void;
  disabled: boolean;
  title?: string;
  ariaLabel?: string;
  ariaExpanded?: boolean;
  ariaControls?: string;
  element: FakeElement;
}

interface AnchorRecord {
  href?: string;
  text: string;
}

interface AlertRecord {
  text: string;
  title?: string;
}

interface PanelRecord {
  id: string;
  role?: string;
  ariaLabelledBy?: string;
}

type KeyDownHandler = (event: {
  key: string;
  stopPropagation: () => void;
}) => void;

interface Rendered {
  text: string;
  buttons: ButtonRecord[];
  anchors: AnchorRecord[];
  alerts: AlertRecord[];
  panel?: PanelRecord;
  keyDown?: KeyDownHandler;
}

function isElement(
  value: unknown,
): value is ReactElement<Record<string, unknown>> {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    "props" in value
  );
}

function plainText(node: ReactNode): string {
  if (
    node === null ||
    node === undefined ||
    typeof node === "boolean"
  ) {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (isElement(node)) {
    return plainText(node.props.children as ReactNode);
  }
  return "";
}

function renderTree(
  node: ReactNode,
  path: string,
  stores: Map<string, HookStore>,
  rendered: Rendered,
): void {
  if (
    node === null ||
    node === undefined ||
    typeof node === "boolean"
  ) {
    return;
  }
  if (typeof node === "string" || typeof node === "number") {
    rendered.text += String(node);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((child, index) =>
      renderTree(child, `${path}.${index}`, stores, rendered),
    );
    return;
  }
  if (!isElement(node)) return;
  if (typeof node.type === "function") {
    const store = stores.get(path) ?? createStore();
    stores.set(path, store);
    const previous = hookRuntime.runtime.current;
    store.pendingEffects = [];
    hookRuntime.runtime.current = {
      states: store.states,
      stateIndex: 0,
      refs: store.refs,
      refIndex: 0,
      pendingEffects: store.pendingEffects,
    };
    let output: ReactNode;
    try {
      const component = node.type as (
        props: Record<string, unknown>,
      ) => ReactNode;
      output = component(node.props);
    } finally {
      hookRuntime.runtime.current = previous;
    }
    renderTree(output, `${path}.out`, stores, rendered);
    store.pendingEffects.forEach((effect, index) => {
      const last = store.effects[index];
      const next: EffectRecord = {
        deps: effect.deps,
        cleanup: last?.cleanup,
      };
      store.effects[index] = next;
      if (
        !last ||
        hookRuntime.depsChanged(last.deps, effect.deps)
      ) {
        last?.cleanup?.();
        const cleanup = effect.fn();
        next.cleanup =
          typeof cleanup === "function" ? cleanup : undefined;
      }
    });
    return;
  }
  if (typeof node.type === "symbol") {
    renderTree(
      node.props.children as ReactNode,
      `${path}.fragment`,
      stores,
      rendered,
    );
    return;
  }
  const props = node.props;
  const element: FakeElement = {
    focus: vi.fn(),
    contains: vi.fn(() => false),
  };
  const ref = props.ref;
  if (
    ref &&
    typeof ref === "object" &&
    "current" in ref
  ) {
    (ref as { current: unknown }).current = element;
  }
  const className =
    typeof props.className === "string" ? props.className : "";
  const classList = className.split(/\s+/);
  if (node.type === "div" && typeof props.onKeyDown === "function") {
    rendered.keyDown = props.onKeyDown as KeyDownHandler;
  }
  if (node.type === "div" && classList.includes("wallet-error")) {
    rendered.alerts.push({
      text: plainText(props.children as ReactNode),
      title:
        typeof props.title === "string" ? props.title : undefined,
    });
  }
  if (node.type === "section" && props.id === "wallet-panel") {
    rendered.panel = {
      id: "wallet-panel",
      role: typeof props.role === "string" ? props.role : undefined,
      ariaLabelledBy:
        typeof props["aria-labelledby"] === "string"
          ? props["aria-labelledby"]
          : undefined,
    };
  }
  if (node.type === "button") {
    const onClick = props.onClick;
    rendered.buttons.push({
      label: plainText(props.children as ReactNode).trim(),
      onClick:
        typeof onClick === "function"
          ? () => (onClick as () => void)()
          : undefined,
      disabled: props.disabled === true,
      title:
        typeof props.title === "string" ? props.title : undefined,
      ariaLabel:
        typeof props["aria-label"] === "string"
          ? props["aria-label"]
          : undefined,
      ariaExpanded:
        typeof props["aria-expanded"] === "boolean"
          ? props["aria-expanded"]
          : undefined,
      ariaControls:
        typeof props["aria-controls"] === "string"
          ? props["aria-controls"]
          : undefined,
      element,
    });
  }
  if (node.type === "a") {
    rendered.anchors.push({
      href: typeof props.href === "string" ? props.href : undefined,
      text: plainText(props.children as ReactNode),
    });
  }
  renderTree(
    props.children as ReactNode,
    `${path}.children`,
    stores,
    rendered,
  );
}

function renderRoot(
  root: ReactElement,
  stores: Map<string, HookStore>,
): Rendered {
  const rendered: Rendered = {
    text: "",
    buttons: [],
    anchors: [],
    alerts: [],
  };
  renderTree(root, "root", stores, rendered);
  return rendered;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 30; index += 1) {
    await Promise.resolve();
  }
}

async function clickButton(
  root: ReactElement,
  stores: Map<string, HookStore>,
  rendered: Rendered,
  match: string | ((button: ButtonRecord) => boolean),
): Promise<Rendered> {
  const button = rendered.buttons.find((item) =>
    typeof match === "function" ? match(item) : item.label === match,
  );
  if (!button?.onClick) {
    throw new Error(
      `Button not found: ${typeof match === "string" ? match : "matcher"}`,
    );
  }
  button.onClick();
  await settle();
  renderRoot(root, stores);
  await settle();
  return renderRoot(root, stores);
}

let documentListeners: Map<string, Set<(event: unknown) => void>>;
let windowListeners: Map<string, Set<(event: unknown) => void>>;

function dispatchEscape(rendered: Rendered): void {
  if (!rendered.keyDown) throw new Error("Keydown handler not found");
  rendered.keyDown({ key: "Escape", stopPropagation: () => undefined });
}

function dispatchPointerDown(): void {
  for (const listener of [...(documentListeners.get("pointerdown") ?? [])]) {
    listener({ target: {} });
  }
}

async function dispatchFocus(): Promise<void> {
  for (const listener of [...(windowListeners.get("focus") ?? [])]) {
    listener({});
  }
  await settle();
}

function stubEventTarget(
  map: Map<string, Set<(event: unknown) => void>>,
): {
  addEventListener: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener: (type: string, listener: (event: unknown) => void) => void;
} {
  return {
    addEventListener: (type, listener) => {
      const listeners = map.get(type) ?? new Set();
      listeners.add(listener);
      map.set(type, listeners);
    },
    removeEventListener: (type, listener) => {
      map.get(type)?.delete(listener);
    },
  };
}

beforeEach(() => {
  documentListeners = new Map();
  windowListeners = new Map();
  vi.stubGlobal("document", stubEventTarget(documentListeners));
  vi.stubGlobal("window", stubEventTarget(windowListeners));
  for (const mock of Object.values(freighter)) mock.mockReset();
  freighter.isConnected.mockResolvedValue({ isConnected: true });
  freighter.requestAccess.mockResolvedValue({ address: ADDRESS });
  freighter.getAddress.mockResolvedValue({ address: ADDRESS });
  freighter.getNetwork.mockResolvedValue({
    networkPassphrase: TESTNET_PASSPHRASE,
    network: "TESTNET",
  });
  chain.readWalletChain.mockReset();
  chain.readWalletChain.mockResolvedValue({
    address: ADDRESS,
    xlmFunded: true,
    gated: 100_0000000n,
    gatedTrustline: true,
    gatedAuthorized: true,
    usdc: 20_0000000n,
    usdcTrustline: true,
    note: 5_0000000n,
    noteTrustline: true,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("header wallet control", () => {
  it("renders a Connect wallet button while disconnected", () => {
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    const rendered = renderRoot(root, stores);
    expect(rendered.text).toContain("Connect wallet");
    expect(rendered.text).not.toContain(SHORT);
    expect(chain.readWalletChain).not.toHaveBeenCalled();
  });

  it("disables the button with Reading network… until the mode is known", () => {
    const wallet = makeWallet();
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: null,
    });
    let rendered = renderRoot(root, stores);
    expect(rendered.text).toContain("Reading network…");
    expect(rendered.buttons).toHaveLength(1);
    expect(rendered.buttons[0]?.disabled).toBe(true);
    expect(rendered.buttons[0]?.onClick).toBeUndefined();
    expect(wallet.connectFreighter).not.toHaveBeenCalled();
    expect(freighter.isConnected).not.toHaveBeenCalled();
    expect(chain.readWalletChain).not.toHaveBeenCalled();

    rendered = renderRoot(
      createElement(WalletControl, {
        wallet,
        deployment: DEPLOYMENT,
        preview: true,
      }),
      stores,
    );
    expect(rendered.text).toContain("Connect wallet");
  });

  it("shows the short address with the full address in title and accessible name after connecting", async () => {
    const wallet = makeWallet();
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain(SHORT);
    const trigger = rendered.buttons.find(
      (button) => button.label === SHORT,
    );
    expect(trigger?.title).toBe(ADDRESS);
    expect(trigger?.ariaLabel).toContain(ADDRESS);
    expect(trigger?.ariaExpanded).toBe(true);
    expect(wallet.connectFreighter).not.toHaveBeenCalled();
    expect(freighter.requestAccess).toHaveBeenCalledTimes(1);
  });

  it("tells the user to approve in Freighter while the access request is pending", async () => {
    freighter.requestAccess.mockReturnValue(new Promise(() => undefined));
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain("Approve in Varial…");
    expect(rendered.text).not.toContain("Connecting…");
    expect(rendered.text).not.toContain(SHORT);
  });

  it("says Freighter is missing and links to the install page", async () => {
    freighter.isConnected.mockResolvedValue({ isConnected: false });
    const wallet = makeWallet();
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain("Varial (formerly Freighter) is not installed");
    expect(
      rendered.anchors.some(
        (anchor) => anchor.href === FREIGHTER_INSTALL_URL,
      ),
    ).toBe(true);
    expect(freighter.requestAccess).not.toHaveBeenCalled();
    expect(wallet.connectFreighter).not.toHaveBeenCalled();
    expect(rendered.text).not.toContain(SHORT);
  });

  it("refuses a Freighter network mismatch with short copy and passphrases only in the title", async () => {
    freighter.getNetwork.mockResolvedValue({
      networkPassphrase: PUBLIC_PASSPHRASE,
      network: "PUBLIC",
    });
    const wallet = makeWallet();
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.alerts).toHaveLength(1);
    expect(rendered.alerts[0]?.text).toContain(
      "Varial (formerly Freighter) is on Stellar Mainnet. Switch it to Stellar Testnet and connect again.",
    );
    expect(rendered.alerts[0]?.title).toContain(TESTNET_PASSPHRASE);
    expect(rendered.alerts[0]?.title).toContain(PUBLIC_PASSPHRASE);
    expect(rendered.text).not.toContain(TESTNET_PASSPHRASE);
    expect(rendered.text).not.toContain(PUBLIC_PASSPHRASE);
    expect(
      rendered.buttons.some((button) => button.label === "Connect wallet"),
    ).toBe(true);
    expect(rendered.buttons.some((button) => button.label === SHORT)).toBe(false);
    expect(rendered.text).not.toContain("Signing opens when the covered market deploys");
    expect(wallet.connectFreighter).not.toHaveBeenCalled();
  });

  it("shows the read failure copy when preview mode came from a failed overview read", async () => {
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: "overview-read-failed",
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain(
      "Testnet is not answering, so this page is read-only until it loads.",
    );
    expect(rendered.text).not.toContain(
      "Signing opens when the covered market deploys",
    );
    expect(rendered.text).not.toContain("sends no transactions");
  });

  it("shows preview notice, live reads and an exact action button set", async () => {
    const wallet = makeWallet();
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain(
      "Signing opens when the covered market deploys on testnet after the 26 Dec reserve unlock. Until then this page reads chain state only and sends no transactions.",
    );
    expect(chain.readWalletChain).toHaveBeenCalledWith(DEPLOYMENT, ADDRESS);
    expect(rendered.text).toContain("funded");
    expect(rendered.text).toContain("100.00");
    expect(rendered.text).toContain("authorized");
    expect(rendered.text).toContain("20.00");
    expect(rendered.text).toContain("5.00");
    expect(wallet.connectFreighter).not.toHaveBeenCalled();
    expect(rendered.buttons.map((button) => button.label)).toEqual([
      SHORT,
      "Fund XLM (Friendbot)",
      "Disconnect",
    ]);
    expect(rendered.panel).toEqual({
      id: "wallet-panel",
      role: undefined,
      ariaLabelledBy: "wallet-panel-title",
    });
    const trigger = rendered.buttons.find((button) => button.label === SHORT);
    expect(trigger?.ariaControls).toBe("wallet-panel");
  });

  it("shows reading… while chain reads load and unknown only after settled nulls", async () => {
    chain.readWalletChain.mockReturnValue(new Promise(() => undefined));
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain("reading…");
    expect(rendered.text).not.toContain("unknown");
  });

  it("shows unknown instead of guessed values when chain reads are unavailable", async () => {
    chain.readWalletChain.mockResolvedValue({
      address: ADDRESS,
      xlmFunded: null,
      gated: null,
      gatedTrustline: null,
      gatedAuthorized: null,
      usdc: null,
      usdcTrustline: null,
      note: null,
      noteTrustline: null,
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain("unknown");
    expect(rendered.text).not.toContain("reading…");
    expect(rendered.text).not.toContain("0.00");
  });

  it("labels a deauthorized GATED balance as deauthorized", async () => {
    chain.readWalletChain.mockResolvedValue({
      address: ADDRESS,
      xlmFunded: true,
      gated: null,
      gatedTrustline: true,
      gatedAuthorized: false,
      usdc: null,
      usdcTrustline: false,
      note: null,
      noteTrustline: null,
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain("deauthorized");
    expect(rendered.text).toContain("no trustline");
    expect(rendered.text).not.toContain("0.00");
  });

  it("calls connectFreighter with the active role in console mode", async () => {
    const wallet = makeWallet({ activeRole: "buyer" });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: false,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(wallet.connectFreighter).toHaveBeenCalledWith("buyer");
    expect(wallet.connectFreighter).toHaveBeenCalledTimes(1);

    wallet.activeSigner = freighterSigner(ADDRESS, TESTNET_PASSPHRASE);
    rendered = renderRoot(root, stores);
    expect(rendered.text).toContain(SHORT);
    expect(rendered.text).not.toContain(
      "Signing opens when the covered market deploys",
    );
  });

  it("keeps a console signer issue silent until Connect is clicked", async () => {
    const issue = `Varial (formerly Freighter) network mismatch: this app is bound to "${TESTNET_PASSPHRASE}", but Freighter reports "${PUBLIC_PASSPHRASE}" (PUBLIC). Switch Freighter's network before signing.`;
    const wallet = makeWallet({
      slots: { borrower: { mode: "freighter", address: ADDRESS } },
      activeSigner: freighterSigner(ADDRESS, TESTNET_PASSPHRASE),
      activeSignerIssue: issue,
      freighterStatus: {
        address: ADDRESS,
        networkPassphrase: PUBLIC_PASSPHRASE,
        network: "PUBLIC",
        error: null,
      },
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: false,
    });
    let rendered = renderRoot(root, stores);
    expect(rendered.buttons.some((button) => button.label === SHORT)).toBe(false);
    expect(rendered.alerts).toHaveLength(0);
    const blocked = rendered.buttons.find(
      (button) => button.label === "Varial blocked",
    );
    expect(blocked?.title).toBe(
      "Varial (formerly Freighter) is on Stellar Mainnet. Switch it to Stellar Testnet and connect again.",
    );

    rendered = await clickButton(root, stores, rendered, "Varial blocked");
    expect(rendered.alerts).toHaveLength(1);
    expect(rendered.alerts[0]?.text).toContain(
      "Varial (formerly Freighter) is on Stellar Mainnet. Switch it to Stellar Testnet and connect again.",
    );
    expect(rendered.alerts[0]?.title).toContain(TESTNET_PASSPHRASE);
    expect(rendered.text).not.toContain(TESTNET_PASSPHRASE);
    expect(rendered.text).not.toContain(PUBLIC_PASSPHRASE);

    wallet.activeSignerIssue = null;
    rendered = renderRoot(root, stores);
    expect(rendered.alerts).toHaveLength(0);
    expect(rendered.buttons.some((button) => button.label === SHORT)).toBe(true);
  });

  it("shows a console signer issue after the trigger has been opened", async () => {
    const issue = `Varial (formerly Freighter) network mismatch: this app is bound to "${TESTNET_PASSPHRASE}", but Freighter reports "${PUBLIC_PASSPHRASE}" (PUBLIC). Switch Freighter's network before signing.`;
    const wallet = makeWallet({
      slots: { borrower: { mode: "freighter", address: ADDRESS } },
      activeSigner: freighterSigner(ADDRESS, TESTNET_PASSPHRASE),
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: false,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(
      root,
      stores,
      rendered,
      (button) => button.title === ADDRESS,
    );
    wallet.activeSignerIssue = issue;
    wallet.freighterStatus = {
      address: ADDRESS,
      networkPassphrase: PUBLIC_PASSPHRASE,
      network: "PUBLIC",
      error: null,
    };
    rendered = renderRoot(root, stores);
    expect(rendered.alerts).toHaveLength(1);
    expect(rendered.alerts[0]?.text).toContain(
      "Varial (formerly Freighter) is on Stellar Mainnet. Switch it to Stellar Testnet and connect again.",
    );
  });

  it("surfaces a notice returned by console connectFreighter without showing connected", async () => {
    const issue = `Varial (formerly Freighter) network mismatch: this app is bound to "${TESTNET_PASSPHRASE}", but Freighter reports "${PUBLIC_PASSPHRASE}" (PUBLIC). Switch Freighter's network before signing.`;
    const wallet = makeWallet({
      freighterStatus: {
        address: ADDRESS,
        networkPassphrase: PUBLIC_PASSPHRASE,
        network: "PUBLIC",
        error: null,
      },
    });
    wallet.connectFreighter = vi.fn(async () => {
      wallet.activeSigner = freighterSigner(ADDRESS, TESTNET_PASSPHRASE);
      wallet.activeSignerIssue = issue;
      return { ok: true, notice: issue };
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: false,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.buttons.some((button) => button.label === SHORT)).toBe(false);
    expect(rendered.alerts[0]?.text).toContain(
      "Varial (formerly Freighter) is on Stellar Mainnet. Switch it to Stellar Testnet and connect again.",
    );
    expect(rendered.alerts[0]?.title).toContain(PUBLIC_PASSPHRASE);
    expect(rendered.text).not.toContain(PUBLIC_PASSPHRASE);
  });

  it("does not carry a previous address's balances over to a new signer", async () => {
    const other = Keypair.random().publicKey();
    const wallet = makeWallet({
      slots: { borrower: { mode: "freighter", address: ADDRESS } },
      activeSigner: freighterSigner(ADDRESS, TESTNET_PASSPHRASE),
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: false,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(
      root,
      stores,
      rendered,
      (button) => button.title === ADDRESS,
    );
    expect(rendered.text).toContain("100.00");
    wallet.activeSigner = freighterSigner(other, TESTNET_PASSPHRASE);
    rendered = renderRoot(root, stores);
    expect(rendered.text).not.toContain("100.00");
    expect(rendered.text).toContain("reading…");
  });

  it("labels a local or imported console slot as Browser key and omits Disconnect", async () => {
    const keypair = Keypair.random();
    const signer = localSigner(
      keypair.secret(),
      TESTNET_PASSPHRASE,
      "local",
    );
    const wallet = makeWallet({
      slots: {
        borrower: { mode: "local", secret: keypair.secret() },
      },
      activeSigner: signer,
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: false,
    });
    let rendered = renderRoot(root, stores);
    expect(rendered.text).toContain(shortAddress(signer.address));
    expect(rendered.text).toContain("Browser key");
    const trigger = rendered.buttons.find(
      (button) => button.title === signer.address,
    );
    expect(trigger?.ariaLabel).toContain("Browser key");
    rendered = await clickButton(
      root,
      stores,
      rendered,
      (button) => button.title === signer.address,
    );
    expect(rendered.text).toContain("Browser key");
    expect(rendered.buttons.some((button) => button.label === "Disconnect")).toBe(
      false,
    );
    expect(
      rendered.buttons.some((button) => button.label === "Fund XLM (Friendbot)"),
    ).toBe(true);
    expect(wallet.connectFreighter).not.toHaveBeenCalled();
  });

  it("refuses a header Connect that would replace a browser key slot", async () => {
    const wallet = makeWallet({
      slots: {
        borrower: { mode: "imported", secret: "S-not-read-by-the-header" },
      },
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: false,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.alerts[0]?.text).toContain(
      "Change or remove it in the role's signer panel.",
    );
    expect(wallet.connectFreighter).not.toHaveBeenCalled();
    expect(freighter.isConnected).not.toHaveBeenCalled();
  });

  it("funds the connected testnet account through Friendbot", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    rendered = await clickButton(
      root,
      stores,
      rendered,
      "Fund XLM (Friendbot)",
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `https://friendbot.stellar.org?addr=${ADDRESS}`,
    );
    expect(rendered.text).toContain(
      "Friendbot funded this account with Stellar Testnet XLM for fees.",
    );
    expect(chain.readWalletChain).toHaveBeenCalledTimes(2);
  });

  it("disconnects preview mode and focuses the Connect wallet button", async () => {
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    const disconnect = rendered.buttons.find(
      (button) => button.label === "Disconnect",
    );
    if (!disconnect?.onClick) throw new Error("Disconnect button not found");
    disconnect.onClick();
    await settle();
    rendered = renderRoot(root, stores);
    expect(rendered.text).not.toContain(SHORT);
    expect(rendered.panel).toBeUndefined();
    const connect = rendered.buttons.find(
      (button) => button.label === "Connect wallet",
    );
    expect(connect?.element.focus).toHaveBeenCalledTimes(1);
  });

  it("closes the panel on Escape and returns focus to the trigger", async () => {
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain("Signing opens when the covered market deploys");
    const trigger = rendered.buttons.find(
      (button) => button.label === SHORT,
    );
    if (!trigger) throw new Error("connected trigger not found");
    expect(trigger.ariaExpanded).toBe(true);
    expect(trigger.ariaControls).toBe("wallet-panel");

    dispatchEscape(rendered);
    await settle();
    rendered = renderRoot(root, stores);
    expect(rendered.text).not.toContain("Signing opens when the covered market deploys");
    expect(trigger.element.focus).toHaveBeenCalledTimes(1);
    const closedTrigger = rendered.buttons.find(
      (button) => button.label === SHORT,
    );
    expect(closedTrigger?.ariaExpanded).toBe(false);
    expect(closedTrigger?.ariaControls).toBeUndefined();
  });

  it("clears a mismatched network error with Dismiss or Escape", async () => {
    freighter.getNetwork.mockResolvedValue({
      networkPassphrase: PUBLIC_PASSPHRASE,
      network: "PUBLIC",
    });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.alerts).toHaveLength(1);
    rendered = await clickButton(root, stores, rendered, "Dismiss");
    expect(rendered.alerts).toHaveLength(0);

    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.alerts).toHaveLength(1);
    dispatchEscape(rendered);
    await settle();
    rendered = renderRoot(root, stores);
    expect(rendered.alerts).toHaveLength(0);
  });

  it("closes the panel on an outside pointerdown", async () => {
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.panel).toBeDefined();
    dispatchPointerDown();
    await settle();
    rendered = renderRoot(root, stores);
    expect(rendered.panel).toBeUndefined();
    const trigger = rendered.buttons.find((button) => button.label === SHORT);
    expect(trigger?.ariaExpanded).toBe(false);
  });

  it("rechecks the preview address on window focus", async () => {
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain(SHORT);
    freighter.getNetwork.mockResolvedValue({
      networkPassphrase: PUBLIC_PASSPHRASE,
      network: "PUBLIC",
    });
    await dispatchFocus();
    rendered = renderRoot(root, stores);
    expect(rendered.text).not.toContain(SHORT);
    expect(
      rendered.buttons.some((button) => button.label === "Connect wallet"),
    ).toBe(true);
    expect(rendered.alerts[0]?.text).toContain(
      "Varial (formerly Freighter) is on Stellar Mainnet. Switch it to Stellar Testnet and connect again.",
    );
    expect(rendered.text).not.toContain(PUBLIC_PASSPHRASE);
  });

  it("does not recheck the preview address on focus outside preview mode", async () => {
    const wallet = makeWallet();
    const stores = new Map<string, HookStore>();
    const previewRoot = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(previewRoot, stores);
    rendered = await clickButton(previewRoot, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain(SHORT);

    wallet.slots = { borrower: { mode: "freighter", address: ADDRESS } };
    wallet.activeSigner = freighterSigner(ADDRESS, TESTNET_PASSPHRASE);
    const consoleRoot = createElement(WalletControl, {
      wallet,
      deployment: DEPLOYMENT,
      preview: false,
    });
    rendered = renderRoot(consoleRoot, stores);
    expect(rendered.text).toContain(SHORT);

    freighter.getNetwork.mockResolvedValue({
      networkPassphrase: PUBLIC_PASSPHRASE,
      network: "PUBLIC",
    });
    await dispatchFocus();
    rendered = renderRoot(consoleRoot, stores);
    expect(rendered.alerts).toHaveLength(0);

    rendered = renderRoot(previewRoot, stores);
    expect(rendered.text).toContain(SHORT);
    expect(rendered.alerts).toHaveLength(0);
  });
});
