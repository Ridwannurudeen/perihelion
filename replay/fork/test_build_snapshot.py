#!/usr/bin/env python3
"""build_snapshot.py refuses to label the latest state with a fixed ledger.

Run: python3 replay/fork/test_build_snapshot.py
"""
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "build_snapshot.py")


class BuildSnapshotCliTest(unittest.TestCase):
    def test_refuses_a_fixed_ledger_flag(self):
        with tempfile.TemporaryDirectory() as temp:
            out = os.path.join(temp, "snapshot.json")
            result = subprocess.run(
                [sys.executable, SCRIPT, "--out", out, "--ledger", "65430147"],
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("unrecognized arguments: --ledger", result.stderr)
            self.assertFalse(os.path.exists(out))


if __name__ == "__main__":
    unittest.main(verbosity=2)
