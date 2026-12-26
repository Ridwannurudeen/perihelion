"""Repeat a read-only stellar-cli call when the network gives no answer.

Same rules as scripts/read-retry.sh: a contract answer is an answer and is
returned at once, and only a transient network error is tried again.
"""
import os
import re
import subprocess
import time

CHAIN_ANSWER = re.compile(r"HostError|Error\((Contract|Auth|Value|WasmVm|Storage|Budget)")
NO_ANSWER = re.compile(
    r"client error|SendRequest|timeout|timed out|connection|dns|connect|error sending request|http error"
    r"|status code: (429|5)|rejected `(429|5)", re.IGNORECASE)
ATTEMPTS = 6


class Unreachable(Exception):
    """The network gave no answer, which says nothing about the chain."""


class Refused(Exception):
    """The network answered, and the answer is an error."""


def read_chain(stellar, *args):
    delay = float(os.environ.get("PERIHELION_READ_RETRY_DELAY", "1"))
    for attempt in range(1, ATTEMPTS + 1):
        result = subprocess.run([stellar, *args], capture_output=True, text=True)
        if result.returncode == 0:
            return result.stdout.strip()
        error = " ".join((result.stderr or result.stdout).split())[:300]
        if CHAIN_ANSWER.search(error) or not NO_ANSWER.search(error):
            raise Refused(error)
        if attempt < ATTEMPTS:
            time.sleep(delay * attempt)
    raise Unreachable(error)
