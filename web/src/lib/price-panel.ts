export interface PricePanelOutcome {
  borrowerRepays: boolean;
  strangerCloses: boolean;
  when: string;
  whoBearsLoss: string;
}

export interface PricePanelEvent {
  event: string;
  price: string | null;
  feedStatus: string;
  plain: PricePanelOutcome;
  covered: PricePanelOutcome;
}

export interface PricePanelData {
  label: string;
  note: string;
  setup: {
    shares: number;
    loan: string;
    reserve: string;
    maturityDays: number;
    firstPrice: string;
    shareSource: string;
    cashSources: string;
  };
  events: PricePanelEvent[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOutcome(raw: unknown): PricePanelOutcome | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.borrowerRepays !== "boolean") return null;
  if (typeof raw.strangerCloses !== "boolean") return null;
  if (typeof raw.when !== "string" || raw.when.trim() === "") return null;
  if (typeof raw.whoBearsLoss !== "string" || raw.whoBearsLoss.trim() === "") {
    return null;
  }
  return {
    borrowerRepays: raw.borrowerRepays,
    strangerCloses: raw.strangerCloses,
    when: raw.when,
    whoBearsLoss: raw.whoBearsLoss,
  };
}

/**
 * Read the guarded price comparison file written by the gates test
 * `side_by_side_plain_blend_and_covered_loan_events`. A missing or malformed
 * file hides the panel instead of showing a partial one.
 */
export function parsePricePanel(raw: unknown): PricePanelData | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.label !== "string" || raw.label.trim() === "") return null;
  if (typeof raw.note !== "string" || raw.note.trim() === "") return null;
  if (!isRecord(raw.setup)) return null;
  const setup = raw.setup;
  if (
    typeof setup.shares !== "number" ||
    typeof setup.loan !== "string" ||
    typeof setup.reserve !== "string" ||
    typeof setup.maturityDays !== "number" ||
    typeof setup.firstPrice !== "string" ||
    typeof setup.shareSource !== "string" ||
    typeof setup.cashSources !== "string"
  ) {
    return null;
  }
  if (!Array.isArray(raw.events) || raw.events.length === 0) return null;
  const events: PricePanelEvent[] = [];
  for (const item of raw.events) {
    if (!isRecord(item)) return null;
    if (typeof item.event !== "string" || item.event.trim() === "") return null;
    if (typeof item.feedStatus !== "string" || item.feedStatus.trim() === "") {
      return null;
    }
    if (item.price !== null && typeof item.price !== "string") return null;
    const plain = parseOutcome(item.plain);
    const covered = parseOutcome(item.covered);
    if (!plain || !covered) return null;
    events.push({
      event: item.event,
      price: item.price,
      feedStatus: item.feedStatus,
      plain,
      covered,
    });
  }
  return {
    label: raw.label,
    note: raw.note,
    setup: {
      shares: setup.shares,
      loan: setup.loan,
      reserve: setup.reserve,
      maturityDays: setup.maturityDays,
      firstPrice: setup.firstPrice,
      shareSource: setup.shareSource,
      cashSources: setup.cashSources,
    },
    events,
  };
}

const modules = import.meta.glob("../feed/side-by-side.json", { eager: true });

/** The panel stays hidden until the price feed's data file exists. */
export function embeddedPricePanel(): PricePanelData | null {
  try {
    if (typeof __PRICE_PANEL_FIXTURE__ !== "undefined" && __PRICE_PANEL_FIXTURE__ !== null) {
      const fixture = parsePricePanel(__PRICE_PANEL_FIXTURE__);
      if (fixture) return fixture;
    }
  } catch {
    // A build without the fixture define (tests) falls back to the real file.
  }
  for (const entry of Object.values(modules)) {
    const value =
      isRecord(entry) && "default" in entry ? entry.default : entry;
    const parsed = parsePricePanel(value);
    if (parsed) return parsed;
  }
  return null;
}
