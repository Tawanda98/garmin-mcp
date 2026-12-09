/**
 * Garmin Personal API -> MCP server, on Cloudflare Workers.
 *
 * Speaks MCP over HTTP (JSON-RPC 2.0) with no npm dependencies.
 *
 * Secrets (set with `wrangler secret put <NAME>`):
 *   GARMIN_API_KEY   your Garmin Connect Personal API key
 *   MCP_AUTH_TOKEN   a long random string; the only thing stopping
 *                    anyone who finds this URL from reading your data
 */

const GARMIN = "https://personal.connectapi.garmin.com";
const TOKEN_URL =
  GARMIN + "/personalapitoken-service/personal-api/personal-api-key/token";

const SERVER_INFO = { name: "garmin-personal", version: "1.0.0" };
const DEFAULT_PROTOCOL = "2025-06-18";

// Cached bearer token, reused while the isolate lives.
let cached = { token: null, expiresAt: 0 };

const KV_KEY = "config";

/**
 * Configuration comes from one of two places:
 *   - Wrangler secrets (GARMIN_API_KEY / MCP_AUTH_TOKEN), for CLI deploys
 *   - the KV store, written by the browser setup page
 * Secrets win when both are present.
 */
async function getConfig(env) {
  if (env.GARMIN_API_KEY && env.MCP_AUTH_TOKEN) {
    return { garminKey: env.GARMIN_API_KEY, authToken: env.MCP_AUTH_TOKEN, source: "secrets" };
  }
  if (!env.CONFIG) return null;
  const stored = await env.CONFIG.get(KV_KEY, { type: "json" });
  if (!stored?.garminKey || !stored?.authToken) return null;
  return { ...stored, source: "setup" };
}

// ---------------------------------------------------------------- helpers

const today = () => new Date().toISOString().slice(0, 10);

function daysAgo(n) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

/** Split a date range into windows; some Garmin endpoints reject long spans. */
function windows(start, end, days) {
  const out = [];
  let cursor = new Date(start + "T00:00:00Z");
  const final = new Date(end + "T00:00:00Z");
  while (cursor <= final) {
    const chunkEnd = new Date(cursor);
    chunkEnd.setUTCDate(chunkEnd.getUTCDate() + days - 1);
    const stop = chunkEnd > final ? final : chunkEnd;
    out.push([cursor.toISOString().slice(0, 10), stop.toISOString().slice(0, 10)]);
    cursor = new Date(stop);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

async function getToken(apiKey) {
  const now = Date.now();
  if (cached.token && now < cached.expiresAt) return cached.token;

  let res;
  for (let attempt = 1; attempt <= 3; attempt++) {
    res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { Authorization: `ApiKey ${apiKey}` },
    });
    if (res.ok) break;
    // 5xx from Garmin's gateway is usually transient; 4xx is not.
    if (res.status < 500 || attempt === 3) {
      throw new Error(
        `Garmin token request failed: ${res.status}. ` +
          (res.status >= 500
            ? "That is Garmin's auth service, not your key. Try again shortly."
            : "Check that your API key is valid and has not expired.")
      );
    }
    await new Promise((r) => setTimeout(r, attempt * 1500));
  }

  // Garmin returns the JWT as a bare JSON string.
  const body = (await res.text()).trim().replace(/^"|"$/g, "");
  let token = body;
  if (body.startsWith("{")) {
    const parsed = JSON.parse(body);
    token = parsed.access_token || parsed.accessToken || parsed.token;
  }
  if (!token) throw new Error("No access token in Garmin's response.");

  // Tokens last 24h; refresh a little early.
  cached = { token, expiresAt: now + 23 * 60 * 60 * 1000 };
  return token;
}

