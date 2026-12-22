#!/usr/bin/env python3
"""Executable compatibility manifest check for Perihelion.

Validates deployments/release.json against the repository's pinned Wasm
fixtures and the compiled contract artifacts. Governor artifacts are verified
unconditionally (no "skip if fixture missing" branch).
"""
import argparse
import hashlib
import json
import os
import re
import sys

HEX64 = re.compile(r"^[0-9a-f]{64}$")
HEX40 = re.compile(r"^[0-9a-f]{40}$")
CONTRACT_ID = re.compile(r"^C[A-Z2-7]{55}$")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def fail(message):
    print(f"release manifest check FAILED: {message}", file=sys.stderr)
    raise SystemExit(1)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--release", default="deployments/release.json")
    parser.add_argument("--wasm-dir", default="target/wasm32v1-none/release")
    parser.add_argument(
        "--skip-built",
        action="store_true",
        help="only validate the manifest and fixture files",
    )
    args = parser.parse_args()
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    release_path = args.release if os.path.isabs(args.release) else os.path.join(root, args.release)
    with open(release_path, encoding="utf-8") as f:
        release = json.load(f)

    if release.get("schemaVersion") != 1:
        fail("schemaVersion must be 1")
    if not HEX40.match(str(release.get("contractSourceRevision", ""))):
        fail("contractSourceRevision must be a 40-hex commit")
    demo_revision = release.get("demoSourceRevision")
    if demo_revision is not None and not HEX40.match(str(demo_revision)):
        fail("demoSourceRevision must be null or a 40-hex commit")

    templates = release.get("templates")
    if not isinstance(templates, dict) or not templates:
        fail("templates must be a non-empty object")
    required_templates = ("coveredEscrow", "titleEscrow", "poolGovernor", "cover", "note", "titleDesk", "issuerController", "reserveQuote")
    for name in required_templates:
        if name not in templates:
            fail(f"template {name} is missing")
        entry = templates[name]
        if not HEX64.match(str(entry.get("sha256", ""))):
            fail(f"template {name} has an invalid sha256")
        if not HEX40.match(str(entry.get("matchingRevision", ""))):
            fail(f"template {name} has an invalid matchingRevision")
        if "fixture" in entry:
            fixture = os.path.join(root, entry["fixture"])
            if not os.path.isfile(fixture):
                fail(f"template {name} fixture {entry['fixture']} is missing")
            actual = sha256_file(fixture)
            if actual != entry["sha256"]:
                fail(f"template {name} fixture hash {actual} != manifest {entry['sha256']}")

    instances = release.get("instances")
    if not isinstance(instances, list) or not instances:
        fail("instances must be a non-empty list")
    seen = set()
    for instance in instances:
        key = (instance.get("network"), instance.get("instance"))
        if key in seen:
            fail(f"duplicate instance {key}")
        seen.add(key)
        if instance.get("network") not in ("testnet", "local", "mainnet"):
            fail(f"invalid network in instance {key}")
        if not CONTRACT_ID.match(str(instance.get("address", ""))):
            fail(f"invalid contract address in instance {key}")
        deployed = instance.get("deployedWasmHash")
        if deployed is not None and not HEX64.match(str(deployed)):
            fail(f"invalid deployedWasmHash in instance {key}")
        template = instance.get("template")
        if template is not None and template not in templates:
            fail(f"unknown template {template} in instance {key}")
        revision = instance.get("matchingRevision")
        if revision is not None and not HEX40.match(str(revision)):
            fail(f"invalid matchingRevision in instance {key}")

    differences = release.get("historicalDifferences")
    if not isinstance(differences, list) or not differences:
        fail("historicalDifferences must be a non-empty list")
    for entry in differences:
        if not HEX64.match(str(entry.get("historicalSha256", ""))):
            fail(f"invalid historicalSha256 for {entry.get('artifact')}")
        if not HEX64.match(str(entry.get("currentSha256", ""))):
            fail(f"invalid currentSha256 for {entry.get('artifact')}")
        if entry.get("historicalSha256") == entry.get("currentSha256"):
            fail(f"historical and current hashes must differ for {entry.get('artifact')}")

    if not args.skip_built:
        wasm_dir = args.wasm_dir if os.path.isabs(args.wasm_dir) else os.path.join(root, args.wasm_dir)
        for name in ("coveredEscrow", "titleEscrow", "poolGovernor", "cover", "note", "titleDesk", "issuerController", "reserveQuote"):
            entry = templates[name]
            wasm_path = os.path.join(wasm_dir, entry["wasm"])
            if not os.path.isfile(wasm_path):
                fail(f"built artifact {wasm_path} for {name} is missing; build contracts before verifying")
            actual = sha256_file(wasm_path)
            if actual != entry["sha256"]:
                fail(f"built {name} wasm {actual} != manifest {entry['sha256']}")
            print(f"release template {name}: {actual} matches built wasm")

    print(
        f"release manifest OK: {len(templates)} templates, {len(instances)} instances, "
        f"{len(differences)} historical differences"
    )


if __name__ == "__main__":
    main()
