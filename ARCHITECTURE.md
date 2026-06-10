# Architecture

This document describes the runtime shape of the Regression Agent App — the modules,
the control flow, the prompt contracts, and the wire format. If you want a beginner's
overview, start with the [README](README.md). If you want the phase plan, see
[docs/BUILD-PLAN.md](docs/BUILD-PLAN.md).

## 1. Top-level system view

```mermaid
flowchart TB
    subgraph Client["Browser — Next.js 15"]
        UI["Chat transcript<br/>(left pane)"]
        FRAME["Live frame view<br/>(right pane, &lt;img&gt; from JPEG b64)"]
    end

    subgraph Server["FastAPI backend (Python 3.11)"]
        WS["/api/chat<br/>WebSocket handler"]
        SESS["DriveSession<br/>(per-WS state)"]
        DRIVE["Drive FSM<br/>(LangGraph)"]
        LOOP["Vision action loop<br/>(LangChain ChatOpenAI)"]
        ROUTE["Router<br/>(keyword + LLM)"]
        EXEC{Executor<br/>dispatch}
        WEB["WebExecutor<br/>(Playwright sync<br/>in worker thread)"]
        UNI["UnityExecutor<br/>(pywinauto + mss)"]
        STU["StudioExecutor<br/>(pywinauto + mss)"]
        SCRAPE["XrayScraper<br/>(Playwright iframe walker)"]
        JIRA["JiraClient<br/>(REST)"]
        RAG["RAG retriever<br/>(Qdrant + LangChain)"]
    end

    subgraph Stores["Local stores"]
        QDB[("Qdrant<br/>:6333")]
        PG[("Postgres<br/>:5433<br/>checkpointer")]
        DATA[("./data<br/>storage_state.json<br/>web-debug, xray-cache")]
    end

    subgraph Cloud["External"]
        GH["GitHub Models<br/>(chat + vision + embed)"]
        JIRA_C["Atlassian Cloud<br/>(Jira REST + Xray UI)"]
    end

    UI <--> WS
    FRAME <--> WS
    WS --> SESS
    SESS --> DRIVE
    SESS --> RAG
    DRIVE --> ROUTE
    DRIVE --> LOOP
    DRIVE --> SCRAPE
    DRIVE --> JIRA
    LOOP --> EXEC
    EXEC --> WEB
    EXEC --> UNI
    EXEC --> STU
    LOOP --> GH
    DRIVE --> GH
    RAG --> QDB
    RAG --> GH
    SCRAPE --> JIRA_C
    SCRAPE --> DATA
    JIRA --> JIRA_C
    DRIVE --> PG
```

## 2. Module map

```
backend/app/
├─ main.py                 FastAPI app + CORS + router include
├─ config.py               pydantic-settings (env-driven)
├─ llm.py                  get_chat_model() → OpenAI-compatible client
│
├─ routes/
│  ├─ health.py            /health (liveness)
│  └─ chat.py              /api/chat WebSocket; routes user msgs to drive or RAG
│
├─ graph/
│  ├─ drive.py             RAG-grounded chat graph (LangGraph) + stream_reply()
│  ├─ drive_runner.py      DriveSession FSM: fetch → route → execute steps
│  ├─ action_loop.py       Vision LLM ↔ executor loop for one Xray step
│  └─ router.py            Heuristic + LLM client picker (web|unity|studio)
│
├─ executors/
│  ├─ base.py              Executor protocol + ActionResult
│  ├─ web.py               Playwright (sync API in dedicated worker thread)
│  └─ desktop.py           pywinauto wrappers for Unity / Studio
│
├─ rag/
│  ├─ chunker.py           Token-aware Markdown/HTML splitter
│  ├─ embeddings.py        OpenAI / HF fallback
│  ├─ vectorstore.py       Qdrant client + collection bootstrap
│  ├─ retriever.py         similarity_search_with_score → RetrievedChunk
│  └─ ingest/              Confluence, MRG, local docs ingest jobs
│
└─ tools/
   ├─ clients_config.py    Reads clients.toml — URLs / paths for each app
   ├─ jira_scraper.py      JiraClient (REST) + XrayScraper (iframe walker)
   └─ scraper_cli.py       Typer CLI: login, scrape execution / test
```

