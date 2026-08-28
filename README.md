# Garmin MCP (Render-ready)

Remote MCP server for reading your own Garmin Connect data.

> Important: `garmin-connect-sdk` uses unofficial/private Garmin Connect endpoints. Garmin can change or block them. This project is intended for personal use.

## Tools

- `garmin_profile`
- `garmin_recent_activities`
- `garmin_activity`
- `garmin_sleep`
- `garmin_hrv`
- `garmin_body_battery`
- `garmin_heart_rate`
- `garmin_training_snapshot`

Activity metric summaries redact location by default.

## 1. Local setup

Requires Node.js 24+.

```bash
cp .env.example .env
npm install
npm run dev
```

Set these environment variables before running:

- `GARMIN_EMAIL`
- `GARMIN_PASSWORD`
- `MCP_API_KEY`
- optional `GARMIN_MFA_CODE`

Health check: `http://localhost:10000/health`
MCP endpoint: `http://localhost:10000/mcp`

Send either:

```http
Authorization: Bearer YOUR_MCP_API_KEY
```

or:

```http
X-API-Key: YOUR_MCP_API_KEY
```

## 2. Deploy to Render Free

1. Put this project in a GitHub repository.
2. In Render choose **New > Blueprint** and select the repository. `render.yaml` creates the service.
3. Set secret environment variables `GARMIN_EMAIL` and `GARMIN_PASSWORD` in Render. `MCP_API_KEY` is generated automatically by the blueprint; copy its value for your MCP client.
4. Deploy.
5. Test `https://YOUR-SERVICE.onrender.com/health`.
6. Your MCP URL is `https://YOUR-SERVICE.onrender.com/mcp`.

Render Free web services can spin down after idle time, so the first request after inactivity can be slow.

## Authentication / MFA note

The Garmin SDK first tries stored OAuth/session tokens and then falls back to password login. Render's Free filesystem is ephemeral, so token files can disappear on restart/spin-down. That means the service may need to log in to Garmin again. Accounts that frequently require interactive MFA/bot challenges are therefore better served by a local MCP server or a host with persistent secret/token storage.

Do not commit `.env`, tokens, Garmin credentials, or your MCP API key.

## MCP client configuration

For any MCP client that supports remote Streamable HTTP, use:

- URL: `https://YOUR-SERVICE.onrender.com/mcp`
- Header: `Authorization: Bearer YOUR_MCP_API_KEY`

Exact UI/config syntax depends on the MCP client.

## Security

This project is read-only against Garmin. It does not expose workout/weight/calendar mutation tools. Keep the MCP endpoint protected because Garmin data can contain sensitive health and activity information.


## Gemini OAuth setup

This build exposes OAuth 2.0 discovery and Authorization Code endpoints for MCP clients that require OAuth.

Render environment variables required for Gemini:

- `PUBLIC_BASE_URL=https://garmin-mcp-j32c.onrender.com`
- `OAUTH_CLIENT_ID` - choose a client ID, e.g. `garmin-gemini`
- `OAUTH_CLIENT_SECRET` - long random secret
- `OAUTH_OWNER_PASSWORD` - password you type on this server's authorization page
- `OAUTH_TOKEN_SECRET` - another long random secret used to sign tokens
- `OAUTH_REDIRECT_URIS` - exact redirect URL copied from Gemini (comma-separated if more than one)

In Gemini enter the MCP URL `https://garmin-mcp-j32c.onrender.com/mcp`, then use the same `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET`. Gemini should discover `/oauth/authorize` and `/oauth/token` via the standard well-known metadata endpoints.
