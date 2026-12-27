// ============================================================================
// Feature Worker: mcp-plugin-memory (v1.2.0)
// Shared notes, lists, facts & free-association graph backed by Cloudflare D1
// (MEMORY_DB), Vectorize (MEMORY_VEC), Workers AI (AI), and optional
// JUDGE_URL / CLEF_SERVICE for cross-encoder reranking, auto-triage, and
// duplicate/contradiction checks.
// ============================================================================

const SERVICE_INFO = { name: "mcp-plugin-memory", version: "1.2.0" };
const EMBED_MODEL = "@cf/baai/bge-base-en-v1.5";
const MAX_CONTENT_LEN = 30000;
const MS_PER_DAY = 86400000;
const REVIEW_TIER_DAYS = { short_30d: 30, medium_90d: 90, standard_180d: 180, long_365d: 365 };

const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const slugify = (text) => String(text || "note").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "note";
const r2 = (v) => (Number.isFinite(v) ? Number(v.toFixed(2)) : null);
const r4 = (v) => (Number.isFinite(v) ? Number(v.toFixed(4)) : null);

function hydrateNote(row) {
  if (!row) return null;
  let tags = [];
  try { tags = JSON.parse(row.tags || "[]"); } catch {}
  const verifiedMs = Date.parse(row.verified_at || row.updated_at || row.created_at) || Date.now();
  const ageDays = Math.max(0, (Date.now() - verifiedMs) / MS_PER_DAY);
  const reviewDays = Number(row.review_days) || 180;
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    category: row.category,
    owner: row.owner,
    tags,
    review_days: reviewDays,
    archived: Boolean(row.archived),
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    verified_at: row.verified_at,
    age_days: r2(ageDays),
    stale: !row.archived && ageDays > reviewDays,
  };
}

function buildEmbedPayload(note) {
  const parts = [
    note.title,
    note.category ? "Category: " + note.category : "",
    note.owner ? "Owner: " + note.owner : "",
    note.tags?.length ? "Tags: " + note.tags.join(", ") : "",
    note.content || "",
  ].filter(Boolean);
  return parts.join("\n").slice(0, 6000);
}

async function embedText(env, text) {
  const resp = await env.AI.run(EMBED_MODEL, { text: [String(text || "").slice(0, 6000)] });
  const vec = resp?.data?.[0];
  if (!Array.isArray(vec) || vec.length !== 768) {
    throw new Error("Workers AI embedding returned unexpected shape.");
  }
  return vec;
}

async function syncVector(env, note, precomputedVec = null) {
  try {
    if (note.archived) {
      await env.MEMORY_VEC.deleteByIds([note.id]);
      return { indexed: false, action: "removed_archived" };
    }
    const values = precomputedVec || await embedText(env, buildEmbedPayload(note));
    await env.MEMORY_VEC.upsert([{
      id: note.id,
      values,
      metadata: {
        title: note.title.slice(0, 120),
        category: note.category,
        owner: note.owner,
      },
    }]);
    return { indexed: true, action: "upserted" };
  } catch (err) {
    return { indexed: false, error: err.message };
  }
}

