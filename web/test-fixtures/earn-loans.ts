import local from "./earn-loans.local.json";

/**
 * The local record in the shape of a testnet one, for tests only. It adds the
 * take-back that `scripts/open/write_earn_loans.py` writes and the older local
 * sample does not have. Its addresses and hashes are not on testnet.
 */
export function testnetEarnLoans() {
  const { fixtureNote: _note, ...record } = structuredClone(local);
  const { A, B } = record.loans;
  const takeBack = { shares: A.shares, requestedBy: A.borrower, carriedOutBy: record.contracts.desk };
  return { ...record, network: "testnet", loans: { A: { ...A, takeBack }, B } };
}