## 3. The Drive FSM (planned full shape, Phase 2)

```mermaid
stateDiagram-v2
    [*] --> CONFIG
    CONFIG --> PREFLIGHT: build / env / tester confirmed
    PREFLIGHT --> FETCH_TEST: env healthy
    PREFLIGHT --> [*]: blocker → exception path
    FETCH_TEST --> ROUTE: scraped steps loaded
    ROUTE --> LAUNCH_CLIENT: client picked (web/unity/studio)
    LAUNCH_CLIENT --> SHOW_STEP
    SHOW_STEP --> AWAIT_VERDICT: human-in-the-loop
    SHOW_STEP --> ACTION_LOOP: --auto flag
    ACTION_LOOP --> AWAIT_VERDICT: pass/fail/stuck
    AWAIT_VERDICT --> SHOW_STEP: pass → next step
    AWAIT_VERDICT --> BUG_DRAFT: fail
    AWAIT_VERDICT --> FETCH_TEST: block (skip rest)
    BUG_DRAFT --> COMPLIANCE_GATE
    COMPLIANCE_GATE --> APPROVAL: gate passes
    COMPLIANCE_GATE --> BUG_DRAFT: violation → fix fields
    APPROVAL --> POSTED: tester says "post"
    APPROVAL --> BUG_DRAFT: tester says "edit"
    POSTED --> SHOW_STEP: continue execution
    SHOW_STEP --> [*]: test plan exhausted
```

State lives in a `DriveSession` dataclass, persisted by LangGraph's checkpointer
(SQLite in dev, Postgres in prod). Each WebSocket connection owns one session;
`stop()` always tears down the executor.

## 4. The vision action loop

This is the agent's atomic decision unit. One Xray step → up to N (default 8)
ticks of:

```mermaid
sequenceDiagram
    autonumber
    participant FSM as Drive FSM
    participant LOOP as action_loop.run_step
    participant EX as WebExecutor
    participant LLM as gpt-4o (vision)

    FSM->>LOOP: run_step(executor, step)
    loop budget ticks
        LOOP->>EX: hi_screenshot()
        EX-->>LOOP: JPEG bytes
        LOOP->>LLM: system + step + last 4 actions + image
        LLM-->>LOOP: { "op": "click", "target": "Workflow" }
        LOOP->>LOOP: parse first balanced JSON object
        alt op == done
            LOOP-->>FSM: verdict=pass, history
        else op == fail
            LOOP-->>FSM: verdict=fail, reason
        else op == click | type | wait
            LOOP->>EX: dispatch via locator ladder
            EX-->>LOOP: ActionResult(ok, detail)
        end
    end
    LOOP-->>FSM: verdict=stuck (budget exhausted)
```

### Why JSON contract, not function calling

The same wire format works for every provider on the OpenAI-compatible endpoint
(GitHub Models, Azure OpenAI, vLLM, llama.cpp, Ollama in OpenAI mode). The parser
is a tiny balanced-brace scanner so messy LLM output (code fences, leading prose)
still extracts cleanly:

```python
# action_loop.py — _parse_action(text)
text = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.MULTILINE).strip()
depth = 0; start = -1
for i, ch in enumerate(text):
    if ch == "{":
        if depth == 0: start = i
        depth += 1
    elif ch == "}":
        depth -= 1
        if depth == 0 and start >= 0:
            return json.loads(text[start:i+1])
```

### Short-term memory

Only the **last 4 actions** plus the current screenshot go to the model. The full
history is kept Python-side and shipped to the run-log; the model only ever sees
the rolling window. This caps token cost at ~constant per tick and prevents the
model from getting lost in its own past mistakes.

## 5. Executor abstraction