function hasJudgeBackend(env) {
  return Boolean(env?.CLEF_SERVICE || (env?.JUDGE_URL && /^https:\/\//i.test(String(env.JUDGE_URL))));
}

async function callJudgeService(env, path, body) {
  try {
    let resp;
    if (env?.CLEF_SERVICE) {
      resp = await env.CLEF_SERVICE.fetch("https://internal" + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } else if (env?.JUDGE_URL && /^https:\/\//i.test(String(env.JUDGE_URL))) {
      const base = String(env.JUDGE_URL).replace(/\/+$/, "");
      resp = await fetch(base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } else {
      return null;
    }
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function handleUpsert(env, args, originUrl) {
  if (!args?.title && !args?.id) throw new Error("Provide at least title (and optionally id).");
  const content = String(args.content ?? "");
  if (content.length > MAX_CONTENT_LEN) throw new Error("content exceeds " + MAX_CONTENT_LEN + " characters.");

  const now = new Date().toISOString();
  const id = args.id ? slugify(args.id) : slugify(args.title);
  const existingRow = await env.MEMORY_DB.prepare("SELECT * FROM memory_notes WHERE id = ?").bind(id).first();
  const existing = hydrateNote(existingRow);

  const title = String(args.title || existing?.title || id).slice(0, 200);
  let category = args.category ? String(args.category).toLowerCase() : (existing?.category || "note");
  let owner = args.owner ? String(args.owner).toLowerCase() : (existing?.owner || "shared");
  let reviewDays = Math.min(3650, Math.max(1, Math.floor(Number(args.review_days ?? existing?.review_days ?? 180))));
  const tags = Array.isArray(args.tags) ? Array.from(new Set(args.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))).slice(0, 30) : (existing?.tags || []);
  const archived = args.archived !== undefined ? (args.archived ? 1 : 0) : (existing?.archived ? 1 : 0);

  let autoTriageResult = null;
  if (args.auto_triage && hasJudgeBackend(env)) {
    const tri = await callJudgeService(env, "/internal/decide", {
      workflow: "memory_auto_triage",
      model: "clef-flash",
      primary_question: "category",
      state: "Title: " + title + "\nContent: " + content.slice(0, 4000),
      questions: {
        category: {
          type: "choice",
          instructions: "Best memory category for this note?",
          criteria: {
            note: "General memo or miscellaneous reference",
            list: "Checklist, shopping list, or multi-item collection",
            fact: "Spec, measurement, serial number, code, or reference fact",
            procedure: "Step-by-step how-to, maintenance routine, or runbook",
            contact: "Person, vendor, doctor, contractor, or service contact",
            project: "Ongoing build, workshop, or improvement project",
            home: "Property, utilities, appliances, or household reference",
          },
        },
        owner: {
          type: "choice",
          instructions: "Primary scope/owner of this note?",
          criteria: { shared: "Shared household/team", personal: "Personal item", work: "Work or professional item" },
        },
        review_tier: {
          type: "choice",
          instructions: "How frequently should this note be reviewed for staleness?",
          criteria: {
            short_30d: "Changes rapidly (active lists, temporary plans)",
            medium_90d: "Changes quarterly (seasonal maintenance, schedules)",
            standard_180d: "Semi-annual reference",
            long_365d: "Long-lived spec, warranty, or stable fact",
          },
        },
      },
    });
    if (tri?.answers) {
      const catA = tri.answers.category;
      const ownA = tri.answers.owner;
      const revA = tri.answers.review_tier;
      const applied = {};
      if (!args.category && catA?.choice && (catA.probabilities?.[catA.choice] ?? 0) >= 0.85) {
        category = catA.choice;
        applied.category = category;
      }
      if (!args.owner && ownA?.choice && (ownA.probabilities?.[ownA.choice] ?? 0) >= 0.85) {
        owner = ownA.choice;
        applied.owner = owner;
      }
      if (args.review_days === undefined && revA?.choice && (revA.probabilities?.[revA.choice] ?? 0) >= 0.85) {
        reviewDays = REVIEW_TIER_DAYS[revA.choice] || reviewDays;
        applied.review_days = reviewDays;
      }
      autoTriageResult = { decision_id: tri.decision_id, policy: tri.policy, applied, suggestions: tri.answers };
    }
  }

  let precomputedVec = null;
  let dedupCheck = null;
  if (args.check_duplicates && !existing && hasJudgeBackend(env)) {
    try {
      precomputedVec = await embedText(env, buildEmbedPayload({ title, category, owner, tags, content }));
      const vecRes = await env.MEMORY_VEC.query(precomputedVec, { topK: 3, returnMetadata: "all" });
      const close = (vecRes?.matches || []).filter((m) => m.id !== id && m.score >= 0.65);
      if (close.length > 0) {
        const neighbors = [];
        for (const m of close) {
          const r = await env.MEMORY_DB.prepare("SELECT id, title, content, updated_at FROM memory_notes WHERE id = ? AND archived = 0").bind(m.id).first();
          if (r) neighbors.push({ id: r.id, title: r.title, score: r4(m.score), snippet: r.content.slice(0, 600) });
        }
        if (neighbors.length > 0) {
          const dd = await callJudgeService(env, "/internal/decide", {
            workflow: "memory_dedup",
            model: "clef-flash",
            primary_question: "is_duplicate",
            state: JSON.stringify({ candidate: { title, content: content.slice(0, 1200) }, existing_neighbors: neighbors }),
            questions: {
              is_duplicate: { type: "noul", instructions: "Does the candidate note duplicate an existing neighbor and belong as a memory_patch instead of a new note?" },
              contradicts_existing: { type: "noul", instructions: "Does the candidate note contradict facts in any existing neighbor?" },
            },
          });
          if (dd?.answers) {
            const dupProb = dd.answers.is_duplicate?.noul ?? 0;
            dedupCheck = {
              decision_id: dd.decision_id,
              is_duplicate_prob: r4(dupProb),
              contradicts_prob: r4(dd.answers.contradicts_existing?.noul ?? 0),
              band: dd.policy?.band,
              closest_neighbors: neighbors.map((n) => ({ id: n.id, title: n.title, vector_score: n.score })),
            };
            if (args.block_on_duplicate && dupProb >= 0.85) {
              return {
                status: "blocked_duplicate",
                id,
                message: "High-confidence duplicate detected (p=" + r4(dupProb) + "). Use memory_patch on the existing note or re-run with block_on_duplicate: false.",
                dedup_check: dedupCheck,
                ...(autoTriageResult ? { auto_triage: autoTriageResult } : {}),
              };
            }
          }
        }
      }
    } catch {}
  }

  const version = existing ? existing.version + 1 : 1;
  const createdAt = existing?.created_at || now;

  await env.MEMORY_DB.prepare(
    "INSERT INTO memory_notes (id, title, content, category, owner, tags, review_days, archived, version, created_at, updated_at, verified_at) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
    "ON CONFLICT(id) DO UPDATE SET title=excluded.title, content=excluded.content, category=excluded.category, owner=excluded.owner, " +
    "tags=excluded.tags, review_days=excluded.review_days, archived=excluded.archived, version=excluded.version, updated_at=excluded.updated_at, verified_at=excluded.verified_at"
  ).bind(id, title, content, category, owner, JSON.stringify(tags), reviewDays, archived, version, createdAt, now, now).run();

  await env.MEMORY_DB.prepare(
    "INSERT INTO memory_history (note_id, version, summary, created_at) VALUES (?, ?, ?, ?)"
  ).bind(id, version, existing ? "upsert (replaced)" : "created", now).run();

  const note = hydrateNote(await env.MEMORY_DB.prepare("SELECT * FROM memory_notes WHERE id = ?").bind(id).first());
  const vecStatus = await syncVector(env, note, precomputedVec);

  return {
    status: existing ? "updated" : "created",
    id,
    version,
    vector: vecStatus,
    ...(autoTriageResult ? { auto_triage: autoTriageResult } : {}),
    ...(dedupCheck ? { dedup_check: dedupCheck } : {}),
    view_url: originUrl + "/memory/view/" + encodeURIComponent(id),
    note,
  };
}

async function handlePatch(env, args, originUrl) {
  if (!args?.id) throw new Error("Missing required parameter: id");
  const id = slugify(args.id);

  if (args.delete === true) {
    const del = await env.MEMORY_DB.prepare("DELETE FROM memory_notes WHERE id = ?").bind(id).run();
    await env.MEMORY_DB.prepare("DELETE FROM memory_links WHERE source_id = ? OR target_id = ?").bind(id, id).run();
    let vecDeleted = false;
    try { await env.MEMORY_VEC.deleteByIds([id]); vecDeleted = true; } catch {}
    return { status: "deleted", id, changes: del.meta?.changes || 0, vector_deleted: vecDeleted };
  }

  const existingRow = await env.MEMORY_DB.prepare("SELECT * FROM memory_notes WHERE id = ?").bind(id).first();
  if (!existingRow) throw new Error("Memory note not found: " + id);
  const note = hydrateNote(existingRow);

  let title = note.title;
  let content = note.content;
  let category = note.category;
  let owner = note.owner;
  let tags = [...note.tags];
  let reviewDays = note.review_days;
  let archived = note.archived ? 1 : 0;
  const changes = [];

  if (args.title !== undefined) { title = String(args.title).slice(0, 200); changes.push("title"); }
  if (args.set_content !== undefined) { content = String(args.set_content); changes.push("set_content"); }
  if (args.append !== undefined) {
    const sep = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
    content = content + sep + String(args.append);
    changes.push("append");
  }
  if (args.prepend !== undefined) {
    const sep = content.length > 0 && !String(args.prepend).endsWith("\n") ? "\n" : "";
    content = String(args.prepend) + sep + content;
    changes.push("prepend");
  }
  if (content.length > MAX_CONTENT_LEN) throw new Error("Resulting content exceeds " + MAX_CONTENT_LEN + " characters.");
  if (args.category !== undefined) { category = String(args.category).toLowerCase(); changes.push("category"); }
  if (args.owner !== undefined) { owner = String(args.owner).toLowerCase(); changes.push("owner"); }
  if (Array.isArray(args.add_tags)) {
    for (const t of args.add_tags) { const clean = String(t).trim().toLowerCase(); if (clean && !tags.includes(clean)) tags.push(clean); }
    tags = tags.slice(0, 30);
    changes.push("add_tags");
  }
  if (Array.isArray(args.remove_tags)) {
    const rm = new Set(args.remove_tags.map((t) => String(t).trim().toLowerCase()));
    tags = tags.filter((t) => !rm.has(t));
    changes.push("remove_tags");
  }
  if (args.review_days !== undefined) {
    reviewDays = Math.min(3650, Math.max(1, Math.floor(Number(args.review_days))));
    changes.push("review_days");
  }
  if (args.archived !== undefined) { archived = args.archived ? 1 : 0; changes.push(archived ? "archive" : "unarchive"); }
  if (args.touch) { changes.push("verified"); }
  if (!changes.length) throw new Error("No patch operations supplied.");

  const now = new Date().toISOString();
  const nextVer = note.version + 1;
  const summary = String(args.summary || ("patch: " + changes.join(", "))).slice(0, 200);

  await env.MEMORY_DB.prepare(
    "UPDATE memory_notes SET title=?, content=?, category=?, owner=?, tags=?, review_days=?, archived=?, version=?, updated_at=?, verified_at=? WHERE id=?"
  ).bind(title, content, category, owner, JSON.stringify(tags), reviewDays, archived, nextVer, now, now, id).run();

  await env.MEMORY_DB.prepare(
    "INSERT INTO memory_history (note_id, version, summary, created_at) VALUES (?, ?, ?, ?)"
  ).bind(id, nextVer, summary, now).run();

  const updated = hydrateNote(await env.MEMORY_DB.prepare("SELECT * FROM memory_notes WHERE id = ?").bind(id).first());
  const vecStatus = await syncVector(env, updated);

  return {
    status: "patched",
    id,
    version: nextVer,
    summary,
    vector: vecStatus,
    view_url: originUrl + "/memory/view/" + encodeURIComponent(id),
    note: updated,
  };
}

async function handleSearch(env, args, originUrl) {
  const mode = String(args.mode || "semantic").toLowerCase();
  const limit = Math.min(50, Math.max(1, Math.floor(Number(args.limit) || 10)));

  if (mode === "get") {
    if (!args.id) throw new Error("get requires id.");
    const id = slugify(args.id);
    const row = await env.MEMORY_DB.prepare("SELECT * FROM memory_notes WHERE id = ?").bind(id).first();
    if (!row) throw new Error("Memory note not found: " + id);
    const note = hydrateNote(row);
    const outLinks = (await env.MEMORY_DB.prepare("SELECT * FROM memory_links WHERE source_id = ?").bind(id).all()).results || [];
    const inLinks = (await env.MEMORY_DB.prepare("SELECT * FROM memory_links WHERE target_id = ?").bind(id).all()).results || [];
    const res = {
      note,
      links: { outgoing: outLinks, incoming: inLinks },
      view_url: originUrl + "/memory/view/" + encodeURIComponent(id),
    };
    if (args.include_history) {
      res.history = (await env.MEMORY_DB.prepare("SELECT version, summary, created_at FROM memory_history WHERE note_id = ? ORDER BY version DESC LIMIT 10").bind(id).all()).results || [];
    }
    return res;
  }

  if (mode === "list" || mode === "stale") {
    const conds = [];
    const params = [];
    if (!args.include_archived) conds.push("archived = 0");
    if (args.category) { conds.push("category = ?"); params.push(String(args.category).toLowerCase()); }
    if (args.owner) { conds.push("owner = ?"); params.push(String(args.owner).toLowerCase()); }
    const sql = "SELECT * FROM memory_notes" + (conds.length ? " WHERE " + conds.join(" AND ") : "") + " ORDER BY updated_at DESC LIMIT 200";
    let notes = ((await env.MEMORY_DB.prepare(sql).bind(...params).all()).results || []).map(hydrateNote);
    if (args.tag) {
      const want = String(args.tag).toLowerCase();
      notes = notes.filter((n) => n.tags.includes(want));
    }
    if (mode === "stale") {
      notes = notes.filter((n) => n.stale).sort((a, b) => b.age_days - a.age_days);
    }
    const sliced = notes.slice(0, limit).map((n) => ({
      ...n,
      content: n.content.length > 400 ? n.content.slice(0, 400) + "..." : n.content,
      view_url: originUrl + "/memory/view/" + encodeURIComponent(n.id),
    }));
    return { mode, total: notes.length, returned: sliced.length, notes: sliced, index_url: originUrl + "/memory/view" };
  }

  if (mode === "keyword") {
    if (!args.query) throw new Error("keyword search requires query.");
    const q = "%" + String(args.query).trim() + "%";
    const conds = ["(title LIKE ? OR content LIKE ? OR tags LIKE ?)"];
    const params = [q, q, q];
    if (!args.include_archived) conds.push("archived = 0");
    if (args.category) { conds.push("category = ?"); params.push(String(args.category).toLowerCase()); }
    if (args.owner) { conds.push("owner = ?"); params.push(String(args.owner).toLowerCase()); }
    const sql = "SELECT * FROM memory_notes WHERE " + conds.join(" AND ") + " ORDER BY updated_at DESC LIMIT ?";
    params.push(limit);
    const notes = ((await env.MEMORY_DB.prepare(sql).bind(...params).all()).results || []).map(hydrateNote);
    return {
      mode: "keyword",
      query: args.query,
      returned: notes.length,
      results: notes.map((n) => ({ ...n, view_url: originUrl + "/memory/view/" + encodeURIComponent(n.id) })),
    };
  }

  if (mode === "semantic") {
    if (!args.query) throw new Error("semantic search requires query.");
    const qVec = await embedText(env, args.query);
    const topK = Math.min(20, Math.max(limit * 2, 12));
    const vecRes = await env.MEMORY_VEC.query(qVec, { topK, returnMetadata: "all" });
    const matches = vecRes?.matches || [];

    const hydrated = [];
    for (const m of matches) {
      const row = await env.MEMORY_DB.prepare("SELECT * FROM memory_notes WHERE id = ?").bind(m.id).first();
      if (!row) continue;
      const note = hydrateNote(row);
      if (!args.include_archived && note.archived) continue;
      if (args.category && note.category !== String(args.category).toLowerCase()) continue;
      if (args.owner && note.owner !== String(args.owner).toLowerCase()) continue;
      if (args.tag && !note.tags.includes(String(args.tag).toLowerCase())) continue;
      const decay = note.stale ? Math.max(0.85, 1 - (note.age_days - note.review_days) / 1000) : 1.0;
      hydrated.push({
        vector_score: r4(m.score),
        rerank_score: null,
        effective_score: r4(m.score * decay),
        _decay: decay,
        view_url: originUrl + "/memory/view/" + encodeURIComponent(note.id),
        ...note,
      });
    }

    let reranked = false;
    const wantRerank = args.rerank !== false;
    if (wantRerank && hydrated.length > 1 && hasJudgeBackend(env)) {
      const rr = await callJudgeService(env, "/internal/rerank", {
        query: args.query,
        items: hydrated.map((h) => ({ id: h.id, text: (h.title + " [" + h.category + "]: " + h.content).slice(0, 1200) })),
        top_k: hydrated.length,
      });
      if (Array.isArray(rr?.scores) && rr.scores.length > 0) {
        const scoreMap = new Map(rr.scores.map((s) => [s.id, s.score]));
        for (const h of hydrated) {
          const rs = scoreMap.get(h.id);
          if (typeof rs === "number") {
            h.rerank_score = r4(rs);
            h.effective_score = r4(rs * h._decay);
          }
        }
        reranked = true;
      }
    }

    hydrated.sort((a, b) => b.effective_score - a.effective_score);
    const cleaned = hydrated.slice(0, limit).map(({ _decay, ...rest }) => rest);

    if (cleaned.length === 0) {
      const kw = await handleSearch(env, { ...args, mode: "keyword" }, originUrl);
      return { mode: "semantic_fallback_keyword", query: args.query, returned: kw.returned, results: kw.results };
    }
    return {
      mode: "semantic",
      model: EMBED_MODEL,
      reranked,
      rerank_model: reranked ? "@cf/baai/bge-reranker-base" : null,
      query: args.query,
      returned: cleaned.length,
      results: cleaned,
    };
  }

  throw new Error("Unsupported memory_search mode: " + mode + " (use memory_patch with delete: true to delete a note).");
}

async function handleLink(env, args, originUrl) {
  const mode = String(args.mode || "link").toLowerCase();
  if (mode === "link" || mode === "unlink") {
    if (!args.source_id || !args.target_id) throw new Error(mode + " requires source_id and target_id.");
    const src = slugify(args.source_id), tgt = slugify(args.target_id);
    const rel = String(args.relation || "related_to").toLowerCase().replace(/[^a-z0-9_]+/g, "_");
    if (mode === "unlink") {
      const r = await env.MEMORY_DB.prepare("DELETE FROM memory_links WHERE source_id = ? AND relation = ? AND target_id = ?").bind(src, rel, tgt).run();
      return { status: "unlinked", changes: r.meta?.changes || 0 };
    }
    const now = new Date().toISOString();
    await env.MEMORY_DB.prepare(
      "INSERT INTO memory_links (source_id, relation, target_id, note, created_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(source_id, relation, target_id) DO UPDATE SET note=excluded.note"
    ).bind(src, rel, tgt, String(args.note || ""), now).run();
    return { status: "linked", edge: { source_id: src, relation: rel, target_id: tgt, note: String(args.note || "") } };
  }

  if (mode === "graph") {
    if (!args.start_id) throw new Error("graph requires start_id.");
    const startId = slugify(args.start_id);
    const maxDepth = Math.min(4, Math.max(1, Math.floor(Number(args.max_depth) || 2)));
    const allEdges = (await env.MEMORY_DB.prepare("SELECT * FROM memory_links").all()).results || [];
    const adj = new Map();
    const addAdj = (u, v, e) => { if (!adj.has(u)) adj.set(u, []); adj.get(u).push({ next: v, edge: e }); };
    for (const e of allEdges) { addAdj(e.source_id, e.target_id, e); addAdj(e.target_id, e.source_id, e); }

    const visited = new Map([[startId, 0]]);
    const queue = [{ id: startId, depth: 0 }];
    const foundEdges = [];
    const seenEdge = new Set();
    while (queue.length) {
      const cur = queue.shift();
      if (cur.depth >= maxDepth) continue;
      for (const step of adj.get(cur.id) || []) {
        const k = step.edge.source_id + "|" + step.edge.relation + "|" + step.edge.target_id;
        if (!seenEdge.has(k)) { seenEdge.add(k); foundEdges.push(step.edge); }
        if (!visited.has(step.next)) {
          visited.set(step.next, cur.depth + 1);
          queue.push({ id: step.next, depth: cur.depth + 1 });
        }
      }
    }
    const nodes = [];
    for (const [id, depth] of visited.entries()) {
      const row = await env.MEMORY_DB.prepare("SELECT id, title, category, owner, verified_at, review_days, archived FROM memory_notes WHERE id = ?").bind(id).first();
      if (row) {
        const h = hydrateNote({ ...row, content: "", tags: "[]", version: 1, created_at: row.verified_at, updated_at: row.verified_at });
        nodes.push({ depth, id: row.id, title: row.title, category: row.category, owner: row.owner, age_days: h.age_days, stale: h.stale, view_url: originUrl + "/memory/view/" + encodeURIComponent(row.id) });
      } else {
        nodes.push({ depth, id, missing: true });
      }
    }
    return { mode: "graph", start_id: startId, max_depth: maxDepth, node_count: nodes.length, edge_count: foundEdges.length, nodes, edges: foundEdges };
  }
  throw new Error("Unknown memory_link mode: " + mode);
}

function renderIndexHtml(notes) {
  const rows = notes.map((n) =>
    '<tr><td><a href="/memory/view/' + encodeURIComponent(n.id) + '">' + esc(n.title) + '</a></td>' +
    '<td>' + esc(n.category) + '</td><td>' + esc(n.owner) + '</td>' +
    '<td>' + esc(n.tags.join(", ")) + '</td>' +
    '<td class="' + (n.stale ? "stale" : "") + '">' + n.age_days + 'd' + (n.stale ? ' (stale)' : '') + '</td>' +
    '<td>v' + n.version + '</td></tr>'
  ).join("");
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />',
    '<title>Semantic Memory</title><style>',
    'body{margin:0;padding:1.5rem;font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#f8fafc;max-width:1040px;margin-inline:auto;}',
    'h1{margin:0 0 .35rem;font-size:1.35rem;}.sub{color:#94a3b8;margin:0 0 1.25rem;font-size:.9rem;}',
    'table{width:100%;border-collapse:collapse;background:#1e293b;border-radius:12px;overflow:hidden;}',
    'th,td{text-align:left;padding:.65rem .85rem;border-bottom:1px solid #334155;font-size:.9rem;}',
    'th{background:#0b1220;color:#94a3b8;}a{color:#38bdf8;text-decoration:none;font-weight:600;}.stale{color:#fb7185;font-weight:700;}',
    '</style></head><body><h1>Semantic Memory (D1 + Vectorize + Workers AI)</h1>',
    '<p class="sub">' + notes.length + ' active notes · Semantic index: <code>mcp-memory-idx</code></p>',
    notes.length
      ? '<table><thead><tr><th>Title</th><th>Category</th><th>Owner</th><th>Tags</th><th>Age</th><th>Ver</th></tr></thead><tbody>' + rows + '</tbody></table>'
      : '<p>No notes stored yet. Use <code>memory_upsert</code> from your MCP client to save your first note.</p>',
    '</body></html>',
  ].join("\n");
}

function renderNoteHtml(note, outLinks, inLinks, history) {
  const linkLi = (e, dir) => {
    const other = dir === "out" ? e.target_id : e.source_id;
    return '<li><code>' + esc(e.relation) + '</code> ' + (dir === "out" ? "→" : "←") + ' <a href="/memory/view/' + encodeURIComponent(other) + '">' + esc(other) + '</a>' + (e.note ? ' <span class="muted">(' + esc(e.note) + ')</span>' : '') + '</li>';
  };
  const histLi = history.map((h) => '<li><strong>v' + h.version + '</strong> · ' + esc(h.summary) + ' <span class="muted">(' + esc(h.created_at) + ')</span></li>').join("");
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" />',
    '<title>' + esc(note.title) + ' · Semantic Memory</title><style>',
    'body{margin:0;padding:1.5rem;font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#f8fafc;max-width:900px;margin-inline:auto;}',
    'a{color:#38bdf8;text-decoration:none;}.top{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:.5rem;margin-bottom:.75rem;}',
    'h1{margin:0;font-size:1.4rem;}.meta{color:#94a3b8;font-size:.88rem;margin-bottom:1rem;}.stale{color:#fb7185;font-weight:700;}',
    '.card{background:#1e293b;border-radius:12px;padding:1rem 1.25rem;margin-bottom:1rem;}',
    'h2{margin:0 0 .6rem;font-size:1rem;color:#cbd5e1;}pre{margin:0;white-space:pre-wrap;font-family:inherit;line-height:1.55;color:#e2e8f0;}',
    'ul{margin:0;padding-left:1.2rem;}li{margin:.3rem 0;font-size:.9rem;}.muted{color:#94a3b8;font-size:.82rem;}',
    '</style></head><body>',
    '<div class="top"><h1>' + esc(note.title) + '</h1><a href="/memory/view">← All Memory Notes</a></div>',
    '<div class="meta">ID: <code>' + esc(note.id) + '</code> · Category: <strong>' + esc(note.category) + '</strong> · Owner: <strong>' + esc(note.owner) + '</strong> · v' + note.version + ' · Age: <span class="' + (note.stale ? "stale" : "") + '">' + note.age_days + 'd / ' + note.review_days + 'd</span> · Tags: ' + esc(note.tags.join(", ") || "none") + '</div>',
    '<div class="card"><h2>Content</h2><pre>' + esc(note.content) + '</pre></div>',
    '<div class="card"><h2>Free-Association Links (' + (outLinks.length + inLinks.length) + ')</h2><ul>' +
      (outLinks.map((e) => linkLi(e, "out")).join("") + inLinks.map((e) => linkLi(e, "in")).join("") || '<li class="muted">No linked notes yet.</li>') +
    '</ul></div>',
    '<div class="card"><h2>History</h2><ul>' + (histLi || '<li class="muted">No history.</li>') + '</ul></div>',
    '</body></html>',
  ].join("\n");
}

const TOOLS = {
  memory_upsert: {
    definition: {
      name: "memory_upsert",
      description: "Create or replace a shared note, list, fact, or procedure in D1 and index its semantic embedding in Vectorize via Workers AI. Supports optional auto_triage and check_duplicates when JUDGE_URL is configured. Prefer memory_patch for incremental edits.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Optional stable slug ID (auto-generated from title if omitted)." },
          title: { type: "string", description: "Note title." },
          content: { type: "string", description: "Note body (Markdown or plain text, max 30,000 chars)." },
          category: { type: "string", description: "Category: note, list, fact, procedure, contact, project, home." },
          owner: { type: "string", description: "Owner scope (e.g. shared, personal, work)." },
          tags: { type: "array", items: { type: "string" } },
          review_days: { type: "number", description: "Days before staleness flag (1-3650, default 180)." },
          archived: { type: "boolean", default: false },
          auto_triage: { type: "boolean", default: false, description: "Auto-classify missing category, owner, and review_days via JUDGE_URL." },
          check_duplicates: { type: "boolean", default: false, description: "Detect duplicate or contradicting notes via Vectorize + JUDGE_URL." },
          block_on_duplicate: { type: "boolean", default: false, description: "If check_duplicates is true and is_duplicate >= 0.85, abort instead of creating a duplicate." },
        },
        required: ["title", "content"],
      },
    },
    handler: (env, args, originUrl) => handleUpsert(env, args, originUrl),
  },
  memory_patch: {
    definition: {
      name: "memory_patch",
      description: "Preferred for incremental edits or deletion of an existing memory note: append/prepend text, update title/content/tags/category/review_days, touch (refresh verified_at), archive, or permanently delete (delete: true). Bumps version, logs audit history, and syncs Vectorize.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          summary: { type: "string", description: "Short audit log note." },
          title: { type: "string" },
          set_content: { type: "string" },
          append: { type: "string", description: "Text/line to append to existing content." },
          prepend: { type: "string" },
          category: { type: "string" },
          owner: { type: "string" },
          add_tags: { type: "array", items: { type: "string" } },
          remove_tags: { type: "array", items: { type: "string" } },
          review_days: { type: "number" },
          archived: { type: "boolean" },
          touch: { type: "boolean", description: "Refresh verified_at without changing content." },
          delete: { type: "boolean", description: "Set true to permanently delete the note, its links, and its vector." },
        },
        required: ["id"],
      },
    },
    handler: (env, args, originUrl) => handlePatch(env, args, originUrl),
  },
  memory_search: {
    definition: {
      name: "memory_search",
      description: "Read-only search and retrieval across shared memory: two-stage semantic Vectorize + optional cross-encoder reranking with freshness awareness (mode='semantic'), exact SQL keyword search (mode='keyword'), fetch one note with links/history (mode='get'), list recent notes (mode='list'), or find stale notes past review_days (mode='stale').",
      inputSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["semantic", "keyword", "get", "list", "stale"], default: "semantic" },
          query: { type: "string", description: "Natural-language query (semantic) or substring (keyword)." },
          id: { type: "string", description: "Note ID (for mode='get')." },
          category: { type: "string" },
          owner: { type: "string" },
          tag: { type: "string" },
          rerank: { type: "boolean", default: true, description: "Apply cross-encoder reranking if JUDGE_URL is configured (mode='semantic')." },
          include_archived: { type: "boolean", default: false },
          include_history: { type: "boolean", default: false },
          limit: { type: "number", default: 10 },
        },
      },
    },
    handler: (env, args, originUrl) => handleSearch(env, args, originUrl),
  },
  memory_link: {
    definition: {
      name: "memory_link",
      description: "Manage free-association graph links between memory notes: link two notes (mode='link'), remove a link (mode='unlink'), or traverse a note's connected neighborhood via BFS (mode='graph', depth 1-4).",
      inputSchema: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["link", "unlink", "graph"], default: "link" },
          source_id: { type: "string" },
          target_id: { type: "string" },
          relation: { type: "string", default: "related_to", description: "Lowercase snake_case relation (e.g. related_to, part_of, depends_on, supersedes)." },
          note: { type: "string", description: "Optional context note on the edge." },
          start_id: { type: "string", description: "Starting note ID for mode='graph'." },
          max_depth: { type: "number", default: 2 },
        },
      },
    },
    handler: (env, args, originUrl) => handleLink(env, args, originUrl),
  },
};

