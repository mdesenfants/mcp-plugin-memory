# mcp-plugin-memory

1-click Cloudflare Workers plugin for [mcp-core](https://github.com/mdesenfants/mcp-core): semantic shared notes, lists, facts, and a free-association link graph backed by Cloudflare D1, Vectorize (`@cf/baai/bge-base-en-v1.5`, 768-dim), and Workers AI, with freshness decay and optional `JUDGE_URL` cross-encoder reranking & auto-triage.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-memory)

> **Vectorize Note:** Embeddings use `@cf/baai/bge-base-en-v1.5` (768 dimensions, cosine metric). If creating the index manually: `npx wrangler vectorize create mcp-memory-idx --dimensions=768 --metric=cosine`.

## Why It Exists (LLM Guardrail)

Context-window amnesia causes duplicate notes and stale facts treated as current. This plugin pairs Vectorize retrieval with freshness tracking and graph links.

## MCP Tools & Examples

- `memory_upsert` — `{"title":"Filter Size","content":"20x25x1 MERV 11","check_duplicates":true}`
- `memory_patch` — `{"id":"filter-size","append":"Replaced Dec 2026.","touch":true}`
- `memory_search` — `{"mode":"stale","limit":10}`
- `memory_link` — `{"mode":"graph","start_id":"filter-size","max_depth":2}`

## Endpoints

| Endpoint | Purpose |
| :--- | :--- |
| `POST /mcp` | MCP JSON-RPC 2.0 endpoint |
| `GET /memory/view` | Hosted HTML note browser and graph viewer |
| `GET /memory/health` | Service health, bindings & note counts |
| `GET /.well-known/mcp-plugin.json` | Auto-discovery manifest for `mcp-core` |
| `POST /register` | Explicitly register with `CORE_ROUTER_URL` |
