import assert from "node:assert/strict";
import test from "node:test";
import { chooseLoans, readOptions, readRefusal, requireTestnet } from "./close-due.mjs";

const NOW = 1_800_000_000;
const MINUTE = 60;
const FUNDED = 0;
const OPEN = 1;
const SETTLED = 2;
const DEFAULTS = readOptions([]);
const ESCROW = `C${"A".repeat(55)}`;
const POOL = `C${"B".repeat(55)}`;

const loan = (escrow, minutesOverdue, status = OPEN) => ({
  escrow,
  status,
  maturity: NOW - minutesOverdue * MINUTE,
});
const choices = (loans, options = DEFAULTS) =>
  chooseLoans(loans, NOW, options).map(({ escrow, choice }) => [escrow, choice]);

test("by default it sends nothing, waits 60 minutes and leaves two", () => {
  assert.deepEqual(DEFAULTS, { send: false, graceSeconds: 3600, leave: 2 });
});

test("the two most recently due loans stay open, whatever the order of the list", () => {
  assert.deepEqual(choices([loan("c", 300), loan("a", 100), loan("d", 400), loan("b", 200)]), [
    ["a", "leave"],
    ["b", "leave"],
    ["c", "close"],
    ["d", "close"],
  ]);
});

test("a loan is closed from exactly 60 minutes overdue, not a second before", () => {
  const early = { ...loan("early", 60), maturity: NOW - 3599 };
  assert.deepEqual(choices([early, loan("ready", 60)], { ...DEFAULTS, leave: 0 }), [
    ["early", "wait"],
    ["ready", "close"],
  ]);
});

test("loans within the grace time count among those left open", () => {
  assert.deepEqual(choices([loan("a", 1), loan("b", 2), loan("c", 3), loan("d", 90)]), [
    ["a", "leave"],
    ["b", "leave"],
    ["c", "wait"],
    ["d", "close"],
  ]);
});

test("a loan that is not due is not listed, and one due this second is", () => {
  assert.deepEqual(choices([loan("later", -1), loan("now", 0)]), [["now", "leave"]]);
});

test("loans that are closed or never opened are not listed and take no place among those left", () => {
  assert.deepEqual(
    choices([loan("closed", 70, SETTLED), loan("unopened", 80, FUNDED), loan("a", 90), loan("b", 100), loan("c", 110)]),
    [
      ["a", "leave"],
      ["b", "leave"],
      ["c", "close"],
    ],
  );
});

test("the options change both limits and refuse anything but whole numbers", () => {
  assert.deepEqual(readOptions(["--send", "--grace-minutes", "5", "--leave", "0"]), {
    send: true,
    graceSeconds: 300,
    leave: 0,
  });
  assert.throws(() => readOptions(["--leave", "two"]), /whole number/);
  assert.throws(() => readOptions(["--grace-minutes=-1"]), /whole number/);
  assert.throws(() => readOptions(["--sned"]));
});

test("only the testnet passphrase is accepted", () => {
  requireTestnet("Test SDF Network ; September 2015");
  assert.throws(() => requireTestnet("Public Global Stellar Network ; September 2015"), /testnet only/);
  assert.throws(() => requireTestnet(undefined), /testnet only/);
});

test("only the escrow's own error 5 means that the caller would have to add cash", () => {
  const failure = (contract, code) =>
    `HostError: Error(Contract, #${code})\n0: [Diagnostic Event] contract:${contract}, topics:[error, Error(Contract, #${code})]`;
  assert.equal(readRefusal(failure(ESCROW, 5), ESCROW).needsTopup, true);
  assert.equal(readRefusal(failure(ESCROW, 1), ESCROW).needsTopup, false);
  assert.match(readRefusal(failure(ESCROW, 1), ESCROW).text, /WrongState/);
  assert.equal(readRefusal(failure(POOL, 5), ESCROW).needsTopup, false);
  assert.equal(readRefusal("HostError: Error(Budget, ExceededLimit)", ESCROW).needsTopup, false);
});
