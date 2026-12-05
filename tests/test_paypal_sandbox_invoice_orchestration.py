"""No remote calls: the complete prepare-to-POST contract uses a recording double."""

from copy import deepcopy
import hashlib
import hmac
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("rail", ROOT / "scripts/paypal-sandbox-invoice-orchestration.py")
rail = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rail)
SHA = "3" * 40
UUID = lambda number: f"00000000-0000-4000-8000-{number:012d}"
CASE = UUID(1)
INVENTORY = {
    "account_id":"a"*32, "d1_id":UUID(2),
    "d1_name":"jadel-catalog-invoice-sandbox-isolated", "worker":"jadel-catalog-invoice-sandbox-isolated",
    "worker_version":UUID(3), "domain_id":UUID(4), "hostname":"invoice-sandbox-isolated.jadeltechrd.com",
    "access_app_id":UUID(5), "access_token_id":UUID(6),
}
DEV_SUFFIX = "sandbox-fixture"
DEV_ACCOUNT = "b"*32
DEV_INVENTORY = {k:v for k,v in INVENTORY.items() if k != "domain_id"}
DEV_INVENTORY.update(account_id=DEV_ACCOUNT, transport=rail.DEV_MODE,
                     hostname=INVENTORY["worker"]+"."+DEV_SUFFIX+".workers.dev")
BODY = {
    "result":"SANDBOX_DRAFT_VERIFIED","reviewed_sha":SHA,"invoice_sha256":"1"*64,
    "quote_sha256":"2"*64,"quote_digest":"3"*64,"currency":"USD","upfront_minor":90000,
    "line_count":1,"sandbox":True,"sent":False,"paid":False,
}
ENV = {
    "GITHUB_EVENT_NAME":"workflow_dispatch","GITHUB_RUN_ATTEMPT":"1","GITHUB_REPOSITORY":rail.REPO,
    "GITHUB_REF":"refs/heads/main","GITHUB_REF_PROTECTED":"true","GITHUB_SHA":SHA,
    "INPUT_EXPECTED_SHA":SHA,"INPUT_CASE_ID":CASE,"INPUT_CONSENT":rail.CONSENT,
    "ORCHESTRATION_GITHUB_TOKEN":"fixture-test-github-token",
    "INVOICE_SANDBOX_RAIL_ATTESTED":"true","INVOICE_SANDBOX_INVENTORY_JSON":json.dumps(INVENTORY),
    "CLOUDFLARE_INVOICE_METADATA_READ_TOKEN":"fixture-dedicated-read-token",
    "CF_ACCESS_CLIENT_ID":"fixture-access-client-token",
    "CF_ACCESS_CLIENT_SECRET":"fixture-access-secret-token",
    "SANDBOX_INVOICE_RAIL_HMAC_KEY":"ab"*32,
}


DEV_ENV = {**ENV, "INVOICE_SANDBOX_INVENTORY_JSON":json.dumps(DEV_INVENTORY),
           "INVOICE_SANDBOX_WORKERS_DEV_ARMED":"true", "INVOICE_SANDBOX_WORKERS_DEV_ACCOUNT_ID":DEV_ACCOUNT,
           "INVOICE_SANDBOX_WORKERS_DEV_ACCOUNT_SUFFIX":DEV_SUFFIX}


