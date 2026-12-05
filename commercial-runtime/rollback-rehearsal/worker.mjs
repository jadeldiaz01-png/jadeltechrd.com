export default {
  async fetch(request, env) {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/health") {
      return new Response(null, {status:404});
    }
    if (!["A","B"].includes(env.REHEARSAL_MARKER)) return new Response(null,{status:503});
    try {
      const row=await env.REHEARSAL_DB.prepare("SELECT 1 AS ready").first();
      if (row?.ready !== 1) return new Response(null,{status:503});
    } catch { return new Response(null,{status:503}); }
    return Response.json({status:"ok", marker:env.REHEARSAL_MARKER, d1:"read_ok", payments:"disabled"},
      {headers:{"Cache-Control":"no-store"}});
  },
};
