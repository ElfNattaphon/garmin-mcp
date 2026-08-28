import express, { type Request, type Response } from "express";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  FileTokenStorage,
  GarminConnectSDK,
  summarizeActivityDetails,
} from "garmin-connect-sdk";

const PORT = Number(process.env.PORT ?? 10000);
const HOST = "0.0.0.0";
const MCP_API_KEY = process.env.MCP_API_KEY;
const TOKEN_DIR = process.env.GARMIN_TOKEN_PATH ?? "/tmp/garmin-tokens";

await mkdir(TOKEN_DIR, { recursive: true });

const garmin = new GarminConnectSDK({
  storage: new FileTokenStorage(TOKEN_DIR),
  timeoutMs: 30_000,
  maxRetries: 2,
});

let garminReady: Promise<void> | null = null;
async function ensureGarmin(): Promise<void> {
  if (garminReady) return garminReady;
  garminReady = (async () => {
    if (await garmin.restoreSession()) return;
    const email = process.env.GARMIN_EMAIL;
    const password = process.env.GARMIN_PASSWORD;
    const mfaCode = process.env.GARMIN_MFA_CODE || undefined;
    if (!email || !password) {
      throw new Error("GARMIN_EMAIL and GARMIN_PASSWORD are required");
    }
    await garmin.login({ email, password, mfaCode });
  })().catch((error) => {
    garminReady = null;
    throw error;
  });
  return garminReady;
}

function asText(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function makeServer() {
  const server = new McpServer({ name: "garmin-mcp", version: "1.0.0" });

  server.registerTool(
    "garmin_profile",
    { description: "Get the Garmin Connect profile for the configured account." },
    async () => {
      await ensureGarmin();
      return asText(await garmin.user.getProfile());
    },
  );

  server.registerTool(
    "garmin_recent_activities",
    {
      description: "List recent Garmin activities. Useful for running/training analysis.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(10),
        start: z.number().int().min(0).default(0),
        type: z.string().optional().describe("Optional activity type such as running"),
      },
    },
    async ({ limit, start, type }) => {
      await ensureGarmin();
      const activities = await garmin.activities.list({ limit, start });
      if (!type) return asText(activities);
      const needle = type.toLowerCase();
      const filtered = activities.filter((activity: any) => {
        const activityType =
          activity?.activityType?.typeKey ??
          activity?.activityType?.typeId ??
          activity?.activityType ??
          "";
        return String(activityType).toLowerCase().includes(needle);
      });
      return asText(filtered);
    },
  );

  server.registerTool(
    "garmin_activity",
    {
      description: "Get one Garmin activity plus a redacted metric summary. Location is redacted by default.",
      inputSchema: { activityId: z.union([z.string(), z.number()]) },
    },
    async ({ activityId }) => {
      await ensureGarmin();
      const id = String(activityId);
      const [activity, details] = await Promise.all([
        garmin.activities.get(id),
        garmin.activities.getDetails(id, { maxChartSize: 1000, maxPolylineSize: 1000 }),
      ]);
      return asText({ activity, metrics: summarizeActivityDetails(details) });
    },
  );

  server.registerTool(
    "garmin_sleep",
    {
      description: "Get sleep data for a YYYY-MM-DD date.",
      inputSchema: { date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/) },
    },
    async ({ date }) => {
      await ensureGarmin();
      return asText(await garmin.sleep.getDailySleep(date));
    },
  );

  server.registerTool(
    "garmin_hrv",
    {
      description: "Get Garmin HRV status for a YYYY-MM-DD date.",
      inputSchema: { date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/) },
    },
    async ({ date }) => {
      await ensureGarmin();
      return asText(await garmin.health.getHrvStatus(date));
    },
  );

  server.registerTool(
    "garmin_body_battery",
    {
      description: "Get Garmin Body Battery for a YYYY-MM-DD date.",
      inputSchema: { date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/) },
    },
    async ({ date }) => {
      await ensureGarmin();
      return asText(await garmin.health.getBodyBattery(date));
    },
  );

  server.registerTool(
    "garmin_heart_rate",
    {
      description: "Get Garmin heart-rate data for a YYYY-MM-DD date.",
      inputSchema: { date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/) },
    },
    async ({ date }) => {
      await ensureGarmin();
      return asText(await garmin.health.getHeartRate(date));
    },
  );

  server.registerTool(
    "garmin_training_snapshot",
    {
      description: "Get a compact daily training/recovery snapshot: sleep, HRV, Body Battery and heart rate.",
      inputSchema: { date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/) },
    },
    async ({ date }) => {
      await ensureGarmin();
      const [sleep, hrv, bodyBattery, heartRate] = await Promise.all([
        garmin.sleep.getDailySleep(date),
        garmin.health.getHrvStatus(date),
        garmin.health.getBodyBattery(date),
        garmin.health.getHeartRate(date),
      ]);
      return asText({ date, sleep, hrv, bodyBattery, heartRate });
    },
  );

  return server;
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));