class Records:
    def __init__(self):
        self.calls = []
        self.main = {"protected":True,"commit":{"sha":SHA}}
        self.environment = {"name":rail.ENVIRONMENT,"deployment_branch_policy":
            {"protected_branches":False,"custom_branch_policies":True},"protection_rules":[
            {"type":"required_reviewers","prevent_self_review":True,"reviewers":[{"type":"User","reviewer":{"id":42}}]}]}
        self.branch_policy = {"total_count":1,"branch_policies":[{"name":"main","type":"branch"}]}
        self.resource = {"uuid":INVENTORY["d1_id"],"name":INVENTORY["d1_name"]}
        self.active = {"deployments":[{"id":UUID(10),"versions":[{"version_id":INVENTORY["worker_version"],"percentage":100}]}]}
        items = [{"name":name,"type":kind} for name,kind in rail.VERSION_BINDINGS.items()]
        props = {"DB":{"id":INVENTORY["d1_id"]},"EXPECTED_SHA":{"text":SHA},"STAGE_MODE":{"text":rail.MODE},
                 "STAGING_D1_NAMESPACE":{"text":INVENTORY["d1_name"]}, "STAGE_EXPECTED_HOST":{"text":INVENTORY["hostname"]}}
        self.version = {"id":INVENTORY["worker_version"],"resources":{"bindings":[{**b,**props.get(b["name"],{})} for b in items]}}
        self.domain = {"id":INVENTORY["domain_id"],"hostname":INVENTORY["hostname"],"service":INVENTORY["worker"],
                       "enabled":True,"previews_enabled":False}
        self.subdomain = {"enabled":False,"previews_enabled":False}
        self.app = {"id":INVENTORY["access_app_id"],"type":"self_hosted","domain":INVENTORY["hostname"]}
        self.policies = [{"decision":"non_identity","include":[{"service_token":{"token_id":INVENTORY["access_token_id"]}}],
                          "exclude":[],"require":[]}]
        self.service = {"id":INVENTORY["access_token_id"],"client_id":ENV["CF_ACCESS_CLIENT_ID"]}
        self.receipt = deepcopy(BODY)
        self.post_error = None

    def workers_dev(self):
        self.subdomain["enabled"] = True
        self.account_subdomain = {"subdomain":DEV_SUFFIX}
        self.app.update(domain=DEV_INVENTORY["hostname"],
                        destinations=[{"type":"public","uri":DEV_INVENTORY["hostname"]}])
        bindings = self.version["resources"]["bindings"]
        next(b for b in bindings if b["name"]=="STAGE_EXPECTED_HOST")["text"] = DEV_INVENTORY["hostname"]
        bindings.append({"name":"STAGE_WORKERS_DEV_ARMED","type":"plain_text","text":"true"})
        return self

    def __call__(self, host, path, verb="GET", headers=None, body=None):
        self.calls.append((host,path,verb,headers,body))
        if verb == "POST":
            if self.post_error:
                raise self.post_error
            return deepcopy(self.receipt)
        if host == "api.github.com":
            if path.endswith("/branches/main"): return self.main
            if "/deployment-branch-policies?" in path: return self.branch_policy
            if "/environments/" in path: return self.environment
        if host == "api.cloudflare.com":
            if "/d1/database/" in path: result = self.resource
            elif "/deployments?" in path: result = self.active
            elif "/versions/" in path: result = self.version
            elif "/workers/domains/" in path: result = self.domain
            elif path.endswith("/workers/subdomain"): result = self.account_subdomain
            elif path.endswith("/subdomain"): result = self.subdomain
            elif "/policies?" in path: result = self.policies
            elif "/access/apps/" in path: result = self.app
            elif "/access/service_tokens/" in path: result = self.service
            else: raise AssertionError(path)
            return {"success":True,"result":result}
        raise AssertionError((host,path,verb))

    def posts(self):
        return [x for x in self.calls if x[2] == "POST"]


