import type { FormEvent, ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsoleContext } from "../types";

const FIRST = "GD7XDWEJOMIGBITNIYUREUXWRD2ORV26BB5QZES4QYW4UFA4RFG3NNUU";
const SECOND = "GB7EDQHCMYZ2UTKU7MM5YOWAMP2FWRBXHO4FXXSRNKY6JTYTNC3EC3PZ";

// There is no DOM here, so the panel's own hooks run on this small store.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  deps: [] as unknown[][],
  effects: [] as (() => unknown)[],
  cursor: 0,
}));

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const at = hooks.cursor++;
    if (!(at in hooks.states)) hooks.states[at] = initial;
    return [
      hooks.states[at],
      (next: unknown) => {
        hooks.states[at] =
          typeof next === "function" ? next(hooks.states[at]) : next;
      },
    ];
  },
  useEffect: (effect: () => unknown, deps: unknown[]) => {
    const at = hooks.cursor++;
    const before = hooks.deps[at];
    if (before && deps.every((value, i) => Object.is(value, before[i]))) return;
    hooks.deps[at] = deps;
    hooks.effects.push(effect);
  },
}));
vi.mock("../../lib/chain", () => ({ readGatedAuthorization: async () => false }));
vi.mock("../../lib/actions", () => ({}));
vi.mock("../../lib/roles", async (original) => ({
  ...(await original<typeof import("../../lib/roles")>()),
  canAuthorizeGated: () => ({ allowed: true, reason: null }),
}));
vi.mock("./SettleCard", () => ({ SettleCard: () => null }));
vi.mock("./SyncOrphansCard", () => ({ SyncOrphansCard: () => null }));

import { IssuerPanel } from "./IssuerPanel";

type Props = {
  children?: ReactNode;
  id?: string;
  status?: boolean | null;
  onChange: (event: { target: { value: string } }) => void;
  onSubmit: (event: FormEvent) => void;
};

function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as ReactElement<Props>;
  return [element, ...elements(element.props.children)];
}

/** Render until no effect is left, and return the "Another address" card. */
async function card(ctx: ConsoleContext) {
  let form: ReactElement<Props> | undefined;
  do {
    for (const effect of hooks.effects.splice(0)) effect();
    await new Promise((resolve) => setTimeout(resolve));
    hooks.cursor = 0;
    form = elements(IssuerPanel({ ctx })).find(
      (element) =>
        element.type === "form" &&
        elements(element).some((child) => child.props.id === "gated-custom"),
    );
  } while (hooks.effects.length > 0);
  if (!form) throw new Error("The address form was not rendered.");
  const parts = elements(form);
  return {
    submit: form.props.onSubmit,
    type: (value: string) =>
      parts
        .find((part) => part.props.id === "gated-custom")
        ?.props.onChange({ target: { value } }),
    status: parts.find((part) => "status" in part.props)?.props.status,
  };
}

describe("approval shown for another address", () => {
  beforeEach(() => {
    hooks.states.length = 0;
    hooks.deps.length = 0;
  });

  it("belongs to the address in the field, not to one approved earlier", async () => {
    let confirm: (value: unknown) => void = () => undefined;
    const ctx = {
      actionCtx: {},
      deployment: { contracts: { cover: "CCOVER" } },
      market: { gatedAdmin: null, coverAuthorized: null },
      pendingKey: null,
      selectedEscrow: null,
      selectedLoan: null,
      signerSnapshot: null,
      wallet: { activeRole: "issuer", activeSigner: null, signersByRole: {} },
      performAction: () => new Promise((resolve) => (confirm = resolve)),
    } as unknown as ConsoleContext;
    const event = { preventDefault: () => undefined } as FormEvent;

    (await card(ctx)).type(FIRST);
    (await card(ctx)).submit(event);
    (await card(ctx)).type(SECOND);
    expect((await card(ctx)).status).toBe(false);
    confirm({});
    expect((await card(ctx)).status).toBe(false);

    (await card(ctx)).submit(event);
    confirm({});
    expect((await card(ctx)).status).toBe(true);
  });
});
