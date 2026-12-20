import { afterEach, describe, expect, it, vi } from "vitest";

const hookRuntime = vi.hoisted(() => {
  const runtime = {
    current: null as { states: unknown[]; index: number } | null,
    useState<T>(initial: T | (() => T)) {
      if (!runtime.current) {
        throw new Error("useState called outside a test render");
      }
      const index = runtime.current.index++;
      if (index >= runtime.current.states.length) {
        runtime.current.states[index] =
          typeof initial === "function"
            ? (initial as () => T)()
            : initial;
      }
      const stateArray = runtime.current.states;
      const setState = (next: T | ((previous: T) => T)) => {
        const previous = stateArray[index] as T;
        stateArray[index] =
          typeof next === "function"
            ? (next as (previous: T) => T)(previous)
            : next;
      };
      return [stateArray[index] as T, setState] as const;
    },
  };
  return runtime;
});

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: hookRuntime.useState,
  };
});

import { createElement, type ReactElement, type ReactNode } from "react";
import { LegacySignerNotice } from "./LegacySignerNotice";

function memoryStorage(values: Record<string, string>): Storage {
  const entries = new Map(Object.entries(values));
  return {
    get length() {
      return entries.size;
    },
    key: (index) => [...entries.keys()][index] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      entries.set(key, value);
    },
    removeItem: (key) => {
      entries.delete(key);
    },
    clear: () => {
      entries.clear();
    },
  };
}

interface ButtonRecord {
  label: string;
  onClick?: () => void;
}

interface Rendered {
  text: string;
  buttons: ButtonRecord[];
}

function isElement(value: unknown): value is ReactElement<Record<string, unknown>> {
  return typeof value === "object" && value !== null && "type" in value;
}

function plainText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (isElement(node)) return plainText(node.props.children as ReactNode);
  return "";
}

function renderTree(
  node: ReactNode,
  path: string,
  states: Map<string, unknown[]>,
  rendered: Rendered,
): void {
  if (node === null || node === undefined || typeof node === "boolean") return;
  if (typeof node === "string" || typeof node === "number") {
    rendered.text += String(node);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((child, index) =>
      renderTree(child, `${path}.${index}`, states, rendered),
    );
    return;
  }
  if (!isElement(node)) return;
  if (typeof node.type === "function") {
    const component = node.type as (props: Record<string, unknown>) => ReactNode;
    const componentStates = states.get(path) ?? [];
    const previous = hookRuntime.current;
    hookRuntime.current = { states: componentStates, index: 0 };
    let output: ReactNode;
    try {
      output = component(node.props);
    } finally {
      hookRuntime.current = previous;
    }
    states.set(path, componentStates);
    renderTree(output, `${path}.out`, states, rendered);
    return;
  }
  if (typeof node.type === "symbol") {
    renderTree(
      node.props.children as ReactNode,
      `${path}.fragment`,
      states,
      rendered,
    );
    return;
  }
  if (node.type === "button") {
    rendered.buttons.push({
      label: plainText(node.props.children as ReactNode).trim(),
      onClick: node.props.onClick as (() => void) | undefined,
    });
  }
  renderTree(
    node.props.children as ReactNode,
    `${path}.children`,
    states,
    rendered,
  );
}

function renderRoot(root: ReactElement, states: Map<string, unknown[]>): Rendered {
  const rendered: Rendered = { text: "", buttons: [] };
  renderTree(root, "root", states, rendered);
  return rendered;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("legacy signer recovery notice deletion", () => {
  it("retains the notice and shows an error when deleting the old record fails", () => {
    const legacy = {
      borrower: { mode: "imported" as const, secret: "SLEGACY" },
    };
    const store = memoryStorage({
      "perihelion.v1.signers": JSON.stringify(legacy),
    });
    store.removeItem = () => {};
    vi.stubGlobal("window", {
      localStorage: store,
      confirm: () => true,
    });
    const states = new Map<string, unknown[]>();
    const root = createElement(LegacySignerNotice, {
      scope: "testnet.cover.pool",
      networkLabel: "Testnet",
      canRecoverPreviousTestnet: true,
      onRecovered: () => {},
    });

    const before = renderRoot(root, states);
    expect(before.text).toContain("Old unscoped signers found");
    const removeButton = before.buttons.find(
      (button) => button.label === "Delete old signers",
    );
    expect(removeButton?.onClick).toBeTypeOf("function");
    removeButton?.onClick?.();

    const after = renderRoot(root, states);
    expect(after.text).toContain("Old unscoped signers found");
    expect(after.text).toContain("could not be removed");
    expect(store.getItem("perihelion.v1.signers")).toBe(JSON.stringify(legacy));
  });

  it("dismisses the notice only after the old record is verified absent", () => {
    const store = memoryStorage({
      "perihelion.v1.signers": JSON.stringify({
        borrower: { mode: "imported", secret: "SLEGACY" },
      }),
    });
    vi.stubGlobal("window", {
      localStorage: store,
      confirm: () => true,
    });
    const states = new Map<string, unknown[]>();
    const root = createElement(LegacySignerNotice, {
      scope: "testnet.cover.pool",
      networkLabel: "Testnet",
      canRecoverPreviousTestnet: true,
      onRecovered: () => {},
    });
    const before = renderRoot(root, states);
    before.buttons
      .find((button) => button.label === "Delete old signers")
      ?.onClick?.();
    const after = renderRoot(root, states);
    expect(after.text).not.toContain("Old unscoped signers found");
    expect(store.getItem("perihelion.v1.signers")).toBeNull();
  });
});
