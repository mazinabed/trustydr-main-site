// TrustyDr branch lifecycle: shared logic for master-gate.mjs and branch-parity.mjs (#70 correction, GOV70C).
// Byte-identical in every repository; per-repository settings live in gate-config.json beside this file.
// Node built-ins only (no npm install), GitHub REST/GraphQL API only. PR code is never checked out or executed.
// Plan: doctor_functions _qa/gov-70-correction/PLAN.md (rev 2) and OPERATIONS_PROCEDURES §9.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export function loadConfig(file = path.join(HERE, "gate-config.json")) {
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const k of ["ownerId", "nonRuntime", "tooling", "maxCandidateDays", "recordsSince", "projects"]) {
    if (c[k] === undefined) throw new Error(`gate-config.json: missing ${k}`);
  }
  return c;
}

// ---------- GitHub API (injectable for tests) ----------
export function githubApi({ token, repo, fetchImpl = globalThis.fetch, base = "https://api.github.com" }) {
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "trustydr-branch-lifecycle" };
  async function req(method, url, body) {
    const r = await fetchImpl(url.startsWith("http") ? url : `${base}${url}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 404) return { status: 404, data: null, link: null };
    if (!r.ok) throw new Error(`GitHub API ${method} ${url}: HTTP ${r.status}`);
    const text = await r.text();
    return { status: r.status, data: text ? JSON.parse(text) : null, link: r.headers.get ? r.headers.get("link") : null };
  }
  const api = {
    repo,
    async get(url) { return (await req("GET", url)).data; },
    async getAll(url, limit = 3000) {
      const out = []; let next = url + (url.includes("?") ? "&" : "?") + "per_page=100";
      while (next && out.length < limit) {
        const r = await req("GET", next);
        if (!r.data) break;
        out.push(...(Array.isArray(r.data) ? r.data : r.data.items || []));
        const m = r.link && /<([^>]+)>;\s*rel="next"/.exec(r.link); next = m ? m[1] : null;
      }
      return out;
    },
    async post(url, body) { return (await req("POST", url, body)).data; },
    async patch(url, body) { return (await req("PATCH", url, body)).data; },
    async graphql(query, variables) {
      const d = (await req("POST", "/graphql", { query, variables })).data;
      if (d.errors) throw new Error(`GraphQL: ${JSON.stringify(d.errors).slice(0, 300)}`);
      return d.data;
    },
  };
  return api;
}

// ---------- pure helpers ----------
export function globToRegExp(g) {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") { re += g[i + 2] === "/" ? "(?:.*/)?" : ".*"; i += g[i + 2] === "/" ? 2 : 1; }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}
export const matchesAny = (p, globs) => globs.some((g) => globToRegExp(g).test(p));

// Change class of a single path: "non-runtime" ⊂ "tooling" ⊂ "application" (allow-lists; everything else is runtime).
export function pathClass(p, cfg) {
  if (matchesAny(p, cfg.nonRuntime)) return "non-runtime";
  if (matchesAny(p, cfg.tooling)) return "tooling";
  return "application";
}
const RANK = { "non-runtime": 0, tooling: 1, application: 2 };
export function classAllows(declared, paths, cfg) {
  const bad = paths.filter((p) => RANK[pathClass(p, cfg)] > RANK[declared]);
  return { ok: bad.length === 0, bad };
}

// Trailers of the LAST paragraph of a commit message (git trailer semantics, strict for the gate's keys).
const KEYS = ["Candidate", "Class", "Promotion"];
export function parseTrailers(message) {
  const paras = String(message || "").replace(/\r\n/g, "\n").trim().split(/\n\s*\n/);
  const last = paras[paras.length - 1] || "";
  const errors = []; const found = {};
  for (const line of last.split("\n")) {
    const m = /^([A-Za-z][A-Za-z0-9-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const key = KEYS.find((k) => k.toLowerCase() === m[1].toLowerCase());
    if (!key) continue;
    if (key !== m[1]) errors.push(`trailer "${m[1]}" must be spelled "${key}"`);
    if (found[key] !== undefined) errors.push(`duplicate trailer ${key}`);
    found[key] = m[2].trim();
  }
  // A gate key anywhere outside the trailer block is ambiguous.
  const body = paras.slice(0, -1).join("\n");
  for (const k of KEYS) if (new RegExp(`^\\s*${k}\\s*:`, "im").test(body)) errors.push(`"${k}:" appears outside the final trailer block (ambiguous)`);
  for (const k of KEYS) if (!found[k]) errors.push(`missing trailer ${k}`);
  if (found.Candidate !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{2,40}$/.test(found.Candidate)) errors.push(`invalid Candidate "${found.Candidate}"`);
  if (found.Class !== undefined && !Object.hasOwn(RANK, found.Class)) errors.push(`invalid Class "${found.Class}" (application | tooling | non-runtime)`);
  let promotion = null;
  if (found.Promotion !== undefined) {
    const m = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)$/.exec(found.Promotion);
    if (!m) errors.push(`invalid Promotion "${found.Promotion}" (#123 or owner/repo#123)`); else promotion = { repo: m[1] || null, number: Number(m[2]) };
  }
  return { ok: errors.length === 0, errors, candidate: found.Candidate, cls: found.Class, promotion };
}

// The owner's decisive review: latest APPROVED / CHANGES_REQUESTED / DISMISSED by the owner's numeric id.
export function ownerDecision(reviews, ownerId) {
  const mine = reviews.filter((r) => r.user && Number(r.user.id) === Number(ownerId) && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state));
  mine.sort((a, b) => Date.parse(a.submitted_at || 0) - Date.parse(b.submitted_at || 0));
  return mine[mine.length - 1] || null;
}

