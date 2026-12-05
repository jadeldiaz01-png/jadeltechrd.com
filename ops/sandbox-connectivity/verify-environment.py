"""Validate the isolated diagnostic Environment before any provider credentials are used."""

import json
import os
import re
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = "https://api.github.com/repos/jadeldiaz01-png/jadeltechrd.com/"
NAME = "paypal-d1-sandbox-connectivity"
OWNER = 291947580


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise HTTPError(req.full_url, code, "redirect denied", headers, fp)


def verify(sha, main, env, branches):
    rules = env.get("protection_rules")
    if not isinstance(rules, list):
        return False
    required = [r for r in rules if r.get("type") == "required_reviewers"]
    if len(required) != 1:
        return False
    reviewers = required[0].get("reviewers")
    policies = branches.get("branch_policies")
    return (
        main.get("protected") is True and main.get("commit", {}).get("sha") == sha
        and env.get("name") == NAME and env.get("can_admins_bypass") is not True
        and required[0].get("prevent_self_review") is True
        and isinstance(reviewers, list) and len(reviewers) == 1
        and reviewers[0].get("type") == "User" and reviewers[0].get("reviewer", {}).get("id") == OWNER
        and env.get("deployment_branch_policy") == {"protected_branches": False, "custom_branch_policies": True}
        and branches.get("total_count") == 1 and isinstance(policies, list) and len(policies) == 1
        and policies[0].get("type") == "branch" and policies[0].get("name") == "main"
    )


def main():
    sha, token = os.environ.get("GITHUB_SHA", ""), os.environ.get("PREFLIGHT_GITHUB_TOKEN", "")
    if (not re.fullmatch(r"[0-9a-f]{40}", sha) or not token
            or os.environ.get("GITHUB_EVENT_NAME") != "workflow_dispatch"
            or os.environ.get("GITHUB_RUN_ATTEMPT") != "1"
            or os.environ.get("GITHUB_REF") != "refs/heads/main"
            or os.environ.get("GITHUB_REPOSITORY") != "jadeldiaz01-png/jadeltechrd.com"):
        return False
    headers = {"Accept": "application/vnd.github+json", "Authorization": "Bearer " + token}
    opener = build_opener(NoRedirect())

    def get(path):
        with opener.open(Request(ROOT + path, headers=headers), timeout=8) as response:
            return json.loads(response.read(262144))

    try:
        path = "environments/" + NAME
        return verify(sha, get("branches/main"), get(path), get(path + "/deployment-branch-policies?per_page=100"))
    except Exception:
        return False


if __name__ == "__main__":
    ok = main()
    print("SANDBOX_CONNECTIVITY_ENVIRONMENT=" + ("PASS" if ok else "HOLD"))
    raise SystemExit(0 if ok else 1)
