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

import {
  createElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { shortAddress } from "../lib/format";
import type { Deployment } from "../lib/deployment";
import type { WalletApi } from "../lib/useWallet";
import { freighterSigner, FREIGHTER_INSTALL_URL } from "../lib/wallet";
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
}

interface ButtonRecord {
  label: string;
  onClick?: () => void;
  disabled: boolean;
  title?: string;
  ariaLabel?: string;
  ariaExpanded?: boolean;
  element: FakeElement;
}

interface AnchorRecord {
  href?: string;
  text: string;
}

interface Rendered {
  text: string;
  buttons: ButtonRecord[];
  anchors: AnchorRecord[];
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
    renderTree(output, `${path}.out`, stores, rendered);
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
  const element: FakeElement = { focus: vi.fn() };
  const ref = props.ref;
  if (
    ref &&
    typeof ref === "object" &&
    "current" in ref
  ) {
    (ref as { current: unknown }).current = element;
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
  const rendered: Rendered = { text: "", buttons: [], anchors: [] };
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
  const first = renderRoot(root, stores);
  await settle();
  return renderRoot(root, stores);
}

let documentListeners: Map<string, Set<(event: unknown) => void>>;

function dispatchEscape(): void {
  for (const listener of [...(documentListeners.get("keydown") ?? [])]) {
    listener({ key: "Escape", stopPropagation: () => undefined });
  }
}

beforeEach(() => {
  documentListeners = new Map();
  vi.stubGlobal("document", {
    addEventListener: (
      type: string,
      listener: (event: unknown) => void,
    ) => {
      const listeners = documentListeners.get(type) ?? new Set();
      listeners.add(listener);
      documentListeners.set(type, listeners);
    },
    removeEventListener: (
      type: string,
      listener: (event: unknown) => void,
    ) => {
      documentListeners.get(type)?.delete(listener);
    },
  });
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
  it("renders a Connected wallet button while disconnected", () => {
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

  it("shows the short address with the full address in title and accessible name after connecting", async () => {
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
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
  });

  it("says Freighter is missing and links to the install page", async () => {
    freighter.isConnected.mockResolvedValue({ isConnected: false });
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
      deployment: DEPLOYMENT,
      preview: true,
    });
    let rendered = renderRoot(root, stores);
    rendered = await clickButton(root, stores, rendered, "Connect wallet");
    expect(rendered.text).toContain("Freighter is not installed");
    expect(
      rendered.anchors.some(
        (anchor) => anchor.href === FREIGHTER_INSTALL_URL,
      ),
    ).toBe(true);
    expect(freighter.requestAccess).not.toHaveBeenCalled();
    expect(rendered.text).not.toContain(SHORT);
  });

  it("refuses a Freighter network mismatch and names both networks", async () => {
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
    expect(rendered.text).toContain(TESTNET_PASSPHRASE);
    expect(rendered.text).toContain(PUBLIC_PASSPHRASE);
    expect(rendered.buttons.some((button) => button.label === "Connect wallet")).toBe(true);
    expect(rendered.buttons.some((button) => button.label === SHORT)).toBe(false);
    expect(rendered.text).not.toContain("Signing opens when the covered market deploys");
  });

  it("shows the preview notice, live reads and no contract transaction action", async () => {
    const stores = new Map<string, HookStore>();
    const root = createElement(WalletControl, {
      wallet: makeWallet(),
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
    expect(rendered.buttons.some((button) => button.label === "Fund XLM (Friendbot)")).toBe(true);
    expect(rendered.buttons.some((button) => button.label === "Disconnect")).toBe(true);
    expect(
      rendered.buttons.some((button) =>
        /borrow|repay|supply|withdraw|mint|settle|redeem|open loan/i.test(
          button.label,
        ),
      ),
    ).toBe(false);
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

    dispatchEscape();
    await settle();
    rendered = renderRoot(root, stores);
    expect(rendered.text).not.toContain("Signing opens when the covered market deploys");
    expect(trigger.element.focus).toHaveBeenCalledTimes(1);
    const closedTrigger = rendered.buttons.find(
      (button) => button.label === SHORT,
    );
    expect(closedTrigger?.ariaExpanded).toBe(false);
  });
});
