#!/usr/bin/env python3
"""Read-only audit of the active Pages deployment and public Cloudflare edge."""
import argparse
import email
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

REPO = "jadeldiaz01-png/jadeltechrd.com"
DOMAIN = "jadeltechrd.com"
CHALLENGE = "_github-pages-challenge-jadeldiaz01-png." + DOMAIN
ORIGIN = f"https://{DOMAIN}"
MAX_BODY = 8 * 1024 * 1024


def require(condition, marker):
    if not condition:
        raise RuntimeError(marker)
    print(f"{marker}=PASS", flush=True)


def github(parts):
    # Only fixed paths or validated numeric deployment IDs are passed.
    result = subprocess.run(
        ["gh", "api", "--method", "GET", f"repos/{REPO}/{parts}"],
        check=True, capture_output=True, timeout=25,
    )
    return json.loads(result.stdout)


def request(url, *, accept=None):
    curl = "curl.exe" if os.name == "nt" else "curl"
    with tempfile.TemporaryDirectory(prefix="pages-probe-") as directory:
        headers = Path(directory) / "headers"
        body = Path(directory) / "body"
        args = [
            curl, "-q", "--silent", "--show-error", "--connect-timeout", "8",
            "--max-time", "20", "--max-filesize", str(MAX_BODY),
            "--proto", "=http,https", "--dump-header", str(headers),
            "--output", str(body), "--write-out", "%{http_code}",
            "--user-agent", "JadelPagesReadOnlyAudit/1.0",
        ]
        if accept:
            args += ["--header", f"Accept: {accept}"]
        p = subprocess.run([*args, url], capture_output=True, check=True, timeout=25)
        data = body.read_bytes()
        if len(data) > MAX_BODY:
            raise RuntimeError("PUBLIC_BODY_LIMIT_EXCEEDED")
        lines = headers.read_bytes().replace(b"\r\n", b"\n").strip().split(b"\n\n")[-1]
        parsed = email.message_from_bytes(lines.partition(b"\n")[2])
        return int(p.stdout), parsed, data


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--origin-health", action="store_true",
                   help="also query the optional Pages origin diagnostic with an authorized CLI session")
    args = p.parse_args()
    site = github("pages")
    require(site.get("cname") == DOMAIN and site.get("build_type") == "workflow", "CANONICAL_PAGES_CONFIG")
    require(site.get("protected_domain_state") == "verified", "GITHUB_PAGES_PROTECTED_DOMAIN")
    if site.get("https_enforced") is not True:
        print("PAGES_ORIGIN_HTTPS_ENFORCED=NO; assessing public edge separately")
    if args.origin_health:
        health = github("pages/health").get("domain") or {}
        require(health.get("host") == DOMAIN, "PAGES_HEALTH_DOMAIN_MATCH")
        healthy = all(health.get(k) is True for k in ("is_valid", "is_served_by_pages", "is_proxied", "responds_to_https"))
        print("PAGES_ORIGIN_HEALTH=" + ("PASS" if healthy else "INCONCLUSIVE_BEHIND_PROXY"))
    else:
        print("PAGES_ORIGIN_HEALTH=NOT_EVALUATED_BY_REPOSITORY_TOKEN")
    if os.name == "nt":
        dns = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
               f"Resolve-DnsName -Name '{CHALLENGE}' -Type TXT -DnsOnly -ErrorAction Stop | "
               "Where-Object Type -eq TXT | ForEach-Object {$_.Strings}"]
    else:
        dns = ["dig", "+time=4", "+tries=2", "+short", "TXT", CHALLENGE]
    txt = subprocess.run(dns, check=True, capture_output=True, timeout=20)
    require(bool(txt.stdout.strip()), "PAGES_VERIFICATION_TXT")

    deployments = github("deployments?environment=github-pages&per_page=1")
    require(bool(deployments), "PAGES_DEPLOYMENT_OBSERVED")
    dep = deployments[0]
    sha = dep.get("sha", "")
    require(
        dep.get("environment") == "github-pages"
        and type(dep.get("id")) is int and dep["id"] > 0
        and re.fullmatch(r"[0-9a-f]{40}", sha),
        "PAGES_DEPLOYMENT_LINEAGE",
    )
    states = github(f"deployments/{dep['id']}/statuses?per_page=1")
    require(bool(states) and states[0].get("state") == "success", "LATEST_PAGES_DEPLOYMENT_SUCCESS")

    status, headers, _ = request(f"http://{DOMAIN}/")
    require(status in {301, 302, 307, 308} and headers.get("Location") == ORIGIN + "/", "PUBLIC_HTTPS_REDIRECT")
    status, secure_headers, body = request(ORIGIN + "/")
    require(status == 200 and bool(secure_headers.get("CF-Ray")), "PUBLIC_HTTPS_CLOUDFLARE_HOME")
    home = body.decode("utf-8")
    observed = set(re.findall(r"/app\.([0-9a-f]{40})\.js", home))
    require(observed == {sha}, "PUBLIC_APP_MATCHES_PAGES_DEPLOYMENT")
    status, _, app = request(ORIGIN + f"/app.{sha}.js")
    require(status == 200 and bool(app), "PUBLIC_IMMUTABLE_APP")
    require(
        b"const governedIntakeUrl = (ids)" in app
        and b"const directCheckout =" not in app
        and "/project-intake-bridge.js" not in home,
        "PUBLIC_GOVERNED_INTAKE_BUNDLE",
    )
    print(f"ACTIVE_PAGES_DEPLOYMENT_ID={dep['id']}; ACTIVE_PAGES_DEPLOYMENT_SHA={sha}")
    print("PAGES_DOMAIN_READINESS=PASS")


if __name__ == "__main__":
    main()