async function garminGet(ctx, path) {
  const token = await getToken(ctx.garminKey);
  const res = await fetch(GARMIN + path, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) {
    cached = { token: null, expiresAt: 0 }; // force a fresh token next call
    throw new Error("Garmin rejected the token (401). Try again.");
  }
  if (!res.ok) throw new Error(`Garmin ${res.status} on ${path}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

/** Fetch a windowed range and concatenate the results. */
async function garminRange(ctx, buildPath, start, end, days = 28) {
  const parts = [];
  const errors = [];
  const spans = windows(start, end, days);

  for (const [a, b] of spans) {
    try {
      const data = await garminGet(ctx, buildPath(a, b));
      if (Array.isArray(data)) parts.push(...data);
      else if (data) parts.push(data);
    } catch (err) {
      errors.push(`${a}..${b}: ${err.message}`);
    }
  }

  // Every window failing is a real failure, not an empty result.
  if (errors.length === spans.length && spans.length > 0) {
    throw new Error(`All ${spans.length} request(s) failed. ${errors[0]}`);
  }
  // Some failed: return what we have, but say so.
  if (errors.length) {
    return { data: parts, warning: `${errors.length} of ${spans.length} windows failed`, errors };
  }
  return parts;
}

// ---------------------------------------------------------------- tools

const DATE_RANGE = {
  type: "object",
  properties: {
    start_date: { type: "string", description: "YYYY-MM-DD. Defaults to 90 days ago." },
    end_date: { type: "string", description: "YYYY-MM-DD. Defaults to today." },
  },
};

const TOOLS = {
  list_activities: {
    description:
      "List Garmin activities (runs, walks, rides) with distance, duration, pace, heart rate, cadence, elevation and training effect.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: { type: "string", description: "YYYY-MM-DD. Defaults to 90 days ago." },
        end_date: { type: "string", description: "YYYY-MM-DD. Defaults to today." },
        limit: { type: "number", description: "Max activities to return. Default 100." },
      },
    },
    run: async (ctx, a) => {
      const start = a.start_date || daysAgo(90);
      const end = a.end_date || today();
      const limit = Math.min(a.limit || 100, 200);
      const all = [];
      let offset = 0;
      while (all.length < limit) {
        const page = Math.min(100, limit - all.length);
        const batch = await garminGet(
          ctx,
          `/activitylist-service/activities/search/activities` +
            `?start=${offset}&limit=${page}&startDate=${start}&endDate=${end}`
        );
        const rows = Array.isArray(batch) ? batch : [];
        if (!rows.length) break;
        all.push(...rows);
        offset += rows.length;
      }
      return all.map(summarise);
    },
  },

  get_activity: {
    description: "Full detail for one activity, including splits and lap data.",
    inputSchema: {
      type: "object",
      properties: { activity_id: { type: "number", description: "The activity's id." } },
      required: ["activity_id"],
    },
    run: (ctx, a) => garminGet(ctx, `/activity-service/activity/${a.activity_id}`),
  },

  get_sleep: {
    description: "Nightly sleep summaries: total, deep, light, REM and awake time.",
    inputSchema: DATE_RANGE,
    run: (ctx, a) =>
      garminRange(
        ctx,
        (x, y) => `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${x}&endDate=${y}`,
        a.start_date || daysAgo(90),
        a.end_date || today()
      ),
  },

  get_hrv: {
    description: "Daily heart rate variability with status and baseline range.",
    inputSchema: DATE_RANGE,
    run: (ctx, a) =>
      garminGet(
        ctx,
        `/hrv-service/hrv/daily/${a.start_date || daysAgo(90)}/${a.end_date || today()}`
      ),
  },

  get_vo2max: {
    description: "VO2max estimates over time.",
    inputSchema: DATE_RANGE,
    run: (ctx, a) =>
      garminGet(
        ctx,
        `/metrics-service/metrics/maxmet/daily/${a.start_date || daysAgo(90)}/${a.end_date || today()}`
      ),
  },

  get_stress: {
    description: "Daily stress scores.",
    inputSchema: DATE_RANGE,
    run: (ctx, a) =>
      garminRange(
        ctx,
        (x, y) => `/usersummary-service/stats/stress/daily/${x}/${y}`,
        a.start_date || daysAgo(90),
        a.end_date || today()
      ),
  },

  get_daily_summaries: {
    description: "Daily totals: steps, calories, resting heart rate, body battery, intensity minutes.",
    inputSchema: DATE_RANGE,
    run: (ctx, a) =>
      garminRange(
        ctx,
        (x, y) => `/usersummary-service/v2/dailysummaries?startDate=${x}&endDate=${y}`,
        a.start_date || daysAgo(90),
        a.end_date || today()
      ),
  },

  get_hr_zones: {
    description:
      "Configured heart rate zones. Returns every sport profile, each showing whether it is based on max HR or lactate threshold.",
    inputSchema: { type: "object", properties: {} },
    run: (ctx) => garminGet(ctx, "/biometric-service/heartRateZones/v2"),
  },

  get_profile: {
    description: "User profile settings: units, thresholds, personal details.",
    inputSchema: { type: "object", properties: {} },
    run: (ctx) => garminGet(ctx, "/userprofile-service/userprofile/settings"),
  },
};

/** Trim an activity record down to the fields worth reading. */
function summarise(a) {
  const dist = a.distance;
  const dur = a.duration || a.movingDuration || a.elapsedDuration;
  const round = (v, p = 1) => (typeof v === "number" ? Number(v.toFixed(p)) : null);
  let pace = null;
  if (dist > 0 && dur > 0) {
    const perKm = dur / (dist / 1000);
    pace = `${Math.floor(perKm / 60)}:${String(Math.round(perKm % 60)).padStart(2, "0")}`;
  }
  return {
    activityId: a.activityId,
    date: (a.startTimeLocal || "").slice(0, 10),
    name: a.activityName,
    type: a.activityType?.typeKey,
    distance_km: round(dist / 1000, 2),
    duration_min: round(dur / 60),
    pace_per_km: pace,
    avg_hr: round(a.averageHR, 0),
    max_hr: round(a.maxHR, 0),
    avg_cadence: round(a.averageRunningCadenceInStepsPerMinute, 0),
    elevation_gain_m: round(a.elevationGain, 0),
    calories: round(a.calories, 0),
    aerobic_te: round(a.aerobicTrainingEffect),
    anaerobic_te: round(a.anaerobicTrainingEffect),
    vo2max: round(a.vO2MaxValue, 0),
  };
}

// ---------------------------------------------------------------- MCP plumbing

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleRpc(msg, ctx) {
  const { id, method, params } = msg;

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      });

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      return rpcResult(id, {
        tools: Object.entries(TOOLS).map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: t.inputSchema,
        })),
      });

    case "tools/call": {
      const tool = TOOLS[params?.name];
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${params?.name}`);
      try {
        const data = await tool.run(ctx, params.arguments || {});
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(data, null, 1) }],
        });
      } catch (err) {
        return rpcResult(id, {
          content: [{ type: "text", text: `Error: ${err.message}` }],
          isError: true,
        });
      }
    }

    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// ---------------------------------------------------------------- setup page

