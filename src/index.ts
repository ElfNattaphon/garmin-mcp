import express, { type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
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

  const activities = await garmin.activities.list({
    limit,
    start,
  });

  if (!type) {
    return asText(activities);
  }

  const searchType = type.toLowerCase();

  const filtered = activities.filter((activity: any) => {
    const activityType =
      activity?.activityType?.typeKey ??
      activity?.activityType?.typeId ??
      activity?.activityType ??
      "";

    return String(activityType).toLowerCase().includes(searchType);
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
app.use(express.json({ limit: "2mb" }));

app.get("/health", (_req, res) => res.json({ ok: true, service: "garmin-mcp" }));

function authorized(req: Request): boolean {
  if (!MCP_API_KEY) return false;
  const auth = req.header("authorization");
  const xKey = req.header("x-api-key");
  return auth === `Bearer ${MCP_API_KEY}` || xKey === MCP_API_KEY;
}

const transports: Record<string, StreamableHTTPServerTransport> = {};

app.all("/mcp", async (req: Request, res: Response) => {
  if (!authorized(req)) {
    res.status(401).json({ error: "Unauthorized" });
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
        onsessioninitialized: (id) => { transports[id] = transport; },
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
