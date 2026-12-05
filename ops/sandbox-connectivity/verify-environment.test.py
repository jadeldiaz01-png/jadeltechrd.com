import copy
import runpy
import unittest
from pathlib import Path

impl = runpy.run_path(str(Path(__file__).with_name("verify-environment.py")))
SHA = "a" * 40
MAIN = {"protected": True, "commit": {"sha": SHA}}
ENV = {
    "name": impl["NAME"], "can_admins_bypass": False,
    "deployment_branch_policy": {"protected_branches": False, "custom_branch_policies": True},
    "protection_rules": [{
        "type": "required_reviewers", "prevent_self_review": True,
        "reviewers": [{"type": "User", "reviewer": {"id": impl["OWNER"]}}],
    }],
}
BRANCHES = {"total_count": 1, "branch_policies": [{"name": "main", "type": "branch"}]}


class PolicyTests(unittest.TestCase):
    def test_exact_contract(self):
        self.assertTrue(impl["verify"](SHA, MAIN, ENV, BRANCHES))

    def test_drift_and_unprotected_ref(self):
        for main in [{"protected": False, "commit": {"sha": SHA}}, {"protected": True, "commit": {"sha": "b" * 40}}]:
            self.assertFalse(impl["verify"](SHA, main, ENV, BRANCHES))

    def test_wrong_environment_or_no_reviewer(self):
        for changes in [{"name": "production"}, {"protection_rules": []}, {"can_admins_bypass": True}]:
            self.assertFalse(impl["verify"](SHA, MAIN, {**ENV, **changes}, BRANCHES))

    def test_admin_bypass_evidence_is_mandatory(self):
        for value in (None, "false", 0):
            self.assertFalse(impl["verify"](SHA, MAIN, {**ENV, "can_admins_bypass": value}, BRANCHES))
        no_evidence = {key: value for key, value in ENV.items() if key != "can_admins_bypass"}
        self.assertFalse(impl["verify"](SHA, MAIN, no_evidence, BRANCHES))

    def test_self_review_or_reviewer_swap(self):
        for key, value in [("prevent_self_review", False), ("reviewers", [{"type": "User", "reviewer": {"id": 2}}])]:
            env = copy.deepcopy(ENV)
            env["protection_rules"][0][key] = value
            self.assertFalse(impl["verify"](SHA, MAIN, env, BRANCHES))

    def test_wildcard_and_main_tag_do_not_qualify(self):
        for name, kind in [("*", "branch"), ("main", "tag")]:
            self.assertFalse(impl["verify"](SHA, MAIN, ENV, {
                "total_count": 1, "branch_policies": [{"name": name, "type": kind}]
            }))


if __name__ == "__main__":
    unittest.main()
