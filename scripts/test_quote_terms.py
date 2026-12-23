#!/usr/bin/env python3
"""Unit tests for scripts/quote_terms.py.

Run: python3 scripts/test_quote_terms.py
"""
import importlib.util
import os
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SPEC = importlib.util.spec_from_file_location("quote_terms", os.path.join(HERE, "quote_terms.py"))
qt = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(qt)

RESERVE = 860 * 10_000_000  # 860 test USDC in stroops
COVER = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAXI7N"
ZERO_NETWORK = bytes(32)

# Escrow vectors recorded by the frozen cover's own test host
# (design-probes/final/test.rs, VEC lines): network id 32 zero bytes,
# cover above, buyer -> escrow, counter 0.
VECTORS = [
    (
        "CB23DHAF2S5O46J73ROD7TPKEXWHUFW2H52ZS75Z5YYYZR567R3Q3TDL",
        "CD7I7ZSQVFEVYXH4GBUFFBBDVCV72DYPOQB7ZDCAD4PON7UU526ABSS4",
    ),
    (
        "CAAKP3T6HJ46MOJCEPKWLK6XEXLR5J4DYZJQMQJHPD6ZQFYG2T7BINP5",
        "CBSYLDZJKA7ZYAMXOHHEYYL2MGFYGDQ276QIWZI2WRVCSGB5RZQLGLMB",
    ),
    (
        "CAMQAAWMXPANZ54X3CLM2GA6HOTNA3I7IOP5TZ7E36YYUB6DWTRXHKOK",
        "CASVXL24X7MYL2IO2HPPRAX5R4J6GLBYFNNV54VH7REGLTI5CL7U65SL",
    ),
]


class QuoteTermsTest(unittest.TestCase):
    def test_three_fees_at_the_stated_rate(self):
        created = 1_800_000_000
        self.assertEqual(qt.premium(RESERVE, created, created + 3 * 86400), 4_241_096)
        for _ in range(3):
            self.assertEqual(qt.premium(RESERVE, created, created + 86400), 1_413_699)

    def test_day_boundary(self):
        created = 1_800_000_000
        self.assertEqual(qt.days(created, created), 1)
        self.assertEqual(qt.days(created, created + 1), 1)
        self.assertEqual(qt.days(created, created + 86400), 1)
        self.assertEqual(qt.days(created, created + 86401), 2)
        one = qt.premium(RESERVE, created, created + 86400)
        two = qt.premium(RESERVE, created, created + 86401)
        self.assertEqual(one, 1_413_699)
        self.assertEqual(two, 2_827_398)

    def test_quirky_input_is_refused(self):
        with self.assertRaises(ValueError):
            qt.days(100, 99)
        with self.assertRaises(ValueError):
            qt.premium(0, 0, 86400)
        with self.assertRaises(ValueError):
            qt.escrow(ZERO_NETWORK, COVER, VECTORS[0][0], -1)

    def test_three_recorded_escrow_vectors(self):
        for buyer, expected in VECTORS:
            with self.subTest(buyer=buyer):
                self.assertEqual(qt.escrow(ZERO_NETWORK, COVER, buyer, 0), expected)

    def test_counter_changes_the_escrow(self):
        buyer = VECTORS[0][0]
        self.assertNotEqual(qt.escrow(ZERO_NETWORK, COVER, buyer, 0), qt.escrow(ZERO_NETWORK, COVER, buyer, 1))
        self.assertEqual(qt.escrow(ZERO_NETWORK, COVER, buyer, 0), VECTORS[0][1])

    def test_account_buyer_is_supported(self):
        # G... ed25519 account encoding: version byte 6<<3, 32 bytes, crc16.
        body = bytes([6 << 3]) + bytes(range(32))
        account = qt.base64.b32encode(body + qt.crc16(body)).decode()
        esc = qt.escrow(ZERO_NETWORK, COVER, account, 0)
        self.assertRegex(esc, r"^C[A-Z2-7]{55}$")
        self.assertNotEqual(esc, VECTORS[0][1])

    def test_corrupted_address_is_refused(self):
        good = VECTORS[0][0]
        corrupted = good[:-1] + ("A" if good[-1] != "A" else "B")
        with self.assertRaises(ValueError):
            qt.escrow(ZERO_NETWORK, COVER, corrupted, 0)
        with self.assertRaises(ValueError):
            qt.decode("not-a-strkey")
        with self.assertRaises(ValueError):
            qt.escrow(bytes(31), COVER, good, 0)

    def test_salt_is_deterministic_and_attempt_sensitive(self):
        a = qt.salt("20261223-abc", "q1", 1)
        self.assertEqual(len(a), 64)
        self.assertEqual(a, qt.salt("20261223-abc", "q1", 1))
        self.assertNotEqual(a, qt.salt("20261223-abc", "q1", 2))
        self.assertNotEqual(a, qt.salt("20261223-abc", "q2", 1))
        with self.assertRaises(ValueError):
            qt.salt("r", "q1", 0)

    def test_cli_outputs(self):
        script = os.path.join(HERE, "quote_terms.py")
        out = subprocess.check_output(
            [sys.executable, script, "escrow", "Standalone Network ; February 2017", COVER, VECTORS[0][0]],
            text=True,
        ).strip()
        self.assertRegex(out, r"^C[A-Z2-7]{55}$")
        fee = subprocess.check_output(
            [sys.executable, script, "premium", str(RESERVE), "1800000000", str(1800000000 + 86400)],
            text=True,
        ).strip()
        self.assertEqual(fee, "1413699")


if __name__ == "__main__":
    unittest.main(verbosity=2)
