"""Shared retry for read-only HTTP requests in the loan scripts' Python steps.

Same rules as scripts/read-retry.sh: only a GET or a JSON-RPC get* call is
repeated. Transient network errors and 429/5xx answers are retried with a short
backoff, within 30 seconds of the first attempt after the second one, and any
other answer (notably 404 or a contract error carried in the response) is
returned at once. The last exception is raised unchanged when the read finally
fails.
"""
import http.client
import json
import os
import time
import urllib.error
import urllib.request


def _attempts():
    try:
        value = int(os.environ.get("PERIHELION_READ_RETRY_ATTEMPTS", "7"))
    except ValueError:
        return 7
    return value if value > 0 else 7


def _delay():
    raw = os.environ.get("PERIHELION_READ_RETRY_DELAY")
    if raw is None:
        raw = os.environ.get("PERIHELION_RECEIPT_DELAY", "1")
    try:
        value = float(raw)
    except ValueError:
        return 1.0
    return value if value > 0 else 0.0


def _is_read(request):
    data = getattr(request, "data", None)
    if data is None:
        return True
    body = json.loads(data)
    return isinstance(body, dict) and str(body.get("method")).startswith("get")


def read_json(request, timeout=30):
    """Perform request and return its JSON body, retrying a read-only outage."""
    attempts = _attempts() if _is_read(request) else 1
    delay = _delay()
    start = time.monotonic()
    last = None
    for attempt in range(1, attempts + 1):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            if error.code == 429 or 500 <= error.code < 600:
                last = error
            else:
                raise
        except (urllib.error.URLError, OSError, ValueError, http.client.HTTPException) as error:
            last = error
        if attempt >= 2 and time.monotonic() - start + delay * attempt > 30:
            break
        if attempt < attempts and delay > 0:
            time.sleep(delay * attempt)
    raise last
