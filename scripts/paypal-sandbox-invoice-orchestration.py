"""One-shot, isolation-checked orchestration contract. Never deploys or calls PayPal."""

import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

REPO = "jadeldiaz01-png/jadeltechrd.com"
ENVIRONMENT = "paypal-invoice-sandbox-isolated"
MODE = "ISOLATED_PAYPAL_INVOICE_SANDBOX"
CONSENT = "RUN_ONE_PAYPAL_SANDBOX_DRAFT_NOT_SEND"
PATH = "/internal/sandbox-invoice-draft/execute"
ENVELOPE = "jadel-invoice-sandbox-v1"
UUID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
SHA = r"[a-f0-9]{40}"
HASH = r"[a-f0-9]{64}"
ID = r"[a-f0-9]{32}"
NAMESPACE = r"jadel-catalog-invoice-sandbox-[a-z0-9]{3,24}"
HOST = r"invoice-sandbox-[a-z0-9]{3,24}\.jadeltechrd\.com"
ACCOUNT_SUFFIX = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
DEV_HOST = NAMESPACE + r"\." + ACCOUNT_SUFFIX + r"\.workers\.dev"
DEV_MODE = "sandbox_workers_dev"
TOKEN = r"[A-Za-z0-9_.=-]{20,512}"
LIMIT = 128 * 1024
VERSION_BINDINGS = {
    "DB": "d1",
    "STAGE_VERSION_METADATA": "version_metadata",
    "EXPECTED_SHA": "plain_text",
    "STAGE_MODE": "plain_text",
    "STAGE_EXPECTED_HOST": "plain_text",
    "STAGING_D1_NAMESPACE": "plain_text",
    "STAGE_APPROVED_CASE_JSON": "secret_text",
    "PAYPAL_INVOICE_SANDBOX_CLIENT_ID": "secret_text",
    "PAYPAL_INVOICE_SANDBOX_CLIENT_SECRET": "secret_text",
    "PAYPAL_INVOICE_SANDBOX_MERCHANT": "secret_text",
    "PAYPAL_INVOICE_SANDBOX_RECIPIENT": "secret_text",
    "SANDBOX_INVOICE_RAIL_HMAC_KEY": "secret_text",
}


class Halt(Exception):
    """Only immutable orchestration check codes, never upstream content."""


def need(condition, code):
    if not condition:
        raise Halt(code)