const jsonRpc = (id, body) => new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }), {
  headers: { "Content-Type": "application/json", "X-MCP-Route": "mcp-plugin-memory" },
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const publicOrigin = request.headers.get("X-Forwarded-Origin") || url.origin;

    if (pathname === "/health" || pathname === "/memory/health") {
      const nCount = await env.MEMORY_DB.prepare("SELECT COUNT(*) as c FROM memory_notes WHERE archived = 0").first();
      const aCount = await env.MEMORY_DB.prepare("SELECT COUNT(*) as c FROM memory_notes WHERE archived = 1").first();
      const lCount = await env.MEMORY_DB.prepare("SELECT COUNT(*) as c FROM memory_links").first();
      return new Response(JSON.stringify({
        status: "ok",
        service: SERVICE_INFO,
        tools: Object.keys(TOOLS),
        bindings: { d1: Boolean(env.MEMORY_DB), vectorize: Boolean(env.MEMORY_VEC), ai: Boolean(env.AI), judge_backend: hasJudgeBackend(env), model: EMBED_MODEL },
        counts: { active_notes: nCount?.c || 0, archived_notes: aCount?.c || 0, links: lCount?.c || 0 },
      }, null, 2), { headers: { "Content-Type": "application/json" } });
    }

    if (pathname === "/" || pathname === "/memory/view" || pathname === "/memory/view/") {
      const rows = (await env.MEMORY_DB.prepare("SELECT * FROM memory_notes WHERE archived = 0 ORDER BY updated_at DESC LIMIT 200").all()).results || [];
      return new Response(renderIndexHtml(rows.map(hydrateNote)), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    const viewMatch = pathname.match(/^\/memory\/view\/([^/]+)\/?$/);
    if (viewMatch && request.method === "GET") {
      const id = decodeURIComponent(viewMatch[1]);
      const row = await env.MEMORY_DB.prepare("SELECT * FROM memory_notes WHERE id = ?").bind(id).first();
      if (!row) return new Response("Memory note not found: " + id, { status: 404 });
      const note = hydrateNote(row);
      const outLinks = (await env.MEMORY_DB.prepare("SELECT * FROM memory_links WHERE source_id = ?").bind(id).all()).results || [];
      const inLinks = (await env.MEMORY_DB.prepare("SELECT * FROM memory_links WHERE target_id = ?").bind(id).all()).results || [];
      const history = (await env.MEMORY_DB.prepare("SELECT version, summary, created_at FROM memory_history WHERE note_id = ? ORDER BY version DESC LIMIT 10").bind(id).all()).results || [];
      return new Response(renderNoteHtml(note, outLinks, inLinks, history), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (pathname === "/mcp" && request.method === "POST") {
      let rpc;
      try { rpc = await request.json(); } catch { return jsonRpc(null, { error: { code: -32700, message: "Invalid JSON" } }); }
      const { id, method, params } = rpc;
      if (method === "ping") return jsonRpc(id, { result: {} });
      if (method === "initialize") {
        return jsonRpc(id, { result: { protocolVersion: params?.protocolVersion || "2025-03-26", capabilities: { tools: {} }, serverInfo: SERVICE_INFO } });
      }
      if (method === "tools/list") return jsonRpc(id, { result: { tools: Object.values(TOOLS).map((t) => t.definition) } });
      if (method === "tools/call") {
        const tool = TOOLS[params?.name];
        if (!tool) return jsonRpc(id, { error: { code: -32601, message: "Unknown memory tool: " + params?.name } });
        try {
          const data = await tool.handler(env, params?.arguments || {}, publicOrigin);
          return jsonRpc(id, { result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] } });
        } catch (err) {
          return jsonRpc(id, { result: { isError: true, content: [{ type: "text", text: err.message }] } });
        }
      }
      return jsonRpc(id, { error: { code: -32601, message: "Unsupported method: " + method } });
    }
    return new Response("Not Found", { status: 404 });
  },
};