```python
# executors/base.py
class Executor(Protocol):
    name: str
    async def start(self) -> None: ...
    async def stop(self)  -> None: ...
    async def click(self, target: str)            -> ActionResult: ...
    async def type_text(self, target: str, text)  -> ActionResult: ...
    async def stream_frame(self) -> bytes: ...   # JPEG, fast
    async def hi_screenshot(self) -> bytes: ...  # JPEG, full quality
```

The executor protocol means **the LLM never knows whether it's driving the Web
Client, Unity, or Studio.** The same JSON action plays everywhere; the locator
ladder underneath is what differs:

| Executor | Locator strategy | Screenshot |
|---|---|---|
| `WebExecutor` | `getByRole`, `getByText`, semantic CSS, then label-near heuristics | Playwright `page.screenshot(type="jpeg")` |
| `UnityExecutor` | UIA tree by `Name` / `AutomationId`, then OCR-by-image fallback | `mss` of the focused window |
| `StudioExecutor` | Same as Unity; menu-aware (Configuration / Studio share UI primitives) | `mss` of the focused window |

### Windows-asyncio gotcha (worth flagging)

Playwright's **async** API on Windows uses `subprocess_exec`, which raises
`NotImplementedError` under uvicorn's default `WindowsSelectorEventLoopPolicy`.
The fix: use Playwright's **sync** API in a dedicated 1-thread `ThreadPoolExecutor`
and shim async via `loop.run_in_executor(...)`. Sync Playwright objects are
greenlet-pinned to the thread that created them, so the pool is always 1 worker:

```python
self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="web-pw")
async def _run(self, fn, *args):
    return await asyncio.get_running_loop().run_in_executor(self._pool, lambda: fn(*args))
```

## 6. The router

> Cheap heuristic first. LLM only when ambiguous.

```python
# router.py — order matters: more specific phrases first
KEYWORDS = {
    "studio": [r"\badmin studio\b", r"\bworkflow studio\b", r"\bconfiguration\b", ...],
    "unity":  [r"\bunity client\b", r"\bthick client\b", r"\bclient.exe\b", ...],
    "web":    [r"\bweb client\b", r"\bappnet\b", r"\bbrowser\b", ...],
}
```

Heuristic returns `RouteDecision(client, confidence, reason)`. Below
`min_confidence=0.65` we surface the decision but mark it as needing user
confirmation; the WebSocket sends a `route` frame and the FSM transitions to
`confirm_client`. **~90% of tests name their client outright** — so the LLM
fallback rarely fires, and per-test cost stays near zero.

## 7. RAG layer

```mermaid
flowchart LR
    subgraph Ingest["Ingest (offline / cron)"]
        S1[Confluence pages] --> CK
        S2[MRG entries .md/.html] --> CK
        S3[Local docs ./data/seed-corpus] --> CK
        S4[Past run-logs] --> CK
        S5[Xray scraped HTML] --> CK
        CK[Chunker<br/>token-aware] --> EMB[Embeddings]
        EMB --> QV[(Qdrant<br/>collection)]
    end

    subgraph Retrieve["Retrieve (per turn)"]
        Q[User text] --> EMBQ[Embed query]
        EMBQ --> SS[similarity_search_with_score]
        SS --> FILT[score >= RAG_MIN_SCORE]
        FILT --> CTX[format_context]
        CTX --> PROMPT[Inject as labeled<br/>SYSTEM block]
    end
```

The model is **forced** to ground in CONTEXT or admit ignorance:

```text
GROUNDING RULES (strict):
1. Treat CONTEXT as source of truth. Prefer it over training knowledge.
2. Cite the doc number for every factual claim: [doc 1] or [doc 2].
3. If CONTEXT lacks the answer, say "I don't have that in the indexed corpus."
   Do NOT invent ticket IDs, label names, fixVersions, naming patterns, etc.
```

Retrieved chunks are also surfaced to the UI as clickable source chips with the
score, so the user can audit grounding visually.

## 8. WebSocket wire protocol

One message per JSON line, both directions.

### Client → server

