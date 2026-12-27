# mcp-plugin-memory

1-click Cloudflare Workers plugin for [mcp-core](https://github.com/mdesenfants/mcp-core): semantic shared notes, lists, facts, and a free-association link graph backed by Cloudflare D1, Vectorize (`@cf/baai/bge-base-en-v1.5`, 768-dim), and Workers AI, with freshness decay and optional `JUDGE_URL` cross-encoder reranking & auto-triage.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mdesenfants/mcp-plugin-memory)

> **Vectorize Note:** Embeddings use `@cf/baai/bge-base-en-v1.5` (768 dimensions, cosine metric). If creating the index manually: `npx wrangler vectorize create mcp-memory-idx --dimensions=768 --metric=cosine`.

## MCP Tools

- `memory_upsert` — Create or replace a note and sync its Vectorize embedding (optional `auto_triage` & `check_duplicates` via `JUDGE_URL`)
- `memory_patch` — Incremental append/prepend/tag/touch/archive/delete with version history
- `memory_search` — Semantic Vectorize search (with optional cross-encoder reranking), SQL keyword search, `get`, `list`, and `stale` audit
- `memory_link` — Link/unlink notes and BFS-traverse their connected neighborhood

## Endpoints

| Endpoint | Purpose |
| :--- | :--- |
| `POST /mcp` | MCP JSON-RPC 2.0 endpoint |
| `GET /memory/view` | Hosted HTML note browser and graph viewer |
| `GET /memory/health` | Service health, bindings & note counts |
| `GET /.well-known/mcp-plugin.json` | Auto-discovery manifest for `mcp-core` |
| `POST /register` | Explicitly register with `CORE_ROUTER_URL` |
