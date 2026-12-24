import type { EvidenceView } from "./evidence";
import type { LoanEvidenceView } from "./loan-evidence";
import { coveredLoanCount } from "./loan-count";
import { sandboxPath } from "./site-features";

export interface MainLink {
  href: string;
  label: string;
}

/**
 * The best proof the site has today: public loan runs once their files exist,
 * the local test until then. A local evidence file never counts as public.
 */
export function proofLink(
  loanEvidence: LoanEvidenceView,
  evidence: EvidenceView,
): MainLink {
  const { source } = coveredLoanCount(loanEvidence, evidence);
  if (source === "loan-evidence") {
    return { href: "/app?loan=frozen", label: "See the frozen loan" };
  }
  if (source === "evidence") {
    return { href: "/status#trace", label: "See the recorded loans" };
  }
  return { href: "/security#measured", label: "See the test" };
}

export function mainLink(
  loanEvidence: LoanEvidenceView,
  evidence: EvidenceView,
  sandbox: boolean,
): MainLink {
  return sandbox
    ? { href: sandboxPath(), label: "Freeze a loan yourself" }
    : proofLink(loanEvidence, evidence);
}