```jsonc
{ "type": "user", "text": "run DEMO-101",
  "history": [ { "role": "user|assistant", "text": "..." } ] }
```

### Server → client (multiple frames per turn)

| `type` | Shape | Meaning |
|---|---|---|
| `sources` | `{ items: [{n,source,path,title,score}] }` | RAG citations for the upcoming answer |
| `token` | `{ text }` | One streamed token of the assistant message |
| `status` | `{ text }` | Drive runner progress ("scraping linked tests…") |
| `issue` | `{ key, summary, issue_type, status, url }` | Resolved Jira issue |
| `tests` | `{ exec_key, tests: [{key,title}] }` | Linked tests inside an Execution |
| `steps` | `{ test_key, count }` | Step count after Xray scrape |
| `route` | `{ client, confidence, reason }` | Router decision |
| `step` | `{ idx, total, action, data, expected }` | Current Xray step shown to tester |
| `frame` | `{ client, jpg_b64 }` | Live JPEG from the executor |
| `done` | `{}` | End of assistant turn |
| `error` | `{ text }` | Fatal turn error |

This single protocol keeps the UI dead simple — one switch on `f.type` drives
both chat rendering and the live frame pane.

## 9. Configuration

All runtime config flows through one `pydantic-settings` model in
[backend/app/config.py](backend/app/config.py), populated from `.env`.
The relevant knobs:

| Env var | Default | Purpose |
|---|---|---|
| `GITHUB_TOKEN` | — | PAT with `models:read` scope |
| `GITHUB_MODELS_CHAT_MODEL` | `openai/gpt-4o-mini` | Chat / RAG model |
| `ACTION_LOOP_MODEL` | `openai/gpt-4o` | Vision-capable model for the action loop |
| `ACTION_LOOP_MAX_STEPS` | `8` | Budget ticks per Xray step |
| `RAG_TOP_K` | `5` | Chunks per query |
| `RAG_MIN_SCORE` | `0.30` | Cosine similarity floor |
| `QDRANT_URL` | `http://localhost:6333` | Vector store |
| `JIRA_BASE_URL` | `https://your-org.atlassian.net` | Jira REST root |
| `ATLASSIAN_API_TOKEN` | — | Same token serves Jira + Confluence |
| `APP_WEB_USER` / `APP_WEB_PASS` | — | Auto-login on Login.aspx (dev only) |

App-under-test endpoints (URLs, exe paths, browser channel) live in
[clients.toml](clients.toml) so they version-control independently of secrets.

## 10. Operational concerns

- **Logging.** `logging.basicConfig(level=INFO)` in `main.py`; module loggers via
  `logging.getLogger(__name__)`. Web/Xray failures dump HTML + screenshot to
  `data/web-debug/` and `data/xray-debug/` for forensics.
- **Storage state.** Successful Jira / Web Client logins persist cookies to
  `data/storage_state.json` and `data/web_storage_state.json`; future executor
  starts reuse them so the LLM never sees a login dialog.
- **Failure modes.**
  - LLM emits non-JSON → re-prompted next tick; budget protects from infinite loop.
  - Locator miss → `ActionResult(ok=False, detail=...)` fed back as memory.
  - Playwright crash → executor `stop()` always runs in the WS `finally`.
  - Qdrant down → retriever logs and returns `[]`; the chat still works
    (model just gets no CONTEXT block and admits ignorance per grounding rule 3).

## 11. Security notes

- Secrets stay in `.env`; only `.env.example` is committed.
- The Web Client auto-login is **dev-only** — production replaces it with a per-user
  Atlassian OAuth 2.0 flow + NextAuth GitHub OAuth (Phase 1).
- Compliance gate is a pure function so it can be unit-tested against bug payloads
  without ever reaching Jira (Phase 3).
- The action-loop system prompt explicitly forbids clicking Logout / Sign Out /
  account-menu items, defensively bounding what the model is allowed to attempt.

---

> Engineering principle on every layer: **the LLM decides, deterministic code
> dispatches.** That's why the agent is debuggable, replay-able, and cheap.