// Protected records branch (created by the trusted release workflow), or a bot "sync" branch that carries the same
// records onto the current master (protected branches cannot be updated, so they go stale behind a strict master).
export function parseRecordsBranch(ref) {
  const m = /^release-records(-sync)?\/(staging|production)\/([0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+)$/.exec(ref || "");
  return m ? { env: m[2], id: m[3], sync: !!m[1], source: `release-records/${m[2]}/${m[3]}` } : null;
}

// The records a protected release-records branch adds: { path: blobSha } of its single records commit (fail-closed).
export async function protectedRecords(api, source) {
  const ref = await api.get(`/repos/${api.repo}/git/ref/heads/${source}`);
  if (!ref) throw new Error(`protected records branch ${source} not found`);
  const c = await api.get(`/repos/${api.repo}/commits/${ref.object.sha}`);
  if (!c || c.parents.length !== 1) throw new Error(`${source}: the records commit must have exactly one parent`);
  const out = {};
  for (const f of c.files || []) { if (f.status !== "added") throw new Error(`${source}: ${f.filename} is not an addition`); out[f.filename] = f.sha; }
  if (!Object.keys(out).length) throw new Error(`${source}: no records`);
  return out;
}

// True when every record of a protected branch is on `ref` with identical content (merged directly or via a sync branch).
export async function recordsPresentOn(api, source, ref) {
  const want = await protectedRecords(api, source);
  for (const [p, sha] of Object.entries(want)) {
    const b = await api.get(`/repos/${api.repo}/contents/${encodeURI(p)}?ref=${encodeURIComponent(ref)}`);
    if (!b || b.sha !== sha) return false;
  }
  return true;
}

// ---------- repository queries ----------
export async function treeOf(api, ref) {
  const c = await api.get(`/repos/${api.repo}/commits/${encodeURIComponent(ref)}`);
  if (!c) throw new Error(`ref not found: ${ref}`);
  return { sha: c.sha, tree: c.commit.tree.sha, parents: c.parents.map((p) => p.sha), message: c.commit.message, date: c.commit.committer.date };
}
// Complete list of paths whose content differs between two commits (recursive trees; the compare API truncates
// file lists at 300). Fail-closed when GitHub truncates a tree.
export async function diffPaths(api, refA, refB) {
  const flat = async (ref) => {
    const t = await treeOf(api, ref);
    const r = await api.get(`/repos/${api.repo}/git/trees/${t.tree}?recursive=1`);
    if (!r || r.truncated) throw new Error(`tree of ${ref} unavailable or truncated`);
    return new Map(r.tree.filter((e) => e.type === "blob").map((e) => [e.path, e.sha]));
  };
  const [a, b] = await Promise.all([flat(refA), flat(refB)]);
  const out = [];
  for (const [p, s] of b) if (a.get(p) !== s) out.push(p);
  for (const p of a.keys()) if (!b.has(p)) out.push(p);
  out.sort();
  out.blobsB = b; // blob SHA of each path in refB (for content-pinned exceptions)
  return out;
}
// Owner-approved, expiring, CONTENT-PINNED exceptions for runtime paths promoted to main but not yet released
// (gate-config.json "acceptedUnreleased": [{ path, blob, reason, until, approvedBy, approvedAt }]). An entry
// applies only while main's blob at that path equals `blob`; any other content is flagged again (#138 K3).
export function acceptedUnreleased(p, cfg, now = Date.now(), blob = null) {
  return (cfg.acceptedUnreleased || []).some((e) => e.path === p && e.reason && e.approvedBy && e.approvedAt &&
    /^[0-9a-f]{40}$/.test(String(e.blob)) && e.blob === blob && Date.parse(`${e.until}T23:59:59Z`) >= now);
}

// Invariant (#138 K2): only branch-lifecycle.yml (base-branch code) may hold statuses/checks write; every other
// workflow must declare top-level permissions (no repository-default token rights) and never request those
// scopes or write-all. branch-lifecycle.yml itself must never check out or install PR code (#138 M3).
export function workflowViolations(name, text) {
  const v = []; const t = String(text || "");
  if (name === "branch-lifecycle.yml") {
    if (/github\.event\.pull_request\.head|github\.head_ref/.test(t)) v.push(`${name}: references the PR head (branch-controlled code) in the workflow`);
    if (/\bnpm (install|ci)\b|\byarn\b|\bpnpm\b/.test(t)) v.push(`${name}: installs packages`);
    if (/^\s*pull_request(_review)?\s*:/m.test(t)) v.push(`${name}: pull_request/pull_request_review triggers run branch-controlled workflow code`);
    if (/uses:\s*[^@\s]+@(?![0-9a-f]{40}\b)/.test(t)) v.push(`${name}: actions must be pinned to full commit SHAs`);
    return v;
  }
  // #138 R2-1: the required signal is the Actions check run named `master-gate`; no other workflow may produce a
  // job whose id or name contains it (case-insensitive, any spelling with - _ or space; expressions included).
  if (/master[\s_-]*gate/i.test(t)) v.push(`${name}: mentions a "master-gate" job id or name (only branch-lifecycle.yml may)`);
  if (!/^permissions\s*:/m.test(t)) v.push(`${name}: no top-level permissions block (repository-default token rights)`);
  if (/\bstatuses\s*:\s*write\b|\bchecks\s*:\s*write\b|\bwrite-all\b/.test(t)) v.push(`${name}: requests statuses/checks write or write-all (only branch-lifecycle.yml may)`);
  return v;
}
export async function isAncestor(api, ancestor, descendant) {
  if (ancestor === descendant) return true;
  const c = await api.get(`/repos/${api.repo}/compare/${ancestor}...${descendant}`);
  return !!c && (c.status === "ahead" || c.status === "identical");
}

// PRs whose merge commits sit on master's first-parent chain ahead of main (fail-closed when one is not a PR merge).
export async function masterOnlyMerges(api) {
  const cmp = await api.get(`/repos/${api.repo}/compare/main...master`);
  if (!cmp) throw new Error("compare main...master failed");
  if (cmp.ahead_by > 250 || cmp.commits.length < cmp.ahead_by) throw new Error(`master is ${cmp.ahead_by} commits ahead of main; too many to attribute (limit 250)`);
  const bySha = new Map(cmp.commits.map((c) => [c.sha, c]));
  const out = []; let sha = (await treeOf(api, "master")).sha;
  while (bySha.has(sha)) {
    const c = bySha.get(sha);
    const prs = (await api.get(`/repos/${api.repo}/commits/${sha}/pulls`)) || [];
    const pr = prs.find((p) => p.base && p.base.ref === "master" && p.merge_commit_sha === sha && p.merged_at);
    out.push({ sha, date: c.commit.committer.date, pr: pr ? { number: pr.number, headRef: pr.head.ref, headSha: pr.head.sha, mergedAt: pr.merged_at } : null });
    sha = c.parents[0] && c.parents[0].sha;
  }
  return { aheadBy: cmp.ahead_by, merges: out };
}

// Class of an already merged PR (for exclusivity and parity): R / S by shape, C by its head trailers.
export async function mergedPrClass(api, pr) {
  if (!pr) return { kind: "unattributed" };
  if (parseRecordsBranch(pr.headRef)) return { kind: "R" };
  if (pr.headRef === "main") return { kind: "S" };
  const head = await treeOf(api, pr.headSha);
  const t = parseTrailers(head.message);
  // A base-sync merge (second parent on main) without candidate trailers of its own.
  if (head.parents.length === 2 && !t.candidate && await isAncestor(api, head.parents[1], "main")) return { kind: "S" };
  return t.ok ? { kind: "C", candidate: t.candidate, cls: t.cls, promotion: t.promotion } : { kind: "legacy", errors: t.errors };
}
