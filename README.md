# Regression Agent App

> A production-grade **AI agent** that drives a real desktop/web application end-to-end:
> reads a Jira/Xray test case, decides which client to launch, walks the steps with a
> **vision-LLM action loop**, and answers questions with a **RAG**-grounded chat — all
> streamed live to a Next.js UI over a single WebSocket.

[![Python](https://img.shields.io/badge/python-3.11+-3776ab.svg)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688.svg)](https://fastapi.tiangolo.com/)
[![LangGraph](https://img.shields.io/badge/LangGraph-0.2-1c3c5a.svg)](https://langchain-ai.github.io/langgraph/)
[![Next.js](https://img.shields.io/badge/Next.js-15-000000.svg)](https://nextjs.org/)
[![Playwright](https://img.shields.io/badge/Playwright-1.49-2ead33.svg)](https://playwright.dev/)
[![Qdrant](https://img.shields.io/badge/Qdrant-1.12-dc382d.svg)](https://qdrant.tech/)

---

## Why this project

Most "AI agent" demos stop at a chat box wired to an LLM. This repo is the next layer:
a **stateful, tool-using agent** that has to negotiate a real enterprise UI it didn't
write, recover from the LLM's bad calls, and stay grounded in indexed documentation
instead of hallucinating policy.

It is built around a regression-testing workflow for an enterprise content app —
Jira Xray test plans, a browser Web Client, a WinForms desktop client, and an
admin Studio — but every component (FSM, action loop, executor, router, RAG,
gate) is reusable for any "drive a real app from a spec" agent.

## What it demonstrates

| Skill | Where it lives |
|---|---|
| **Stateful agent design** with LangGraph + checkpointers | [backend/app/graph/drive.py](backend/app/graph/drive.py), [backend/app/graph/drive_runner.py](backend/app/graph/drive_runner.py) |
| **Vision-LLM action loop** — JPEG screenshot → JSON action → execute → reflect | [backend/app/graph/action_loop.py](backend/app/graph/action_loop.py) |
| **Tool / executor abstraction** (Web · Unity · Studio) under one interface | [backend/app/executors/base.py](backend/app/executors/base.py), [backend/app/executors/web.py](backend/app/executors/web.py), [backend/app/executors/desktop.py](backend/app/executors/desktop.py) |
| **Hybrid heuristic + LLM router** (cheap keyword pass, LLM fallback) | [backend/app/graph/router.py](backend/app/graph/router.py) |
| **RAG with citations** over Confluence + local docs + scraped Xray pages | [backend/app/rag/](backend/app/rag) |
| **Custom Playwright scraper** for Xray's nested-iframe Test pages | [backend/app/tools/jira_scraper.py](backend/app/tools/jira_scraper.py) |
| **Streaming WebSocket protocol** (tokens, sources, frames, steps, status) | [backend/app/routes/chat.py](backend/app/routes/chat.py), [frontend/src/app/page.tsx](frontend/src/app/page.tsx) |
| **Compliance gate** — pure function, unit-testable, blocks bad bug drafts | [docs/BUILD-PLAN.md](docs/BUILD-PLAN.md) (Phase 3) |
| **OpenAI-compatible LLM swap** (GitHub Models today, any provider tomorrow) | [backend/app/llm.py](backend/app/llm.py), [backend/app/config.py](backend/app/config.py) |

## Architecture at a glance

```mermaid
flowchart LR
    subgraph Browser["Next.js 15 UI"]
        UI["Chat + live frame view"]
    end

    subgraph Backend["FastAPI backend"]
        WS["WS /api/chat<br/>streaming protocol"]
        ROUTER["Router<br/>(keyword + LLM)"]
        FSM["LangGraph FSM<br/>CONFIG → PREFLIGHT → FETCH<br/>→ SHOW-STEP → AWAIT-VERDICT<br/>→ BUG-DRAFT → APPROVAL"]
        LOOP["Vision action loop<br/>screenshot → JSON op → exec"]
        GATE["Compliance gate<br/>(pure fn, testable)"]
        EXEC["Executors<br/>Web / Unity / Studio"]
    end

    subgraph RAG["RAG layer"]
        QDRANT[("Qdrant<br/>HNSW vectors")]
        ING["Ingest<br/>Confluence · Xray · MRG · local"]
    end

    subgraph LLM["LLM provider"]
        GH["GitHub Models<br/>(OpenAI-compatible)"]
    end

    subgraph Apps["Apps under test"]
        APP1["Web Client<br/>(Playwright)"]
        APP2["Desktop Client<br/>(pywinauto)"]
        APP3["Admin Studio<br/>(pywinauto)"]
    end

    UI <==>|JSON frames| WS
    WS --> FSM
    FSM --> ROUTER
    FSM --> LOOP
    FSM --> GATE
    LOOP --> EXEC
    EXEC --> APP1
    EXEC --> APP2
    EXEC --> APP3
    FSM --> QDRANT
    ING --> QDRANT
    FSM --> GH
    LOOP --> GH

    classDef done stroke:#10b981,stroke-width:2px;
    class UI,WS,FSM,LOOP,EXEC,ROUTER,QDRANT,ING,GH,APP1,APP2,APP3 done;
```

For the deep version (sequence diagrams, state machine, prompt contracts, WS wire
format) see **[ARCHITECTURE.md](ARCHITECTURE.md)**.

## How the agent loop actually thinks

The interesting part of the system is the per-step **vision action loop**. The LLM
never controls the browser directly; instead each tick it sees a screenshot plus the
test step text and is forced to emit **exactly one JSON action**:

```jsonc
// Allowed shapes — anything else is rejected and re-prompted
{"op": "click", "target": "Workflow"}
{"op": "type",  "target": "Search", "text": "FS: Q11"}
{"op": "wait",  "ms": 1500}
{"op": "done",  "verdict": "pass"}
{"op": "fail",  "reason": "Login dialog never appeared"}
```

The Python side parses, executes via the Playwright `WebExecutor` (or the desktop
`pywinauto` executor for Unity / Studio), appends the outcome to a rolling
**short-term memory** of the last 4 actions, and screenshots again. The executor's
locator ladder turns the LLM's natural-language `"target": "Workflow"` into a
real DOM/UIA element — so the model stays at the abstraction it's good at and the
imperative work stays in code.

This is the core pattern: **LLM owns *what to do next*, deterministic code owns
*how to do it*.** It's what makes the agent recoverable when the model is wrong.

## Quick start

```powershell
git clone https://github.com/shibam-max/regeression-agent-app.git
cd regeression-agent-app
Copy-Item .env.example .env       # then set GITHUB_TOKEN

docker compose up -d              # Qdrant + Postgres
cd backend  ; uv sync ; uv run uvicorn app.main:app --reload --port 8000
cd ..\frontend ; pnpm install ; pnpm dev
```

Open <http://localhost:3000>, type a question for a RAG answer, or
`run DEMO-101` (any Jira/Xray test key) to fetch a test and start a live drive.

Detailed setup (Playwright browsers, Atlassian token, Confluence, Windows desktop
clients, troubleshooting) is in **[INSTALLATION.md](INSTALLATION.md)**.

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Agent runtime | **LangGraph** + LangChain | Real FSM with checkpoints, not a while-loop |
| LLM | **GitHub Models** (OpenAI-compatible) | Free tier for dev, swap `base_url` for prod |
| Vision model | `gpt-4o` (configurable) | Single multimodal call per action tick |
| Vector store | **Qdrant** (HNSW, cosine) | Fast local, scales to managed cloud |
| Embeddings | `text-embedding-3-small` / HF fallback | Cheap & swappable |
| Backend | **FastAPI** + WebSockets | Single duplex channel, native asyncio |
| UI executor | **Playwright (sync, threaded)** | Bypasses Windows asyncio subprocess gap |
| Desktop executor | **pywinauto** + `mss` screenshots | UIA-first, image fallback |
| Frontend | **Next.js 15** App Router + Tailwind 4 | Server components + streamed UI |
| State | SQLite (dev) → Postgres (prod) | LangGraph checkpointer interface |
| Auth (planned) | NextAuth GitHub OAuth + Atlassian OAuth 2.0 | Per-user Jira tokens |
| Scheduling (planned) | APScheduler | Nightly audit + EOD summary |

## Repository layout

```
regeression-agent-app/
├─ backend/                      FastAPI + LangGraph (Python, uv)
│  └─ app/
│     ├─ graph/                  drive FSM, vision action loop, router
│     ├─ executors/              Web (Playwright) / Desktop (pywinauto)
│     ├─ rag/                    chunker, embeddings, Qdrant store, retriever
│     ├─ tools/                  Jira REST + Xray Playwright scraper
│     ├─ routes/                 /health REST + /api/chat WebSocket
│     ├─ llm.py                  GitHub Models client
│     ├─ config.py               pydantic-settings
│     └─ main.py                 FastAPI entrypoint
├─ frontend/                     Next.js 15 + Tailwind (TypeScript, pnpm)
├─ docs/
│  └─ BUILD-PLAN.md              Phase 0 → 6 roadmap
├─ data/                         seed corpus, debug dumps, storage state
├─ docker-compose.yml            Qdrant + Postgres
├─ ARCHITECTURE.md               deep architecture write-up
├─ INSTALLATION.md               step-by-step setup
└─ README.md                     you are here
```

## Roadmap

The project is built in phases so each one is a working slice:

| Phase | Scope | State |
|---|---|---|
| 0 | Scaffold + streaming hello | ✅ |
| 1a | RAG with citations | ✅ |
| D | Xray scraper + sync Playwright web executor | ✅ |
| E | Vision action loop | ✅ |
| 2 | Full Drive FSM with checkpointed sessions | 🚧 |
| 3 | Compliance gate + bug drafter | ⏳ |
| 4 | Confluence + MRG ingest at scale | ⏳ |
| 5 | APScheduler audit + EOD summary | ⏳ |
| 6 | Triage / MRG-drift / exception flows | ⏳ |

Full details: [docs/BUILD-PLAN.md](docs/BUILD-PLAN.md).

## License

MIT — feel free to fork and adapt the patterns. The Jira/Xray content shown in
demos is internal and not included in the repo.

---

*Built by [@shibam-max](https://github.com/shibam-max) as a portfolio piece for
LLM-driven test automation and agent orchestration.*