class OrchestrationTests(unittest.TestCase):
    def invoke(self, records, *, env=None, posts=True):
        return rail.execute(env or ENV, checkout=lambda s:self.assertEqual(s,SHA), do_request=records, allow_post=posts)

    def test_offline_full_entry_locks_destination_and_all_post_fields(self):
        r = Records()
        self.assertEqual(self.invoke(r), BODY)
        self.assertEqual(len(r.posts()), 1)
        host,path,verb,header,body = r.posts()[0]
        self.assertEqual((host,path,verb), (INVENTORY["hostname"],rail.PATH,"POST"))
        self.assertEqual(json.loads(body), {"case_id":CASE})
        self.assertEqual(header["CF-Access-Client-Id"],ENV["CF_ACCESS_CLIENT_ID"])
        self.assertNotIn("Authorization",header)
        sign = "\n".join((rail.ENVELOPE,"POST",rail.PATH,SHA,header["X-JTD-Rail-TS"],
                          header["X-JTD-Rail-Nonce"],hashlib.sha256(body).hexdigest()))
        self.assertEqual(header["X-JTD-Rail-Signature"],hmac.new(bytes.fromhex(ENV["SANDBOX_INVOICE_RAIL_HMAC_KEY"]),
                                                                  sign.encode("ascii"),hashlib.sha256).hexdigest())
        for dest, url, method, values, _ in r.calls[:-1]:
            self.assertIn(dest, ("api.cloudflare.com","api.github.com"))
            self.assertEqual(method,"GET")
            self.assertNotIn("CF-Access-Client-Secret",values)

    def test_workers_dev_reads_stable_account_and_script_metadata_and_posts_once_exact_host(self):
        r = Records().workers_dev()
        self.assertEqual(self.invoke(r,env=DEV_ENV),BODY)
        self.assertEqual([x[0] for x in r.posts()],[DEV_INVENTORY["hostname"]])
        cf = [x[1] for x in r.calls if x[0]=="api.cloudflare.com"]
        root = "/client/v4/accounts/"+DEV_ACCOUNT
        self.assertTrue(all(x.startswith(root+"/") for x in cf))
        self.assertIn(root+"/workers/subdomain",cf)
        self.assertIn(root+"/workers/scripts/"+DEV_INVENTORY["worker"]+"/subdomain",cf)
        self.assertFalse(any("/workers/domains/" in x for x in cf))
        with self.assertRaisesRegex(rail.Halt,"HOST_NOT_ALLOWLISTED"):
            rail.request(DEV_INVENTORY["hostname"],rail.PATH,verb="POST",body=b"{}")

    def test_workers_dev_missing_or_wrong_arming_account_route_and_access_fail_closed(self):
        for k,v in (("INVOICE_SANDBOX_WORKERS_DEV_ARMED",""),
                    ("INVOICE_SANDBOX_WORKERS_DEV_ACCOUNT_ID",INVENTORY["account_id"]),
                    ("INVOICE_SANDBOX_WORKERS_DEV_ACCOUNT_SUFFIX","wrong-account"),
                    ("INVOICE_SANDBOX_INVENTORY_JSON",json.dumps(dict(DEV_INVENTORY,hostname="jadeltechrd.com"))),
                    ("INVOICE_SANDBOX_INVENTORY_JSON",json.dumps(dict(DEV_INVENTORY,hostname="*.workers.dev")))):
            r=Records().workers_dev()
            with self.assertRaises(rail.Halt):
                self.invoke(r,env={**DEV_ENV,k:v})
            self.assertFalse(r.posts())
        for mutate in (lambda r:r.account_subdomain.clear(),lambda r:r.account_subdomain.update(subdomain="other"),
                       lambda r:r.subdomain.update(previews_enabled=True), lambda r:r.subdomain.pop("previews_enabled"),
                       lambda r:r.app.pop("destinations"), lambda r:r.app["destinations"][0].update(uri="*.workers.dev"),
                       lambda r:r.app["destinations"].append({"type":"public","uri":"jadeltechrd.com"}),
                       lambda r:r.policies.append({"decision":"bypass"}),
                       lambda r:r.version["resources"]["bindings"][-1].update(text="false")):
            r=Records().workers_dev()
            mutate(r)
            with self.assertRaises(rail.Halt):
                self.invoke(r,env=DEV_ENV)
            self.assertFalse(r.posts())

    def test_preflight_only_does_not_read_cloudflare_or_send(self):
        r=Records()
        self.assertEqual(self.invoke(r,posts=False),{"result":"GITHUB_METADATA_PREFLIGHT_PASS"})
        self.assertEqual({call[0] for call in r.calls},{"api.github.com"})

    def test_rerun_unprotected_stale_and_unarmed_have_no_post(self):
        for key,value in (("GITHUB_RUN_ATTEMPT","2"),("GITHUB_REF","refs/heads/x"),
                          ("GITHUB_REF_PROTECTED","false"),("INPUT_EXPECTED_SHA","4"*40),
                          ("INPUT_CONSENT","wrong"),("GITHUB_EVENT_NAME","push"),
                          ("INVOICE_SANDBOX_RAIL_ATTESTED","")):
            with self.subTest(key=key):
                r=Records()
                with self.assertRaises(rail.Halt):
                    self.invoke(r,env={**ENV,key:value})
                self.assertFalse(r.posts())

    def test_missing_unsafe_environment_and_invalid_metadata_prevent_post(self):
        mutations = [
            lambda r:r.main.update(protected=False),
            lambda r:r.environment.update(name="d1-recovery-drill"),
            lambda r:r.environment["protection_rules"][0].update(prevent_self_review=False),
            lambda r:r.branch_policy["branch_policies"][0].update(name="*"),
            lambda r:r.resource.update(name="jadel-commercial-runtime"),
            lambda r:r.active["deployments"][0]["versions"][0].update(percentage=99),
            lambda r:r.version["resources"]["bindings"][0].update(id=UUID(99)),
            lambda r:r.domain.update(hostname="jadeltechrd.com"),
            lambda r:r.subdomain.update(enabled=True),
            lambda r:r.policies[0].update(decision="bypass"),
            lambda r:r.policies[0]["include"][0]["service_token"].update(token_id=UUID(7)),
            lambda r:r.service.update(client_id="other-access-token"),
        ]
        for fn in mutations:
            r=Records(); fn(r)
            with self.assertRaises(rail.Halt):
                self.invoke(r)
            self.assertEqual(len(r.posts()),0)

    def test_timeout_or_bad_receipt_means_no_retry_or_fallback(self):
        for error,change in ((TimeoutError("not for logs"),{}),(None,{"paid":True}),
                             (None,{"invoice_id":"provider-raw-id"}),(None,{"upfront_minor":25000})):
            r=Records();r.post_error=error;r.receipt.update(change)
            with self.assertRaisesRegex(rail.Halt,"DRAFT_RESULT_UNCERTAIN_OR_DENIED_READ_ONLY_REVIEW_REQUIRED"):
                self.invoke(r)
            self.assertEqual(len(r.posts()),1)
            self.assertEqual(r.calls[-1][2],"POST")

    def test_underlying_http_client_rejects_redirection_without_following_it(self):
        class Redirect:
            status=302
            def read(self,*_):
                return b""
        with patch.object(rail.http.client,"HTTPSConnection") as connection:
            connection.return_value.getresponse.return_value=Redirect()
            with self.assertRaisesRegex(rail.Halt,"RESPONSE_NOT_VERIFIED"):
                rail.request(INVENTORY["hostname"],rail.PATH,verb="POST",body=b"{}")
            connection.return_value.request.assert_called_once()
            with self.assertRaisesRegex(rail.Halt,"HOST_NOT_ALLOWLISTED"):
                rail.request("api-m.paypal.com",rail.PATH,verb="POST",body=b"{}")
            connection.assert_called_once()

    def test_yaml_is_dispatch_only_with_review_gate_and_no_fallback_secrets(self):
        import yaml
        path = ROOT / ".github/workflows/paypal-sandbox-invoice-draft.yml"
        source = path.read_text()
        data = yaml.load(source,Loader=yaml.BaseLoader)
        self.assertEqual(set(data["on"]),{"workflow_dispatch"})
        self.assertEqual(set(data["on"]["workflow_dispatch"]["inputs"]),{"expected_sha","case_id","consent"})
        self.assertEqual(data["permissions"],{"contents":"read","actions":"read"})
        verify, one = data["jobs"]["verify"], data["jobs"]["one-draft"]
        self.assertNotIn("environment",verify)
        self.assertEqual(one["environment"],"${{ needs.verify.outputs.approved_environment }}")
        self.assertIn("approved_environment="+rail.ENVIRONMENT,verify["steps"][-1]["run"])
        self.assertIn("needs.verify.outputs.approved_environment == '"+rail.ENVIRONMENT+"'",one["if"])
        self.assertEqual(one["needs"],"verify")
        self.assertIn("needs.verify.result == 'success'",one["if"])
        secret_env = one["steps"][-1]["env"]
        self.assertEqual({k for k,v in secret_env.items() if "secrets." in v},{
             "CLOUDFLARE_INVOICE_METADATA_READ_TOKEN","CF_ACCESS_CLIENT_ID","CF_ACCESS_CLIENT_SECRET","SANDBOX_INVOICE_RAIL_HMAC_KEY"})
        self.assertNotIn("|| secrets.",source)
        self.assertNotIn("wrangler",source)
        self.assertEqual(data["concurrency"]["cancel-in-progress"],"false")
        for job in (verify,one):
            self.assertRegex(job["steps"][0]["uses"],r"@"+rail.SHA+r"$")
            self.assertEqual(job["steps"][0]["with"]["persist-credentials"],"false")
