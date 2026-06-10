# Installation

This guide takes you from `git clone` to a streaming chat in your browser. Total
time on a fresh machine: ~15 minutes.

> **Audience.** Developers running the app locally on Windows or macOS / Linux
> for development. Production deployment is out of scope here — see
> [ARCHITECTURE.md §10](ARCHITECTURE.md#10-operational-concerns).

## 1. Prerequisites

| Tool | Version | Notes |
|---|---|---|
| **Python** | 3.11+ | 3.12 also tested |
| **uv** | latest | [Install guide](https://docs.astral.sh/uv/getting-started/installation/) — replaces `pip` + `venv` |
| **Node.js** | 20 LTS+ | |
| **pnpm** | 9+ | `npm i -g pnpm` |
| **Docker Desktop** | latest | Used for Qdrant + Postgres |
| **Git** | 2.40+ | |
| **GitHub PAT** | `models:read` scope | [Create here](https://github.com/settings/personal-access-tokens) |

Optional (only needed for the desktop drive demos on Windows):

- A web app URL you can reach (set in `clients.toml`)
- A WinForms desktop client install (`DesktopClient.exe`)
- An admin Studio install

## 2. Clone the repo

```powershell
git clone https://github.com/shibam-max/regeression-agent-app.git
cd regeression-agent-app
```

## 3. Configure environment

```powershell
Copy-Item .env.example .env
```

Open `.env` and set, at minimum:

```bash
# Required for the LLM to do anything
GITHUB_TOKEN=ghp_your_real_token

# Optional — only needed for `run <KEY>` Jira drive mode
ATLASSIAN_EMAIL=you@example.com
ATLASSIAN_API_TOKEN=ATATT_your_token  # https://id.atlassian.com/manage-profile/security/api-tokens

# Optional — only if you want auto-login into the web app under test
APP_WEB_USER=
APP_WEB_PASS=
```

The full env reference (all knobs, defaults, what each one controls) is at the
top of [.env.example](.env.example).

## 4. Start infrastructure

```powershell
docker compose up -d
```

This starts:

- **Qdrant** at <http://localhost:6333> (vector store + dashboard)
- **Postgres 16** at `localhost:5433` (LangGraph checkpointer, used Phase 2+)

Verify Qdrant is up:

```powershell
curl http://localhost:6333/healthz
# {"status":"ok"}
```

## 5. Backend (FastAPI + LangGraph)

```powershell
cd backend
uv sync
```

`uv sync` reads [pyproject.toml](backend/pyproject.toml) and provisions a
`.venv/` with every dep pinned via `uv.lock`. The first run downloads
sentence-transformers + Playwright + LangChain — give it ~2 minutes.

### 5a. Install Playwright browsers (one time)

```powershell
uv run playwright install chromium
# Or, if you prefer a system-installed Chrome / Edge channel:
uv run playwright install msedge
```

> The Web executor uses Chromium by default; switch with `clients.toml`'s
> `web.browser` field (`chromium` | `chrome` | `msedge` | `firefox`).

### 5b. Run the backend

```powershell
uv run uvicorn app.main:app --reload --port 8000
```

You should see:

```
INFO:     Uvicorn running on http://0.0.0.0:8000 (Press CTRL+C to quit)
INFO:     Application startup complete.
```

Smoke-test:

- <http://localhost:8000/health> → `{"status": "ok"}`
- <http://localhost:8000/docs> → OpenAPI UI

## 6. Frontend (Next.js 15)

In a **new terminal**:

```powershell
cd frontend
pnpm install
pnpm dev
```

Open <http://localhost:3000>. The header should show **connected** (green chip).
Type "hello" — you'll see a streamed RAG-grounded reply. The corpus starts empty,
so the first reply will say "I don't have that in the indexed corpus" — which is
correct behaviour. Move on to step 7 to populate it.

## 7. Optional — populate the RAG corpus

The repo ships with a small seed corpus under `data/seed-corpus/`. Ingest it:

```powershell
cd backend
uv run python -m app.rag.ingest_cli local --path ../data/seed-corpus
```

Add Confluence (set `CONFLUENCE_*` env vars first):

```powershell
uv run python -m app.rag.ingest_cli confluence --space DEMO --space DOCS
```

Add an MRG export folder (Markdown / HTML files):

```powershell
uv run python -m app.rag.ingest_cli mrg --path C:\path\to\mrg-export
```

After any ingest run, re-ask the chat — sources will appear as numbered chips
under the answer.

## 8. Optional — Jira drive mode

To use `run DEMO-101` style commands you need a one-time interactive Atlassian
login so the scraper has cookies:

```powershell
cd backend
uv run python -m app.tools.scraper_cli login
```

A browser window opens; log in to Jira normally. Cookies are saved to
`data/storage_state.json` and reused on every subsequent scrape.

Test the scraper without launching a real client:

```powershell
uv run python -m app.tools.scraper_cli scrape-test DEMO-42
# writes data/xray-cache/test-DEMO-42.json
```

Then back in the browser chat, type:

```
run DEMO-42
```

You should see status frames flow through:

```
· fetching DEMO-42 from Jira…
📋 DEMO-42 [Xray Test] — <summary>  (Open)
✓ 12 step(s) scraped for DEMO-42
→ routed to web (conf 0.95, 2 keyword hit(s))
```

…followed by step 1 in the right pane and a live JPEG of the Web Client.

## 9. Common issues

### `NotImplementedError` from Playwright on Windows

You're on async Playwright. The repo already uses **sync Playwright in a worker
thread** to dodge this — make sure you ran `uv sync` against the current
`pyproject.toml` and that you imported from `app.executors.web`.

### `401 Unauthorized` from `models.github.ai`

Your PAT is missing the `models:read` scope, or it's a **fine-grained** PAT
hitting the deprecated `models.inference.ai.azure.com` endpoint. Use the new
endpoint (already the default in `.env.example`):

```bash
GITHUB_MODELS_ENDPOINT=https://models.github.ai/inference
```

### Qdrant `connection refused`

Docker isn't running, or the port is already taken. Check:

```powershell
docker ps --filter name=regression-qdrant
# Free the port if needed
$env:QDRANT_HTTP_PORT="6335"
docker compose up -d
```

…then update `QDRANT_URL` in `.env` to match.

### Frontend says **offline**

Backend isn't reachable. Confirm:

- Backend is on port 8000 (`uvicorn ... --port 8000`)
- `NEXT_PUBLIC_BACKEND_WS=ws://localhost:8000` in `.env`
- Browser console shows the WebSocket request — if it 404s, the backend isn't
  the one running on 8000.

### Vision action loop is slow / expensive

Drop the model:

```bash
ACTION_LOOP_MODEL=openai/gpt-4o-mini   # ~10× cheaper, slightly weaker vision
ACTION_LOOP_MAX_STEPS=4                # tighter budget per step
```

### Login dialog keeps appearing

The web-client auto-login dumped a debug bundle. Inspect:

```
data/web-debug/login-noauth.html        ← page when creds were missing
data/web-debug/login-rejected.html      ← creds were wrong
data/web-debug/login-no-fields.html     ← page didn't match the locator ladder
```

Fix `APP_WEB_USER` / `APP_WEB_PASS`, or add a new selector pattern at the
top of `_maybe_auto_login_sync` in [backend/app/executors/web.py](backend/app/executors/web.py).

## 10. Running the test suite

```powershell
cd backend
uv run pytest -q
```

Tests are async by default (`asyncio_mode = "auto"` in `pyproject.toml`). The
compliance gate suite runs purely in-memory and is the canary you want green
before any bug-drafter PR.

## 11. Next steps

- Read [ARCHITECTURE.md](ARCHITECTURE.md) to understand the FSM, action loop,
  and WebSocket protocol.
- Read [docs/BUILD-PLAN.md](docs/BUILD-PLAN.md) to see what's coming in Phases
  2 → 6.
- Browse [backend/app/graph/action_loop.py](backend/app/graph/action_loop.py)
  to see the system prompt and JSON contract that drive every UI action.
