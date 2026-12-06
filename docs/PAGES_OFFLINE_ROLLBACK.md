# Offline Pages rollback rehearsal

This procedure never publishes to GitHub Pages, updates Cloudflare, calls PayPal, opens a firewall port, or restores a production database. It validates the **static** Pages bundle only. Do not run the release workflow as a shortcut: it includes production deployment.

1. Use two dedicated checkouts. The baseline must be a known good, retained release that you have separately validated for the intended destination. For a lab exercise it can be an older source revision, but label it as a lab baseline.
2. In each checkout, run the offline `Stage immutable frontend asset` and `Build deterministic deployment evidence and CycloneDX SBOM` steps from that revision’s `.github/workflows/pages.yml` only, using its exact `GITHUB_SHA` and the repository name. Use an empty staging directory for each revision. Do not run any attestation, artifact upload, or deploy step to build the local fixtures.
3. Use the trusted release digests in the arguments below. For real deployment gate evidence, independently download the official release and verify its digest and attestation with the approved workflow. A locally rebuilt tar and manifest are not production provenance.

```sh
python3 -B scripts/verify-pages-rollback.py \
  --baseline /path/to/baseline/evidence --baseline-sha BASE_SHA --baseline-digest BASE_SHA256 \
  --candidate /path/to/candidate/evidence --candidate-sha CANDIDATE_SHA --candidate-digest CANDIDATE_SHA256
```

The tool restores both allowlisted packages into temporary directories, verifies the archive and every file, and serves a local-only canary. It rejects a tampered bundle without changing the active release, then returns to the baseline and verifies the immutable frontend link. It reports local milliseconds only, not production recovery time.

Before public promotion, verify the real Pages deployment and retained rollback bundle, prove alert delivery, and validate DNS/TLS from an independent observation point. If the release depends on a Worker or D1, validate those services with a private isolated staging environment and a separate restore drill. Do not assume changing the frontend release rolls back database writes.
