#!/usr/bin/env python3
"""Rehearse a Pages bundle rollback offline over loopback; never deploys."""
import argparse
from contextlib import contextmanager
from functools import partial
import hashlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path, PurePosixPath
import re
import tarfile
import tempfile
import threading
import time
import urllib.request

SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")
ROUTES = ("", "en/", "guias.html", "robots.txt", "sitemap.xml", "agent-services.json")
MAX_FILES = 1000
MAX_BYTES = 64 * 1024 * 1024


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def restore(bundle, expected_sha, expected_digest, target):
    archive = bundle / "site-release.tar"
    check(SHA.fullmatch(expected_sha) and DIGEST.fullmatch(expected_digest), "invalid pin")
    check(archive.stat().st_size <= MAX_BYTES, "archive size exceeded")
    check(digest(archive.read_bytes()) == expected_digest, "archive digest mismatch")
    manifest_path = bundle / "site-release-manifest.json"
    check(manifest_path.stat().st_size <= MAX_BYTES, "manifest size exceeded")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    check(manifest.get("source_repository") == "jadeldiaz01-png/jadeltechrd.com", "wrong repository")
    check(manifest.get("source_sha") == expected_sha, "manifest SHA mismatch")
    files = manifest["files"]
    check(len(files) == manifest["file_count"] <= MAX_FILES, "invalid file count")
    expected = {r["path"]: (r["size"], r["sha256"]) for r in files}
    check(len(expected) == len(files), "duplicate manifest path")
    seen = set()
    with tarfile.open(archive, mode="r:") as bundle_tar:
        for member in bundle_tar:
            path = PurePosixPath(member.name)
            check(not path.is_absolute() and ".." not in path.parts, "invalid archive path")
            if member.isdir():
                continue
            check(member.isfile(), "non-regular archive member")
            key = path.as_posix()
            check(key in expected and key not in seen, "unexpected or duplicate archive member")
            size, h = expected[key]
            check(member.size == size <= MAX_BYTES and DIGEST.fullmatch(h), "invalid file metadata")
            data = bundle_tar.extractfile(member).read()
            check(digest(data) == h, "member digest mismatch")
            restored = target / key
            restored.parent.mkdir(parents=True, exist_ok=True)
            restored.write_bytes(data)
            seen.add(key)
    check(seen == expected.keys(), "missing archive members")
    index = (target / "index.html").read_text(encoding="utf-8")
    check(f'/app.{expected_sha}.js' in index, "immutable frontend link missing")
    return len(seen)


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


@contextmanager
def local_server(root):
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=root))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def switch(active, release):
    pointer = active.with_name("next")
    pointer.symlink_to(release, target_is_directory=True)
    os.replace(pointer, active)


def probe(url, sha, inactive_sha):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for path in (*ROUTES, f"app.{sha}.js"):
        with opener.open(url + path, timeout=3) as res:
            check(res.status == 200 and bool(res.read()), f"failed route: {path or '/'}")
    with opener.open(url, timeout=3) as res:
        html = res.read().decode("utf-8")
    check(f"/app.{sha}.js" in html and f"/app.{inactive_sha}.js" not in html, "wrong release served")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for role in ("baseline", "candidate"):
        p.add_argument(f"--{role}", required=True, type=Path)
        p.add_argument(f"--{role}-sha", required=True)
        p.add_argument(f"--{role}-digest", required=True)
    args = p.parse_args()
    check(args.baseline_sha != args.candidate_sha, "expected two different commits")
    with tempfile.TemporaryDirectory(prefix="pages-rollback-") as tmp:
        root = Path(tmp)
        baseline, candidate, active = [root / name for name in ("baseline", "candidate", "active")]
        base_count = restore(args.baseline, args.baseline_sha, args.baseline_digest, baseline)
        candidate_count = restore(args.candidate, args.candidate_sha, args.candidate_digest, candidate)
        switch(active, baseline)
        with local_server(active) as url:
            probe(url, args.baseline_sha, args.candidate_sha)
            start = time.perf_counter()
            switch(active, candidate)
            probe(url, args.candidate_sha, args.baseline_sha)
            elapsed = round((time.perf_counter() - start) * 1000, 1)
            print(f"CANDIDATE_CANARY=PASS routes={len(ROUTES)+1} files={candidate_count} local_ms={elapsed}")
            tampered = root / "tampered"
            tampered.mkdir()
            original = (args.baseline / "site-release.tar").read_bytes()
            (tampered / "site-release.tar").write_bytes(original + b"changed")
            attacked = root / "must-not-restore"
            try:
                restore(tampered, args.baseline_sha, args.baseline_digest, attacked)
            except ValueError as exc:
                check(str(exc) == "archive digest mismatch" and not attacked.exists(), "guard did not stop unsafe restore")
            else:
                raise RuntimeError("tampered archive was accepted")
            check(active.readlink() == candidate, "rejected restore changed the active release")
            print("TAMPERED_BUNDLE_REJECTED=PASS")
            start = time.perf_counter()
            switch(active, baseline)
            probe(url, args.baseline_sha, args.candidate_sha)
            elapsed = round((time.perf_counter() - start) * 1000, 1)
            print(f"BASELINE_RESTORE_AND_ROLLBACK=PASS routes={len(ROUTES)+1} files={base_count} local_ms={elapsed}")
    print("SCOPE=LOOPBACK_ONLY; PRODUCTION_DEPLOY=NO; ATTESTATION_VERIFIED=NO")


if __name__ == "__main__":
    main()
