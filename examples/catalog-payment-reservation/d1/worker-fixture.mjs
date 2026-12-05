// Runtime entry point for the Miniflare tests only; never expose any route remotely.
import { makeFixtureD1Bridge } from "./bridge.mjs";

const OPS = new Set(["seedAcceptedFixture","holdQuote","loadReservation","claimSandbox","bindKnownInvoice","finalizeKnownInvoice"]);
const approvedSha = "a".repeat(40);
export default {
  async fetch(req, env) {
    if (req.method !== "POST" || new URL(req.url).hostname !== "fixture.invalid")
      return new Response("Test binding only",{status:404});
    const op = new URL(req.url).pathname.slice(1);
    if (!OPS.has(op)) return new Response("Test binding only",{status:404});
    const bridge = await makeFixtureD1Bridge({
      DB:env.DB, mode:"LOCAL_D1_FIXTURE", approvedSha,
      now:()=>Date.parse("2026-12-01T10:00:00Z"),
    });
    return Response.json(await bridge[op](await req.json()));
  }
};
