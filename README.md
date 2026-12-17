<h1 align="center">
  <sup>gemini-gateway</sup>
  <br>
  <a href="https://github.com/shahradelahi/Gemini-Gateway/actions/workflows/ci.yml"><img src="https://github.com/shahradelahi/Gemini-Gateway/actions/workflows/ci.yml/badge.svg?branch=main&event=push" alt="CI"></a>
  <a href="https://www.npmjs.com/package/gemini-gateway"><img src="https://img.shields.io/npm/v/gemini-gateway.svg" alt="NPM Version"></a>
  <a href="/LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg?style=flat" alt="Apache-2.0 License"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/node/v/gemini-gateway.svg" alt="Node Version"></a>
</h1>

_gemini-gateway_ is a self-hosted, Gemini-API-compatible HTTP proxy and CLI for running **Gemini CLI** and other Gemini API clients across a managed pool of Google AI Studio API keys.

---

- [Features](#-features)
- [Installation](#-installation)
- [Quickstart](#-quickstart)
- [Usage Examples](#-usage-examples)
  - [With Gemini CLI](#with-gemini-cli)
  - [With Official SDKs (Node.js & Python)](#with-official-sdks-nodejs--python)
  - [With cURL & REST Clients](#with-curl--rest-clients)
  - [Multi-Tier & Multi-Project Pooling](#multi-tier--multi-project-pooling)
  - [High-Demand Thinking Optimization](#high-demand-thinking-optimization)
- [Docker & TLS Deployment](#-docker--tls-deployment)
- [CLI Reference](#-cli-reference)
- [Admin HTTP Endpoints](#-admin-http-endpoints)
- [Environment Variables](#-environment-variables)
- [Troubleshooting](#-troubleshooting)
- [License](#-license)

---

## ✨ Features

- **Drop-In Proxy:** Forwards `/v1/*`, `/v1beta/*`, and `/upload/*`, including zero-buffer SSE (`?alt=sse`) streaming.
- **Tier & Project Routing:** Prioritizes lower `--tier` keys first, balances round-robin across `--project` groups, and pins `files/*`, `cachedContents/*`, and `interactions/*` back to their creating key.
- **Automatic Failover:** Parses `RetryInfo` and `QuotaFailure` on `429`, quarantines invalid keys (`400 API_KEY_INVALID`, `401`, `403`), and retries `503` spikes with jittered exponential backoff.
- **Encrypted Key Vault & Telemetry:** Stores upstream keys with AES-256-GCM, hashes virtual `gw_...` client tokens, redacts secrets from logs, and records token usage (`prompt`, `candidates`, `thoughts`, `cached`) in SQLite WAL.
- **Deployment Flexibility:** Works as an ephemeral `exec` wrapper, background daemon, or Docker container with optional Caddy HTTPS and `HTTP_PROXY` / `HTTPS_PROXY` support.

## 📦 Installation

```bash
npm install -g gemini-gateway
```

<details>
<summary>Other ways to run or install</summary>

**Run without global install**

```bash
npx gemini-gateway --help
```

**pnpm**

```bash
pnpm add -g gemini-gateway
```

</details>

## 🚀 Quickstart

### 1. Add your Gemini API keys

Run the interactive setup wizard:

```bash
gemini-gateway init
```

Or add keys non-interactively via `--stdin` (never pass raw keys as positional arguments, since they leak into shell history):

```bash
printf '%s' 'AIzaSy...' | gemini-gateway keys add --stdin --label free-a --project proj-a --tier 1
printf '%s' 'AIzaSy...' | gemini-gateway keys add --stdin --label paid-b --project proj-b --tier 2
```

Verify key connectivity and Gemini CLI auth configuration:

```bash
gemini-gateway doctor
```

### 2. Start using the gateway

**Option A: Single-command wrapper (easiest)**

```bash
gemini-gateway exec -- gemini
```

**Option B: Persistent background daemon**

```bash
gemini-gateway start
eval "$(gemini-gateway env)"
gemini
```

## 📖 Usage Examples

### With Gemini CLI

Gemini CLI respects `GOOGLE_GEMINI_BASE_URL` and `GEMINI_API_KEY` when configured for API-key authentication. If you previously signed into Gemini CLI with OAuth, run `/auth` inside Gemini CLI and choose **Use Gemini API Key** (or run `gemini-gateway doctor` to verify `~/.gemini/settings.json`).

```bash
# Run Gemini CLI interactively through an isolated ephemeral gateway
gemini-gateway exec -- gemini

# Run a single prompt and print session token usage on exit
gemini-gateway exec -- gemini -p "Summarize src/app.ts"

# Or point your shell at a running daemon (Fish shell)
gemini-gateway start
gemini-gateway env --fish | source
gemini
```

PowerShell:

```powershell
gemini-gateway start
gemini-gateway env --powershell | Invoke-Expression
gemini
```

### With Official SDKs (Node.js & Python)

Mint a virtual client token (`gw_...`) for your application and point the SDK base URL at the gateway:

```bash
gemini-gateway keys client add --label my-backend
```

**Node.js (`@google/genai`):**

```ts
import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY, // gw_... token from gemini-gateway
  httpOptions: {
    baseUrl: 'http://127.0.0.1:8317',
  },
});

const res = await ai.models.generateContent({
  model: 'gemini-2.5-flash',
  contents: 'Explain event loops in 3 bullet points.',
});
console.log(res.text);
```

**Python (`google-genai`):**

```python
import os
from google import genai
from google.genai import types

client = genai.Client(
    api_key=os.environ["GEMINI_API_KEY"],  # gw_... token
    http_options=types.HttpOptions(base_url="http://127.0.0.1:8317"),
)

response = client.models.generate_content(
    model="gemini-2.5-flash",
    contents="Reply with OK",
)
print(response.text)
```

### With cURL & REST Clients

Clients can authenticate with either `x-goog-api-key` or `?key=`. The gateway verifies the client token, strips it, and injects a healthy upstream key before forwarding.

```bash
# Unary generation
curl -sS -X POST \
  -H "Content-Type: application/json" \
  -H "x-goog-api-key: $GEMINI_API_KEY" \
  -d '{"contents":[{"parts":[{"text":"Reply with OK"}]}]}' \
  "http://127.0.0.1:8317/v1beta/models/gemini-2.5-flash:generateContent"

# Streaming SSE generation
curl -N -sS -X POST \
  -H "Content-Type: application/json" \
  -H "x-goog-api-key: $GEMINI_API_KEY" \
  -d '{"contents":[{"parts":[{"text":"Count 1 to 5"}]}]}' \
  "http://127.0.0.1:8317/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
```

### Multi-Tier & Multi-Project Pooling

Google enforces quotas per **Google Cloud project**, not per API key. Group keys by `--project` so traffic balances across separate projects, and use `--tier` to fall back to billing-enabled keys only after free-tier keys hit `429`:

```bash
# Import keys from an existing .env file
gemini-gateway keys import --env-file .env --project proj-free --tier 1

# Add a tier-2 fallback key
printf '%s' 'AIzaSyPaidKey...' | gemini-gateway keys add \
  --stdin --label billing-fallback --project proj-paid --tier 2

# Check key status and active per-model cooldowns
gemini-gateway keys ls
```

### High-Demand Thinking Optimization

When Google returns `503 UNAVAILABLE` under peak load, the gateway retries with jittered backoff without putting your keys into quota cooldown. In `--high-demand-thinking auto` mode (default), it marks that model high-demand for 2 minutes and injects the lowest valid thinking effort when unset:

- `gemini-2.5-pro*` → `thinkingBudget: 128`
- `gemini-2.5-flash*` → `thinkingBudget: 0`
- `gemini-3-flash*` / `gemini-3.1-flash-lite*` / `gemini-3.5-flash*` → `thinkingLevel: "MINIMAL"`
- `gemini-3-pro*` / `gemini-3.8-flash*` / `gemini-4-*` → `thinkingLevel: "LOW"`

Explicit client `thinkingLevel` / `thinkingBudget` settings are always preserved, and if Google rejects an injected override with `400`, the gateway self-heals by retrying the original payload.

```bash
gemini-gateway serve --high-demand-thinking off
gemini-gateway serve --high-demand-thinking always
```

## 🐳 Docker & TLS Deployment

### Local / Server Setup

Create a `.env` file with three separate random secrets:

```env
GEMINI_GATEWAY_PORT=8317

# Encrypts upstream keys in SQLite (keep outside /data volume)
GEMINI_GATEWAY_MASTER_KEY=replace-with-64-hex-chars

# Static virtual client token (gw_...) and admin bearer token
GEMINI_GATEWAY_CLIENT_TOKEN=gw_replace_with_random_token
GEMINI_GATEWAY_ADMIN_TOKEN=replace-with-admin-token

# Comma-separated upstream keys (optional label=AIza... syntax)
GEMINI_API_KEYS=free-a=AIzaSy...,free-b=AIzaSy...
```

Start the gateway:

```bash
docker compose up -d
docker compose logs -f gateway
```

### Remote Access with HTTPS (Caddy)

Gemini CLI requires `https://` for any non-localhost `GOOGLE_GEMINI_BASE_URL`. Enable the bundled Caddy reverse proxy (configured with `flush_interval -1` for SSE streaming):

```env
GEMINI_GATEWAY_DOMAIN=gateway.example.com
```

```bash
docker compose --profile tls up -d
```

Connect remotely:

```bash
export GOOGLE_GEMINI_BASE_URL="https://gateway.example.com"
export GEMINI_API_KEY="gw_replace_with_random_token"
gemini
```

### Using an Outbound Proxy

If Google Front End blocks your server IP (`403 Forbidden` HTML), route outbound upstream requests through an HTTP/HTTPS proxy:

```env
HTTPS_PROXY=http://proxy-host:8080
NO_PROXY=localhost,127.0.0.1,::1
```

_(For SOCKS5/Xray/Sing-box tunnels, expose an HTTP proxy inbound on the tunnel container and point `HTTPS_PROXY` at it.)_

### Managing Keys Inside a Running Container

```bash
docker compose exec gateway gemini-gateway keys ls
docker compose exec gateway gemini-gateway usage
```

## 🛠 CLI Reference

Global option (works before or after any subcommand): `--data-dir <path>`

| Command                                                                      | Description                                                         |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `gemini-gateway init [-y]`                                                   | Initialize home dir, local `gw_` token, and first upstream key      |
| `gemini-gateway exec -- <cmd...>`                                            | Run a child command with gateway env vars configured                |
| `gemini-gateway serve [options]`                                             | Run the HTTP server in the foreground                               |
| `gemini-gateway start \| stop \| restart`                                    | Manage the background daemon                                        |
| `gemini-gateway status [--json]`                                             | Show daemon PID, active keys, cooldowns, and high-demand models     |
| `gemini-gateway logs [-n <lines>]`                                           | Print recent daemon log lines                                       |
| `gemini-gateway env [--fish \| --powershell]`                                | Print shell exports for `GOOGLE_GEMINI_BASE_URL` & `GEMINI_API_KEY` |
| `gemini-gateway keys add \| import \| ls \| rm \| enable \| disable \| test` | Manage and probe upstream Google API keys                           |
| `gemini-gateway keys client add \| ls \| rm`                                 | Manage virtual `gw_...` client keys                                 |
| `gemini-gateway doctor [--no-probe] [--json]`                                | Check Node version, Gemini CLI `/auth` state, and key health        |
| `gemini-gateway usage [--hours <n>] [--json]`                                | Summarize requests, errors, `429`s, and token counts                |

## 🔌 Admin HTTP Endpoints

Protected by `Authorization: Bearer <GEMINI_GATEWAY_ADMIN_TOKEN>` (set `GEMINI_GATEWAY_ADMIN_TOKEN` when running `serve` for a static token):

| Method & Path                         | Description                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| `GET /healthz`                        | Liveness probe (`200 OK`), no auth required                                    |
| `GET /readyz`                         | Readiness probe (`200` if >=1 valid enabled key, else `503`), no auth required |
| `GET /_admin/v1/status`               | Uptime, in-flight count, key counts, cooldowns, high-demand models             |
| `GET /_admin/v1/usage?since=<ms>`     | Aggregated token and request breakdown                                         |
| `GET /_admin/v1/keys`                 | List upstream keys (masked), client keys, and active cooldowns                 |
| `POST /_admin/v1/keys/upstream`       | Add upstream key (`{ apiKey, label?, project?, tier? }`)                       |
| `DELETE /_admin/v1/keys/upstream/:id` | Remove upstream key                                                            |
| `POST /_admin/v1/keys/client`         | Mint new virtual client token (`{ label? }`)                                   |
| `DELETE /_admin/v1/keys/client/:id`   | Revoke virtual client token                                                    |

## ⚙ Environment Variables

| Variable                              | Default                                     | Description                                                          |
| ------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------- |
| `GEMINI_GATEWAY_HOME`                 | `~/.gemini-gateway`                         | Data directory for SQLite DB, master key, PID, and logs              |
| `GEMINI_GATEWAY_HOST`                 | `127.0.0.1`                                 | Bind host for `serve` / `start` / `restart`                          |
| `GEMINI_GATEWAY_PORT` / `PORT`        | `8317`                                      | Listen port                                                          |
| `GEMINI_GATEWAY_UPSTREAM_URL`         | `https://generativelanguage.googleapis.com` | Upstream Gemini base URL                                             |
| `GEMINI_GATEWAY_MASTER_KEY`           | Auto-generated file                         | 32-byte hex/base64 key or passphrase for AES-256-GCM encryption      |
| `GEMINI_GATEWAY_CLIENT_TOKEN`         | Auto-generated `gw_...`                     | Deterministic client token seeded on startup                         |
| `GEMINI_GATEWAY_ADMIN_TOKEN`          | Ephemeral per run                           | Bearer token protecting `/_admin/v1/*`                               |
| `GEMINI_API_KEYS`                     | —                                           | Comma/newline-separated upstream keys (`AIza...` or `label=AIza...`) |
| `GEMINI_API_KEYS_FILE`                | —                                           | File path (e.g. Docker Secret) containing upstream keys              |
| `GEMINI_GATEWAY_HIGH_DEMAND_THINKING` | `auto`                                      | `503` thinking effort policy (`auto` \| `always` \| `off`)           |
| `NODE_USE_ENV_PROXY`                  | — (`1` in Docker)                           | Set to `1` to enable `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`       |

## 🩺 Troubleshooting

- **Gemini CLI ignores `GOOGLE_GEMINI_BASE_URL`:** Run `gemini-gateway doctor`. If `~/.gemini/settings.json` has OAuth selected (`oauth-personal`), run `/auth` inside Gemini CLI and switch to API-key auth.
- **403 HTML page from Google:** Google Front End is blocking your server's IP/region before reaching Gemini. Configure an outbound proxy (`NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`).
- **404 on `curl -I /_admin/v1/*`:** Admin endpoints handle `GET`/`POST`/`DELETE`, not `HEAD`. Use `curl --compressed -H "Authorization: Bearer ..." https://.../status`.
- **Quota exhausted despite multiple keys:** Keys in the same Google Cloud project share one quota. Spread keys across separate projects (`--project`) or add billing-enabled keys in `--tier 2`.

## 📄 License

[Apache-2.0](/LICENSE) © [Shahrad Elahi](https://github.com/shahradelahi)