def full(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def obj(value, keys):
    return isinstance(value, dict) and set(value) == set(keys)


def parse(data):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("duplicate JSON keys")
        return result
    return json.loads(data, object_pairs_hook=unique)


def request(host, path, verb="GET", headers=None, body=None, *, verified_workers_dev_host=None):
    # Direct TLS only; no redirect, proxy, retries, fallback, user-supplied URL or provider HTTP.
    need(host in {"api.github.com", "api.cloudflare.com"} or full(HOST, host) or (host == verified_workers_dev_host and full(DEV_HOST, host)), "HOST_NOT_ALLOWLISTED")
    need(verb == "GET" and host in {"api.github.com", "api.cloudflare.com"} and body is None or
         verb == "POST" and (full(HOST, host) or (host == verified_workers_dev_host and full(DEV_HOST, host))) and path == PATH and isinstance(body, bytes), "METHOD_NOT_ALLOWLISTED")
    conn = http.client.HTTPSConnection(host, timeout=15)
    try:
        conn.request(verb, path, body=body, headers=headers or {})
        response = conn.getresponse()
        content = response.read(LIMIT + 1)
        need(response.status == 200 and len(content) <= LIMIT and
             response.headers.get_content_type() == "application/json", "RESPONSE_NOT_VERIFIED")
        return parse(content)
    except Halt:
        raise
    except (OSError, http.client.HTTPException, ValueError, TypeError):
        raise Halt("RESPONSE_NOT_VERIFIED") from None
    finally:
        conn.close()


def identity(env):
    sha = env.get("INPUT_EXPECTED_SHA")
    case = env.get("INPUT_CASE_ID")
    need(full(SHA, sha) and full(UUID, case) and env.get("INPUT_CONSENT") == CONSENT, "INVALID_APPROVAL_INPUT")
    need(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch" and env.get("GITHUB_RUN_ATTEMPT") == "1"
         and env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_REF") == "refs/heads/main"
         and env.get("GITHUB_REF_PROTECTED") == "true" and env.get("GITHUB_SHA") == sha, "UNAPPROVED_GITHUB_CONTEXT")
    return sha, case


def verify_environment(body, branch_policies):
    need(body.get("name") == ENVIRONMENT, "GITHUB_ENV_NOT_PREPROVISIONED")
    rules = body.get("protection_rules")
    need(isinstance(rules, list), "GITHUB_ENV_REVIEW_POLICY_MISSING")
    reviews = [rule for rule in rules if rule.get("type") == "required_reviewers"]
    need(len(reviews) == 1 and reviews[0].get("prevent_self_review") is True and
         bool(reviews[0].get("reviewers")), "GITHUB_ENV_REVIEW_POLICY_MISSING")
    policy = body.get("deployment_branch_policy")
    need(policy == {"protected_branches": False, "custom_branch_policies": True}, "GITHUB_ENV_BRANCH_POLICY_INVALID")
    entries = branch_policies.get("branch_policies")
    need(branch_policies.get("total_count") == 1 and isinstance(entries, list) and len(entries) == 1 and
         entries[0].get("name") == "main" and entries[0].get("type") == "branch", "GITHUB_ENV_BRANCH_POLICY_INVALID")


def github_preflight(env, sha, do_request=request):
    gh = env.get("ORCHESTRATION_GITHUB_TOKEN")
    need(full(TOKEN, gh), "GITHUB_METADATA_AUTH_MISSING")
    h = {"Authorization": "Bearer " + gh, "Accept": "application/vnd.github+json",
         "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "jadel-sandbox-orchestration"}
    root = "/repos/" + REPO
    main = do_request("api.github.com", root + "/branches/main", headers=h)
    need(main.get("protected") is True and main.get("commit", {}).get("sha") == sha, "MAIN_DRIFT_OR_UNPROTECTED")
    path = root + "/environments/" + ENVIRONMENT
    verify_environment(do_request("api.github.com", path, headers=h),
                       do_request("api.github.com", path + "/deployment-branch-policies?per_page=100", headers=h))


def inventory(raw, *, armed=None, account_id=None, suffix=None):
    cfg = parse(raw)
    checks = {
        "account_id": ID, "d1_id": UUID, "d1_name": NAMESPACE, "worker": NAMESPACE,
        "worker_version": UUID, "domain_id": r"[a-f0-9-]{32,36}", "hostname": HOST,
        "access_app_id": UUID, "access_token_id": UUID,
    }
    if isinstance(cfg, dict) and cfg.get("transport") == DEV_MODE:
        need(armed == "true" and full(ID, account_id) and full(ACCOUNT_SUFFIX, suffix),
             "WORKERS_DEV_TRANSPORT_NOT_ARMED")
        del checks["domain_id"]
        checks.update(transport=DEV_MODE, hostname=DEV_HOST)
        need(cfg.get("account_id") == account_id and
             cfg.get("hostname") == f"{cfg.get('worker')}.{suffix}.workers.dev", "WRONG_SANDBOX_WORKERS_DEV_AUTHORITY")
    need(obj(cfg, checks) and all(full(p, cfg.get(k)) for k,p in checks.items()), "ISOLATION_INVENTORY_INVALID")
    return cfg


def cloudflare_preflight(cfg, sha, token, access_client_id, do_request=request):
    need(full(TOKEN, token) and full(TOKEN, access_client_id), "ISOLATION_CREDENTIALS_UNAVAILABLE")
    root = "/client/v4/accounts/" + cfg["account_id"]
    script = "/workers/scripts/" + cfg["worker"]
    headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}

    def get(tail):
        r = do_request("api.cloudflare.com", root + tail, headers=headers)
        need(isinstance(r, dict) and r.get("success") is True, "ISOLATION_METADATA_UNVERIFIABLE")
        return r.get("result")

    db = get("/d1/database/" + cfg["d1_id"])
    need(db.get("uuid") == cfg["d1_id"] and db.get("name") == cfg["d1_name"], "WRONG_D1_RESOURCE")

    live = get(script + "/deployments?per_page=1").get("deployments")
    need(isinstance(live, list) and len(live) == 1 and
         live[0].get("versions") == [{"version_id": cfg["worker_version"], "percentage": 100}], "WORKER_VERSION_NOT_EXCLUSIVE")
    version = get(script + "/versions/" + cfg["worker_version"])
    need(version.get("id") == cfg["worker_version"], "WORKER_VERSION_NOT_EXCLUSIVE")
    items = version.get("resources", {}).get("bindings")
    need(isinstance(items, list), "WORKER_BINDINGS_INVALID")
    bound = {item["name"]: item for item in items}
    expected_bindings = dict(VERSION_BINDINGS)
    if cfg.get("transport") == DEV_MODE:
        expected_bindings["STAGE_WORKERS_DEV_ARMED"] = "plain_text"
    need(len(bound) == len(items) and set(bound) == set(expected_bindings) and
         all(bound[k].get("type") == t for k,t in expected_bindings.items()), "WORKER_BINDINGS_INVALID")
    need(bound["DB"].get("id") == cfg["d1_id"] and
         ("database_id" not in bound["DB"] or bound["DB"]["database_id"] == cfg["d1_id"]),
         "WRONG_WORKER_D1_BINDING")
    need(bound["EXPECTED_SHA"].get("text") == sha and bound["STAGE_MODE"].get("text") == MODE and
         bound["STAGING_D1_NAMESPACE"].get("text") == cfg["d1_name"] and
         bound["STAGE_EXPECTED_HOST"].get("text") == cfg["hostname"], "WORKER_STAGE_MARKERS_MISMATCH")

    subdomain = get(script + "/subdomain")
    if cfg.get("transport") == DEV_MODE:
        owner = get("/workers/subdomain")
        suffix = owner.get("subdomain") if isinstance(owner, dict) else None
        need(full(ACCOUNT_SUFFIX, suffix) and cfg["hostname"] == f'{cfg["worker"]}.{suffix}.workers.dev' and
             bound["STAGE_WORKERS_DEV_ARMED"].get("text") == "true",
             "WORKERS_DEV_ROUTE_NOT_PINNED")
        need(isinstance(subdomain, dict) and subdomain.get("enabled") is True and
             subdomain.get("previews_enabled") is False, "WORKERS_DEV_ROUTE_NOT_EXCLUSIVE")
    else:
        domain = get("/workers/domains/" + cfg["domain_id"])
        need(domain.get("id") == cfg["domain_id"] and domain.get("hostname") == cfg["hostname"] and
             domain.get("service") == cfg["worker"] and domain.get("enabled") is True and
             domain.get("previews_enabled") is False, "WORKER_ROUTE_NOT_PINNED")
        need(subdomain.get("enabled") is False and subdomain.get("previews_enabled") is False, "WORKER_PUBLIC_ALIAS_ENABLED")

    app_root = "/access/apps/" + cfg["access_app_id"]
    app = get(app_root)
    need(app.get("id") == cfg["access_app_id"] and app.get("type") == "self_hosted" and
         app.get("domain") == cfg["hostname"], "ACCESS_APP_NOT_PINNED")
    if cfg.get("transport") == DEV_MODE:
        # Require explicit modern public destination metadata, not an ambiguous legacy domain alone.
        need(app.get("destinations") == [{"type": "public", "uri": cfg["hostname"]}] and
             app.get("self_hosted_domains", [cfg["hostname"]]) == [cfg["hostname"]],
             "ACCESS_DESTINATION_NOT_EXACT_HOST")
    policies = get(app_root + "/policies?per_page=100")
    need(isinstance(policies, list) and len(policies) == 1 and policies[0].get("decision") == "non_identity" and
         policies[0].get("include") == [{"service_token": {"token_id": cfg["access_token_id"]}}] and
         policies[0].get("require", []) == [] and policies[0].get("exclude", []) == [], "ACCESS_POLICY_NOT_SERVICE_ONLY")
    service = get("/access/service_tokens/" + cfg["access_token_id"])
    need(service.get("id") == cfg["access_token_id"] and service.get("client_id") == access_client_id, "ACCESS_TOKEN_NOT_PINNED")
    need(get(script + "/deployments?per_page=1").get("deployments") == live, "WORKER_VERSION_DRIFT");


def signed_case(sha, case, key, timestamp, nonce):
    need(full(HASH, key) and full(SHA, sha) and full(UUID, case) and full(UUID, nonce) and
         type(timestamp) is int and 1_000_000_000 <= timestamp <= 9_999_999_999, "HMAC_INPUT_INVALID")
    raw = json.dumps({"case_id": case}, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    body_sha = hashlib.sha256(raw).hexdigest()
    fields = (ENVELOPE, "POST", PATH, sha, str(timestamp), nonce, body_sha)
    signature = hmac.new(bytes.fromhex(key), "\n".join(fields).encode("ascii"), hashlib.sha256).hexdigest()
    return raw, {"X-JTD-Rail-TS": str(timestamp), "X-JTD-Rail-Nonce": nonce, "X-JTD-Rail-Signature": signature}


def validate_receipt(data, sha):
    keys = ("result","reviewed_sha","invoice_sha256","quote_sha256","quote_digest","currency",
            "upfront_minor","line_count","sandbox","sent","paid")
    need(obj(data,keys) and data["result"] == "SANDBOX_DRAFT_VERIFIED" and data["reviewed_sha"] == sha
         and all(full(HASH,data[k]) for k in ("invoice_sha256","quote_sha256","quote_digest"))
         and data["sandbox"] is True and data["sent"] is False and data["paid"] is False
         and data["currency"] == "USD" and type(data["upfront_minor"]) is int and 25_000 < data["upfront_minor"] <= 100_000_000
         and type(data["line_count"]) is int and 1 <= data["line_count"] <= 20, "DRAFT_RECEIPT_INVALID")
    return data


def post_one(cfg, sha, case, env, do_request=request, now=time.time, nonce=uuid.uuid4):
    client, access_secret = env.get("CF_ACCESS_CLIENT_ID"), env.get("CF_ACCESS_CLIENT_SECRET")
    need(full(TOKEN, client) and full(TOKEN, access_secret), "ACCESS_CREDENTIALS_UNAVAILABLE")
    body, sig = signed_case(sha, case, env.get("SANDBOX_INVOICE_RAIL_HMAC_KEY"), int(now()), str(nonce()))
    headers = {**sig, "Content-Type": "application/json", "Accept": "application/json",
               "CF-Access-Client-Id": client, "CF-Access-Client-Secret": access_secret}
    # An uncertain result after this point fences retries: no second POST, redirect, GET, or alternate channel here.
    try:
        kwargs = {"verified_workers_dev_host": cfg["hostname"]} if do_request is request and cfg.get("transport") == DEV_MODE else {}
        receipt = do_request(cfg["hostname"], PATH, verb="POST", headers=headers, body=body, **kwargs)
        return validate_receipt(receipt, sha)
    except (Halt, ValueError, TypeError, OSError):
        raise Halt("DRAFT_RESULT_UNCERTAIN_OR_DENIED_READ_ONLY_REVIEW_REQUIRED") from None


def execute(env, *, checkout, do_request=request, allow_post=False):
    sha, case = identity(env)
    checkout(sha)
    github_preflight(env, sha, do_request=do_request)
    if not allow_post:
        return {"result": "GITHUB_METADATA_PREFLIGHT_PASS"}
    need(env.get("INVOICE_SANDBOX_RAIL_ATTESTED") == "true", "ORCHESTRATION_NOT_ARMED")
    cfg = inventory(env.get("INVOICE_SANDBOX_INVENTORY_JSON", ""),
                    armed=env.get("INVOICE_SANDBOX_WORKERS_DEV_ARMED"),
                    account_id=env.get("INVOICE_SANDBOX_WORKERS_DEV_ACCOUNT_ID"),
                    suffix=env.get("INVOICE_SANDBOX_WORKERS_DEV_ACCOUNT_SUFFIX"))
    cloudflare_preflight(cfg, sha, env.get("CLOUDFLARE_INVOICE_METADATA_READ_TOKEN"),
                        env.get("CF_ACCESS_CLIENT_ID"), do_request)
    # Re-check exact protected main and current environment policy as close to the POST as possible.
    github_preflight(env, sha, do_request=do_request)
    return post_one(cfg, sha, case, env, do_request=do_request)


def check_checkout(sha):
    need(subprocess.check_output(["git","rev-parse","HEAD"], text=True).strip() == sha and
         subprocess.check_output(["git","status","--porcelain"], text=True) == "", "CHECKOUT_NOT_EXACT_CLEAN")


def main(argv):
    need(argv in (["preflight"],["once"]), "USAGE_INVALID")
    data = execute(os.environ, checkout=check_checkout, allow_post=argv == ["once"])
    canonical = json.dumps(data,sort_keys=True,separators=(",",":"))
    if argv == ["once"]:
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a",encoding="utf-8") as summary:
            summary.write("### PayPal Sandbox draft-only receipt\n\n```json\n" + canonical + "\n```\n")
    print(canonical)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Halt as exc:
        print("::error::" + str(exc))
        raise SystemExit(1) from None
    except (OSError, KeyError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        print("::error::ORCHESTRATION_METADATA_UNVERIFIABLE")
        raise SystemExit(1) from None
