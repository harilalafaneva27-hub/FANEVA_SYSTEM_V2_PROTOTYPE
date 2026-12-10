#!/usr/bin/env python3
"""Compare a local Wrangler dry-run bundle with a Cloudflare Worker version's modules."""
import base64
import hashlib
import json
import pathlib
import sys

if len(sys.argv) != 3:
    raise SystemExit("usage: compare-worker-modules.py <cloudflare-version.json> <wrangler-outdir>")

payload = json.loads(pathlib.Path(sys.argv[1]).read_text())
root = pathlib.Path(sys.argv[2])
if payload.get("success") is not True or not isinstance(payload.get("result"), dict):
    raise SystemExit("CLOUDFLARE_VERSION_RESPONSE_INVALID")
modules = payload["result"].get("modules")
if not isinstance(modules, list) or not modules:
    raise SystemExit("CLOUDFLARE_MODULES_NOT_INCLUDED")

local = {}
for path in root.rglob("*"):
    if not path.is_file() or path.suffix == ".map":
        continue
    # Wrangler emits README.md as build-directory documentation, not as a
    # Worker module. Cloudflare's version API lists executable/text modules only.
    if path.name == "README.md":
        continue
    rel = path.relative_to(root).as_posix()
    local[rel] = path.read_bytes()
if not local:
    raise SystemExit("WRANGLER_DRY_RUN_OUTPUT_EMPTY")

remote = {}
for item in modules:
    name = item.get("name")
    encoded = item.get("content_base64")
    if not isinstance(name, str) or not isinstance(encoded, str):
        raise SystemExit("CLOUDFLARE_MODULE_CONTENT_MISSING")
    try:
        remote[name] = base64.b64decode(encoded, validate=True)
    except Exception as exc:
        raise SystemExit(f"CLOUDFLARE_MODULE_BASE64_INVALID:{name}") from exc

local_names, remote_names = set(local), set(remote)
if local_names != remote_names:
    print("LOCAL_MODULES=" + ",".join(sorted(local_names)))
    print("CLOUDFLARE_MODULES=" + ",".join(sorted(remote_names)))
    print("MODULE_SET_MATCH=NO")
    raise SystemExit("WORKER_SOURCE_PARITY=MISMATCH")

mismatches = []
for name in sorted(local_names):
    local_hash = hashlib.sha256(local[name]).hexdigest()
    remote_hash = hashlib.sha256(remote[name]).hexdigest()
    print(f"MODULE_SHA256 {name} local={local_hash} cloudflare={remote_hash}")
    if local_hash != remote_hash:
        mismatches.append(name)

if mismatches:
    print("MISMATCHED_MODULES=" + ",".join(mismatches))
    raise SystemExit("WORKER_SOURCE_PARITY=MISMATCH")

print("MODULE_SET_MATCH=YES")
print("ALL_MODULE_SHA256_MATCH=YES")
print("WORKER_SOURCE_PARITY=MATCH")