const PAGE = (title, body) => new Response(
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.6 system-ui, -apple-system, Segoe UI, sans-serif;
         max-width: 34rem; margin: 0 auto; padding: 2.5rem 1.25rem; }
  h1 { font-size: 1.5rem; margin-bottom: .25rem; }
  .sub { opacity: .7; margin-top: 0; }
  label { display: block; font-weight: 600; margin: 1.5rem 0 .4rem; }
  input { width: 100%; padding: .7rem; font: inherit; border-radius: .5rem;
          border: 1px solid #8884; background: #8881; box-sizing: border-box; }
  button { margin-top: 1.5rem; padding: .7rem 1.4rem; font: inherit; font-weight: 600;
           border: 0; border-radius: .5rem; background: #2563eb; color: #fff; cursor: pointer; }
  code, .val { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: .9rem;
               background: #8881; padding: .6rem .7rem; border-radius: .4rem;
               display: block; word-break: break-all; margin: .3rem 0 1rem; }
  .note { font-size: .9rem; opacity: .75; }
  .ok { color: #16a34a; font-weight: 600; }
  a { color: #2563eb; }
</style></head><body>${body}</body></html>`,
  { headers: { "content-type": "text/html; charset=utf-8" } }
);

const setupForm = (error) => PAGE("Set up your Garmin connector", `
  <h1>Garmin connector</h1>
  <p class="sub">One step left. This runs entirely on your own Cloudflare account.</p>
  ${error ? `<p style="color:#dc2626"><strong>${error}</strong></p>` : ""}
  <form method="POST" action="/setup">
    <label for="k">Your Garmin Personal API key</label>
    <input id="k" name="apiKey" type="password" required autocomplete="off"
           placeholder="Paste it here">
    <p class="note">Get one at
      <a href="https://connect.garmin.com/app/settings/personalApiToken" target="_blank"
         rel="noopener">connect.garmin.com &rarr; Personal API Key</a>.
      Garmin shows it once, so copy it before closing that page.</p>
    <button type="submit">Save and finish</button>
  </form>
  <p class="note">Your key is stored in your own Cloudflare account. It is never sent
  anywhere else, and whoever shared this template cannot see it.</p>
`);

const doneePage = (url, token) => PAGE("Connector ready", `
  <h1>Ready <span class="ok">&check;</span></h1>
  <p class="sub">Add this to Claude or ChatGPT as a custom connector.</p>
  <label>Server URL</label><div class="val">${url}</div>
  <label>Authentication</label><div class="val">API key / Bearer token</div>
  <label>Token</label><div class="val">${token}</div>
  <p class="note"><strong>Copy the token now.</strong> This page will not show it again.</p>
  <p class="note">In Claude: Settings &rarr; Connectors &rarr; Add custom connector.
  In ChatGPT: Settings &rarr; Connectors &rarr; Add.</p>
  <p class="note">Then ask it something like &ldquo;what were my last five runs?&rdquo;</p>
`);

const randomToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(36));
  return btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, "").slice(0, 44);
};

// ---------------------------------------------------------------- entrypoint

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const config = await getConfig(env);

    if (url.pathname === "/health") {
      return new Response(config ? "ok" : "unconfigured", { status: 200 });
    }

    // ---- browser setup, only while unconfigured ----
    if (url.pathname === "/setup" && request.method === "POST") {
      if (config) return PAGE("Already set up", "<h1>Already set up</h1><p>This connector is configured. To start over, delete the <code>config</code> entry from its KV namespace in the Cloudflare dashboard.</p>");
      if (!env.CONFIG) return PAGE("Not available", "<h1>Storage missing</h1><p>This Worker has no KV namespace bound, so browser setup is unavailable. Set GARMIN_API_KEY and MCP_AUTH_TOKEN as secrets instead.</p>");

      const form = await request.formData();
      const apiKey = (form.get("apiKey") || "").toString().trim();
      if (!apiKey) return setupForm("Please paste your key.");

      // Prove the key works before storing it.
      try {
        await getToken(apiKey);
      } catch (err) {
        return setupForm(`Garmin rejected that key. ${err.message}`);
      }

      const authToken = randomToken();
      await env.CONFIG.put(KV_KEY, JSON.stringify({ garminKey: apiKey, authToken }));
      return doneePage(url.origin, authToken);
    }

    if (request.method === "GET") {
      if (!config) return setupForm(null);
      return PAGE("Garmin connector", `
        <h1>Garmin connector</h1>
        <p class="sub">Running and configured.</p>
        <label>Server URL</label><div class="val">${url.origin}</div>
        <p class="note">Add it in your assistant's connector settings with the token you
        saved during setup. Lost it? Delete the <code>config</code> entry from this
        Worker's KV namespace in the Cloudflare dashboard and reload this page to start again.</p>
      `);
    }

    // ---- everything below is the MCP endpoint ----
    if (!config) {
      return new Response("Not configured. Open this URL in a browser first.", { status: 503 });
    }

    const auth = request.headers.get("Authorization") || "";
    if (auth !== `Bearer ${config.authToken}`) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
    }

    const ctx = { garminKey: config.garminKey };
    const messages = Array.isArray(body) ? body : [body];
    const replies = [];
    for (const msg of messages) {
      if (msg.id === undefined || msg.id === null) continue;
      replies.push(await handleRpc(msg, ctx));
    }
    if (!replies.length) return new Response(null, { status: 202 });

    return Response.json(Array.isArray(body) ? replies : replies[0]);
  },
};