app.get("/", (_req, res) => {
  res.json({ ok: true, service: "garmin-mcp", oauth: true, mcp: "/mcp" });
});
app.get("/health", (_req, res) => res.json({ ok: true, service: "garmin-mcp" }));

// ---- OAuth 2.0 / MCP authorization support ---------------------------------
// Personal-use authorization server for Gemini/other remote MCP clients.
// Secrets MUST be configured as Render environment variables, never committed.
const OAUTH_CLIENT_ID = process.env.OAUTH_CLIENT_ID;
const OAUTH_CLIENT_SECRET = process.env.OAUTH_CLIENT_SECRET;
const OAUTH_OWNER_PASSWORD = process.env.OAUTH_OWNER_PASSWORD;
const OAUTH_TOKEN_SECRET = process.env.OAUTH_TOKEN_SECRET;
const OAUTH_REDIRECT_URIS = (process.env.OAUTH_REDIRECT_URIS ?? "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean);

function baseUrl(req: Request): string {
  return (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
}

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function secureEqual(a: string, b: string): boolean {
  const aa = Buffer.from(a);
  const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}

type SignedPayload = Record<string, unknown> & { typ: string; exp: number };

function signPayload(payload: SignedPayload): string {
  if (!OAUTH_TOKEN_SECRET) throw new Error("OAUTH_TOKEN_SECRET is not configured");
  const body = b64url(JSON.stringify(payload));
  const sig = createHmac("sha256", OAUTH_TOKEN_SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function verifyPayload(token: string, expectedType: string): SignedPayload | null {
  if (!OAUTH_TOKEN_SECRET) return null;
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra) return null;
  const expected = createHmac("sha256", OAUTH_TOKEN_SECRET).update(body).digest("base64url");
  if (!secureEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as SignedPayload;
    if (payload.typ !== expectedType || typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function validRedirectUri(uri: string): boolean {
  if (!uri) return false;
  // Exact allow-list is strongly recommended. During initial setup, Gemini's
  // copied redirect URL must be added to OAUTH_REDIRECT_URIS on Render.
  return OAUTH_REDIRECT_URIS.includes(uri);
}

function clientCredentials(req: Request): { id?: string; secret?: string } {
  const auth = req.header("authorization");
  if (auth?.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
      const index = decoded.indexOf(":");
      if (index >= 0) {
        return {
          id: decodeURIComponent(decoded.slice(0, index)),
          secret: decodeURIComponent(decoded.slice(index + 1)),
        };
      }
    } catch {
      // fall through to body credentials
    }
  }
  return {
    id: typeof req.body?.client_id === "string" ? req.body.client_id : undefined,
    secret: typeof req.body?.client_secret === "string" ? req.body.client_secret : undefined,
  };
}

function validClient(id?: string, secret?: string): boolean {
  return Boolean(
    OAUTH_CLIENT_ID &&
      OAUTH_CLIENT_SECRET &&
      id &&
      secret &&
      secureEqual(id, OAUTH_CLIENT_ID) &&
      secureEqual(secret, OAUTH_CLIENT_SECRET),
  );
}

function oauthError(res: Response, status: number, error: string, description?: string) {
  return res.status(status).json({ error, ...(description ? { error_description: description } : {}) });
}

app.get("/.well-known/oauth-protected-resource", (req, res) => {
  const base = baseUrl(req);
  res.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ["garmin.read", "offline_access"],
    bearer_methods_supported: ["header"],
  });
});

// Some clients derive resource metadata from the MCP path.
app.get("/.well-known/oauth-protected-resource/mcp", (req, res) => {
  const base = baseUrl(req);
  res.json({
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ["garmin.read", "offline_access"],
    bearer_methods_supported: ["header"],
  });
});

app.get("/.well-known/oauth-authorization-server", (req, res) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    scopes_supported: ["garmin.read", "offline_access"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
  });
});

app.get("/oauth/authorize", (req, res) => {
  const responseType = String(req.query.response_type ?? "");
  const clientId = String(req.query.client_id ?? "");
  const redirectUri = String(req.query.redirect_uri ?? "");
  const state = String(req.query.state ?? "");
  const scope = String(req.query.scope ?? "garmin.read");
  const codeChallenge = String(req.query.code_challenge ?? "");
  const codeChallengeMethod = String(req.query.code_challenge_method ?? "");

  if (responseType !== "code") return oauthError(res, 400, "unsupported_response_type");
  if (!OAUTH_CLIENT_ID || !secureEqual(clientId, OAUTH_CLIENT_ID)) return oauthError(res, 400, "unauthorized_client");
  if (!validRedirectUri(redirectUri)) {
    return oauthError(
      res,
      400,
      "invalid_request",
      "redirect_uri is not allow-listed. Copy Gemini's redirect URL and add it to OAUTH_REDIRECT_URIS on Render.",
    );
  }
  if (codeChallenge && codeChallengeMethod !== "S256") {
    return oauthError(res, 400, "invalid_request", "Only PKCE S256 is supported");
  }

  const params = new URLSearchParams({
    response_type: responseType,
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    scope,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
  });

  res.type("html").send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Garmin MCP</title></head>
<body style="font-family:system-ui;max-width:520px;margin:64px auto;padding:0 20px">
<h2>Authorize Garmin MCP</h2>
<p>This grants the connected AI read-only access to the Garmin tools on this server.</p>
<form method="post" action="/oauth/authorize?${params.toString()}">
<label>Owner password<br><input name="owner_password" type="password" required autocomplete="current-password" style="width:100%;padding:10px;margin:8px 0 16px"></label>
<button type="submit" style="padding:10px 18px">Authorize</button>
</form></body></html>`);
});

app.post("/oauth/authorize", (req, res) => {
  const clientId = String(req.query.client_id ?? "");
  const redirectUri = String(req.query.redirect_uri ?? "");
  const state = String(req.query.state ?? "");
  const scope = String(req.query.scope ?? "garmin.read");
  const codeChallenge = String(req.query.code_challenge ?? "");
  const ownerPassword = String(req.body?.owner_password ?? "");

  if (!OAUTH_CLIENT_ID || !secureEqual(clientId, OAUTH_CLIENT_ID)) return oauthError(res, 400, "unauthorized_client");
  if (!validRedirectUri(redirectUri)) return oauthError(res, 400, "invalid_request", "Invalid redirect_uri");
  if (!OAUTH_OWNER_PASSWORD || !secureEqual(ownerPassword, OAUTH_OWNER_PASSWORD)) {
    return res.status(403).type("html").send("<h3>Authorization denied</h3><p>Incorrect owner password.</p>");
  }

  const now = Math.floor(Date.now() / 1000);
  const code = signPayload({
    typ: "authorization_code",
    exp: now + 300,
    client_id: clientId,
    redirect_uri: redirectUri,
    scope,
    code_challenge: codeChallenge || undefined,
    nonce: randomUUID(),
  });
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  if (state) target.searchParams.set("state", state);
  res.redirect(302, target.toString());
});

app.post("/oauth/token", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Pragma", "no-cache");

  const { id, secret } = clientCredentials(req);
  if (!validClient(id, secret)) return oauthError(res, 401, "invalid_client");

  const grantType = String(req.body?.grant_type ?? "");
  const now = Math.floor(Date.now() / 1000);

  if (grantType === "authorization_code") {
    const code = String(req.body?.code ?? "");
    const redirectUri = String(req.body?.redirect_uri ?? "");
    const codeVerifier = String(req.body?.code_verifier ?? "");
    const payload = verifyPayload(code, "authorization_code");
    if (!payload) return oauthError(res, 400, "invalid_grant");
    if (payload.client_id !== id || payload.redirect_uri !== redirectUri || !validRedirectUri(redirectUri)) {
      return oauthError(res, 400, "invalid_grant");
    }
    if (typeof payload.code_challenge === "string" && payload.code_challenge) {
      if (!codeVerifier) return oauthError(res, 400, "invalid_grant", "Missing code_verifier");
      const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
      if (!secureEqual(challenge, payload.code_challenge)) return oauthError(res, 400, "invalid_grant", "PKCE verification failed");
    }

    const scope = typeof payload.scope === "string" ? payload.scope : "garmin.read";
    const accessToken = signPayload({ typ: "access_token", exp: now + 3600, client_id: id!, scope });
    const refreshToken = signPayload({ typ: "refresh_token", exp: now + 30 * 24 * 3600, client_id: id!, scope });
    return res.json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: refreshToken,
      scope,
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = String(req.body?.refresh_token ?? "");
    const payload = verifyPayload(refreshToken, "refresh_token");
    if (!payload || payload.client_id !== id) return oauthError(res, 400, "invalid_grant");
    const scope = typeof payload.scope === "string" ? payload.scope : "garmin.read";
    const accessToken = signPayload({ typ: "access_token", exp: now + 3600, client_id: id!, scope });
    return res.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600, scope });
  }

  return oauthError(res, 400, "unsupported_grant_type");
});

function authorized(req: Request): boolean {
  const auth = req.header("authorization");
  const xKey = req.header("x-api-key");
  if (MCP_API_KEY && (auth === `Bearer ${MCP_API_KEY}` || xKey === MCP_API_KEY)) return true;
  if (!auth?.startsWith("Bearer ")) return false;
  return verifyPayload(auth.slice(7), "access_token") !== null;
}

function rejectUnauthorized(req: Request, res: Response) {
  const metadata = `${baseUrl(req)}/.well-known/oauth-protected-resource`;
  res.set("WWW-Authenticate", `Bearer resource_metadata="${metadata}", scope="garmin.read"`);
  res.status(401).json({ error: "Unauthorized" });
}

const transports: Record<string, StreamableHTTPServerTransport> = {};
app.all("/mcp", async (req: Request, res: Response) => {
  if (!authorized(req)) {
    rejectUnauthorized(req, res);
    return;
  }

  try {
    const sessionId = req.header("mcp-session-id");
    let transport: StreamableHTTPServerTransport;

    if (sessionId && transports[sessionId]) {
      transport = transports[sessionId];
    } else if (req.method === "POST" && isInitializeRequest(req.body)) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports[id] = transport;
        },
      });
      transport.onclose = () => {
        const id = transport.sessionId;
        if (id) delete transports[id];
      };
      const server = makeServer();
      await server.connect(transport);
    } else {
      res.status(400).json({ error: "Missing or invalid MCP session" });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    if (!res.headersSent) res.status(500).json({ error: "MCP server error" });
  }
});

app.listen(PORT, HOST, () => {
  console.log(`garmin-mcp listening on http://${HOST}:${PORT}`);
});
