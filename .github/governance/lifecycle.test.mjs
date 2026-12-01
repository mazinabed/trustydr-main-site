// Offline unit tests for master-gate / branch-parity (#70 correction). Run: node --test .github/governance/lifecycle.test.mjs
// A fake GitHub API models commits, refs, PRs, reviews, issues and contents; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTrailers, ownerDecision, pathClass, classAllows, globToRegExp, parseRecordsBranch, workflowViolations } from "./lifecycle.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluate } from "./master-gate.mjs";
import { checkParity, checkClosure } from "./branch-parity.mjs";

const OWNER = 53720598, BOT = 362606205;
const CFG = { ownerId: OWNER, maxCandidateDays: 7, recordsSince: "2026-11-30", promotionRepos: ["mazinabed/doctor_functions"],
  projects: { staging: ["trustydr-healthcare-staging"], production: ["doctorapp-7e8b3"] },
  nonRuntime: ["docs/**", "qa/**", "*.md", "deploy/governance/releases/**"],
  tooling: [".github/**", "scripts/governance/**", "tool/governance/**", "deploy/governance/*.json"] };
const NOW = Date.parse("2026-12-10T00:00:00Z");
const day = (n) => new Date(NOW - n * 86400000).toISOString();

function model() {
  const m = { repo: "o/r", commits: {}, refs: {}, tags: {}, prs: {}, files: {}, reviews: {}, issues: {}, contents: {}, compareFiles: {}, pullsFor: {}, edited: {} };
  const add = (sha, parents, { tree = "t-" + sha, message = "msg", date = day(1) } = {}) => { m.commits[sha] = { sha, parents, tree, message, date }; return sha; };
  m.add = add;
  // main = M0; master = M0 (parity)
  add("M0", [], { tree: "T0", date: day(30) }); m.refs.main = "M0"; m.refs.master = "M0";
  m.issues[70] = { state: "open" }; m.issues[71] = { state: "closed" };
  return m;
}
const resolve = (m, ref) => m.refs[ref] || m.tags[ref] || (m.commits[ref] ? ref : null);
function ancestors(m, sha) { const s = new Set(); const st = [sha]; while (st.length) { const x = st.pop(); if (!x || s.has(x)) continue; s.add(x); st.push(...(m.commits[x]?.parents || [])); } return s; }
function fakeApi(m) {
  const commitObj = (sha) => { const c = m.commits[sha]; return c && { sha, parents: c.parents.map((p) => ({ sha: p })), files: (m.commitFiles || {})[sha], commit: { tree: { sha: c.tree }, message: c.message, committer: { date: c.date } } }; };
  const route = (url) => {
    const u = url.replace(/^\/repos\/o\/r/, "").replace(/[?&]per_page=100/, "");
    let x;
    if ((x = /^\/commits\/([^/?]+)\/pulls$/.exec(u))) return m.pullsFor[x[1]] || [];
    if ((x = /^\/commits\/([^/?]+)$/.exec(u))) { const s = resolve(m, decodeURIComponent(x[1])); return s ? commitObj(s) : null; }
    if ((x = /^\/compare\/([^.]+)\.\.\.(.+)$/.exec(u))) {
      const a = resolve(m, x[1]), b = resolve(m, x[2]); if (!a || !b) return null;
      const A = ancestors(m, a), B = ancestors(m, b);
      const ahead = [...B].filter((s) => !A.has(s)), behind = [...A].filter((s) => !B.has(s));
      const status = a === b ? "identical" : !behind.length ? "ahead" : !ahead.length ? "behind" : "diverged";
      return { status, ahead_by: ahead.length, behind_by: behind.length, commits: ahead.map(commitObj), files: (m.compareFiles[`${x[1]}...${x[2]}`] || []).map((f) => ({ filename: f })) };
    }
    if ((x = /^\/git\/ref\/heads\/(.+)$/.exec(u))) return m.refs[x[1]] ? { object: { sha: m.refs[x[1]] } } : null;
    if ((x = /^\/git\/trees\/([^?]+)\?recursive=1$/.exec(u))) return { truncated: !!(m.truncated || {})[x[1]], tree: Object.entries((m.treesContent || {})[x[1]] || {}).map(([path, sha]) => ({ path, sha, type: "blob" })) };
    if ((x = /^\/pulls\/(\d+)\/files$/.exec(u))) return m.files[x[1]] || [];
    if ((x = /^\/pulls\/(\d+)\/reviews$/.exec(u))) return m.reviews[x[1]] || [];
    if ((x = /^\/pulls\/(\d+)$/.exec(u))) return m.prs[x[1]] || null;
    if ((x = /^\/issues\/(\d+)$/.exec(u))) return m.issues[x[1]] || null;
    if ((x = /^\/contents\/(.+)\?ref=(.+)$/.exec(u))) { const k = `${decodeURIComponent(x[2])}:${decodeURI(x[1])}`; return m.contents[k] ?? null; }
    if ((x = /^\/git\/matching-refs\/(.+)$/.exec(u))) {
      const p = x[1]; const out = [];
      if (p.startsWith("heads/")) for (const [n, s] of Object.entries(m.refs)) if (`heads/${n}`.startsWith(p)) out.push({ ref: `refs/heads/${n}`, object: { sha: s, type: "commit" } });
      if (p.startsWith("tags/")) for (const [n, s] of Object.entries(m.tags)) if (`tags/${n}`.startsWith(p)) out.push({ ref: `refs/tags/${n}`, object: { sha: s, type: "commit" } });
      return out;
    }
    if (/^\/issues\?/.test(u)) return [];
    throw new Error("unrouted " + url);
  };
  return { repo: "o/r", posts: [],
    async get(url) { return route(url); }, async getAll(url) { return route(url) || []; },
    async post(url, body) { this.posts.push({ url, body }); return {}; }, async patch() { return {}; },
    async graphql(_q, v) { return { repository: { pullRequest: { lastEditedAt: m.edited[v.p] || null } } }; } };
}
const TR = (cand = "GOV70C", cls = "tooling", prom = "#70") => `feat: x\n\nbody text\n\nCandidate: ${cand}\nClass: ${cls}\nPromotion: ${prom}\nCo-Authored-By: someone`;
function candidatePr(m, { n = 5, head = "H1", files = ["scripts/governance/x.mjs"], msg = TR(), approve = true, approvedSha, approvedAt = day(0.5) } = {}) {
  m.add(head, [m.refs.master], { message: msg });
  m.prs[n] = { number: n, state: "open", base: { ref: "master" }, head: { ref: "feat/x", sha: head, repo: { full_name: "o/r" } }, mergeable: true, merge_commit_sha: "MC" + n };
  m.files[n] = files.map((f) => ({ filename: f, status: "modified" }));
  m.reviews[n] = approve ? [{ user: { id: OWNER }, state: "APPROVED", commit_id: approvedSha || head, submitted_at: approvedAt }] : [];
  return n;
}
const run = (m, n, sha) => evaluate({ api: fakeApi(m), cfg: CFG, prNumber: n, evalSha: sha ?? m.prs[n].head.sha });

// ---------- pure helpers ----------
test("trailers: valid block parsed", () => { const t = parseTrailers(TR()); assert.equal(t.ok, true); assert.equal(t.candidate, "GOV70C"); assert.deepEqual(t.promotion, { repo: null, number: 70 }); });
test("trailers: missing / duplicate / ambiguous / invalid fail", () => {
  assert.equal(parseTrailers("x\n\nCandidate: A1x\nClass: tooling").ok, false);
  assert.equal(parseTrailers(TR() + "\nCandidate: OTHER").ok, false);
  assert.equal(parseTrailers("Candidate: ZZZ\n\n" + TR()).ok, false);
  assert.equal(parseTrailers(TR("GOV70C", "runtime")).ok, false);
  assert.equal(parseTrailers(TR("GOV70C", "tooling", "70")).ok, false);
  assert.equal(parseTrailers(TR().replace("Class:", "class:")).ok, false);
  assert.equal(parseTrailers("x\n\nCandidate: A1x\nClass: tooling\nPromotion: mazinabed/doctor_functions#70").ok, true);
});
test("owner decision: latest decisive review by numeric id", () => {
  const r = [{ user: { id: OWNER }, state: "APPROVED", submitted_at: day(2) }, { user: { id: OWNER }, state: "COMMENTED", submitted_at: day(1) }];
  assert.equal(ownerDecision(r, OWNER).state, "APPROVED");
  assert.equal(ownerDecision([...r, { user: { id: OWNER }, state: "CHANGES_REQUESTED", submitted_at: day(0.5) }], OWNER).state, "CHANGES_REQUESTED");
  assert.equal(ownerDecision([{ user: { id: BOT, login: "mazinabed" }, state: "APPROVED", submitted_at: day(1) }], OWNER), null);
});
test("path classes: allow-list, runtime by default", () => {
  for (const p of ["docs/a.md", "qa/functional/x.mjs", "README.md", "deploy/governance/releases/staging/x.json"]) assert.equal(pathClass(p, CFG), "non-runtime", p);
  for (const p of [".github/workflows/ci.yml", "scripts/governance/deploy.mjs", "deploy/governance/hosting.json"]) assert.equal(pathClass(p, CFG), "tooling", p);
  for (const p of [".env", ".env.doctorapp-7e8b3", "firebase.json", ".firebaserc", "firestore.rules", "storage.rules", "firestore.indexes.json", "functions/package.json", "functions/src/a.js", "lib/main.dart", "functions/README.md"]) assert.equal(pathClass(p, CFG), "application", p);
  assert.equal(classAllows("non-runtime", ["docs/a.md", "firebase.json"], CFG).ok, false);
  assert.equal(globToRegExp("docs/**").test("docs/a/b.md"), true);
  assert.deepEqual(parseRecordsBranch("release-records/staging/2026-11-30.16"), { env: "staging", id: "2026-11-30.16", sync: false, source: "release-records/staging/2026-11-30.16" });
  assert.deepEqual(parseRecordsBranch("release-records-sync/staging/2026-11-30.16"), { env: "staging", id: "2026-11-30.16", sync: true, source: "release-records/staging/2026-11-30.16" });
  assert.equal(parseRecordsBranch("records/staging/2026-11-30.16"), null);
});

// ---------- class C ----------
test("C: owner-approved tooling candidate passes (master = main)", async () => { const m = model(); const n = candidatePr(m, {}); const r = await run(m, n); assert.equal(r.pass, true, r.reason); });
test("AT-1: no owner approval fails", async () => { const m = model(); const n = candidatePr(m, { approve: false }); assert.equal((await run(m, n)).pass, false); });
test("AT-1: approval by the bot (or a login lookalike) does not count", async () => { const m = model(); const n = candidatePr(m, { approve: false }); m.reviews[n] = [{ user: { id: BOT, login: "mazinabed" }, state: "APPROVED", commit_id: "H1", submitted_at: day(0.5) }]; assert.equal((await run(m, n)).pass, false); });
test("AT-2: approval of an older commit fails after a new push", async () => { const m = model(); const n = candidatePr(m, { approvedSha: "OLD" }); const r = await run(m, n); assert.equal(r.pass, false); assert.match(r.reason, /approved/); });
test("AT-2: a later CHANGES_REQUESTED or DISMISSED cancels the approval", async () => {
  for (const st of ["CHANGES_REQUESTED", "DISMISSED"]) { const m = model(); const n = candidatePr(m, {}); m.reviews[n].push({ user: { id: OWNER }, state: st, commit_id: "H1", submitted_at: day(0.1) }); assert.equal((await run(m, n)).pass, false, st); }
});
test("re-run safety: an evaluation SHA that is not the current head fails", async () => { const m = model(); const n = candidatePr(m, {}); const r = await run(m, n, "H0"); assert.equal(r.pass, false); assert.match(r.reason, /stale/); });
test("AT-13: PR body edited after (or at) the approval fails; edited before passes", async () => {
  const m = model(); const n = candidatePr(m, { approvedAt: "2026-12-09T10:00:00Z" });
  m.edited[n] = "2026-12-09T10:00:01Z"; assert.equal((await run(m, n)).pass, false);
  m.edited[n] = "2026-12-09T10:00:00Z"; assert.equal((await run(m, n)).pass, false, "tie fails");
  m.edited[n] = "2026-12-09T09:59:59Z"; assert.equal((await run(m, n)).pass, true);
});
test("AT-22: missing / invalid trailers and a closed or missing promotion issue fail", async () => {
  let m = model(); let n = candidatePr(m, { msg: "feat: no trailers" }); assert.equal((await run(m, n)).pass, false);
  m = model(); n = candidatePr(m, { msg: TR("GOV70C", "tooling", "#71") }); assert.equal((await run(m, n)).pass, false, "closed issue");
  m = model(); n = candidatePr(m, { msg: TR("GOV70C", "tooling", "#999") }); assert.equal((await run(m, n)).pass, false, "missing issue");
});
test("AT-4: non-runtime / tooling class touching runtime paths fails", async () => {
  for (const f of [".env", "firebase.json", "firestore.rules", "functions/package.json", "lib/main.dart"]) {
    const m = model(); const n = candidatePr(m, { files: ["docs/a.md", f], msg: TR("GOV70C", "non-runtime") }); assert.equal((await run(m, n)).pass, false, f);
    const m2 = model(); const n2 = candidatePr(m2, { files: [f], msg: TR("GOV70C", "tooling") }); assert.equal((await run(m2, n2)).pass, false, f);
  }
  const m = model(); const n = candidatePr(m, { files: ["lib/main.dart"], msg: TR("APP1", "application") }); assert.equal((await run(m, n)).pass, true);
});
test("AT-4: a renamed file is judged by its old path too", async () => {
  const m = model(); const n = candidatePr(m, { files: [], msg: TR("GOV70C", "non-runtime") }); m.files[n] = [{ filename: "docs/moved.js", previous_filename: "functions/src/a.js", status: "renamed" }];
  assert.equal((await run(m, n)).pass, false);
});

// exclusivity
function mergeOnMaster(m, { sha, pr, headRef, msg, date = day(1) }) {
  const head = "h-" + sha; m.add(head, [m.refs.master], { message: msg, date });
  m.add(sha, [m.refs.master, head], { date, tree: "T-" + sha }); m.refs.master = sha;
  m.pullsFor[sha] = [{ number: pr, base: { ref: "master" }, merge_commit_sha: sha, merged_at: date, head: { ref: headRef, sha: head } }];
}
test("AT-3: a different candidate while another is unpromoted on master fails; the same candidate passes", async () => {
  const m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA", "tooling") });
  let n = candidatePr(m, { msg: TR("CANDB", "tooling") }); let r = await run(m, n); assert.equal(r.pass, false); assert.match(r.reason, /CANDA is active/);
  const m2 = model(); mergeOnMaster(m2, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA", "tooling") });
  n = candidatePr(m2, { msg: TR("CANDA", "tooling") }); r = await run(m2, n); assert.equal(r.pass, true, r.reason);
});
test("exclusivity: legacy (untrailered) or unattributed master content blocks every candidate", async () => {
  const m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "docs/x", msg: "docs only" });
  assert.equal((await run(m, candidatePr(m, {}))).pass, false);
  const m2 = model(); m2.add("D1", [m2.refs.master]); m2.refs.master = "D1"; // direct push, no PR
  assert.equal((await run(m2, candidatePr(m2, {}))).pass, false);
});
test("exclusivity: R and S merges on master are ignored", async () => {
  const m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "release-records/staging/2026-11-30.16", msg: "records" });
  assert.equal((await run(m, candidatePr(m, {}))).pass, true);
});
test("AT-20: hotfix during an active candidate: blocked unless it joins the candidate (owner-approved) or after restore", async () => {
  const m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA", "application") });
  assert.equal((await run(m, candidatePr(m, { msg: TR("HOTFIX1", "application"), files: ["functions/src/a.js"] }))).pass, false);
  const m2 = model(); mergeOnMaster(m2, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA", "application") });
  assert.equal((await run(m2, candidatePr(m2, { msg: TR("CANDA", "application"), files: ["functions/src/a.js"] }))).pass, true);
});
test("AT-14/15: workflow changes only as an owner-approved class C", async () => {
  let m = model(); let n = candidatePr(m, { files: [".github/workflows/ci.yml"], approve: false }); assert.equal((await run(m, n)).pass, false);
  m = model(); n = candidatePr(m, { files: [".github/workflows/other.yml"], msg: TR("GOV70C", "tooling") });
  m.contents["H1:.github/workflows/other.yml"] = { content: Buffer.from("on: push\npermissions:\n  contents: read\njobs: {}\n").toString("base64") };
  assert.equal((await run(m, n)).pass, true, "owner-approved (and invariant-respecting) is the only path");
});

// ---------- class R ----------
function recordsPr(m, { n = 9, env = "staging", id = "2026-11-30.16", files, parent, json } = {}) {
  const p = parent ?? m.refs.master; m.add("R1", [p]);
  const fs_ = files ?? [`deploy/governance/releases/${env}/${id}.functions.json`, `deploy/governance/releases/${env}/${id}.staging-release.json`];
  m.prs[n] = { number: n, state: "open", base: { ref: "master" }, head: { ref: `release-records/${env}/${id}`, sha: "R1", repo: { full_name: "o/r" } }, mergeable: true, merge_commit_sha: "RM" };
  m.files[n] = fs_.map((f) => (typeof f === "string" ? { filename: f, status: "added" } : f));
  for (const f of m.files[n]) m.contents[`R1:${f.filename}`] = { content: Buffer.from(JSON.stringify(json ?? { releaseId: id, release_id: id, environment: env, project: "trustydr-healthcare-staging", repository: "r", commit: p })).toString("base64") };
  return n;
}
test("AT-5: class R records-only from a protected release-records branch passes without owner approval", async () => { const m = model(); const r = await run(m, recordsPr(m, {})); assert.equal(r.pass, true, r.reason); });
test("AT-5: unprotected records/staging/* head, or an extra file, fails", async () => {
  let m = model(); let n = recordsPr(m, {}); m.prs[n].head.ref = "records/staging/2026-11-30.16"; assert.equal((await run(m, n)).pass, false);
  m = model(); n = recordsPr(m, { files: ["deploy/governance/releases/staging/2026-11-30.16.functions.json", "functions/src/a.js"] }); assert.equal((await run(m, n)).pass, false);
});
test("AT-17: class R modifying a record, a wrong id, environment, repository or project fails", async () => {
  let m = model(); let n = recordsPr(m, { files: [{ filename: "deploy/governance/releases/staging/2026-11-30.16.functions.json", status: "modified" }] }); assert.equal((await run(m, n)).pass, false);
  for (const bad of [{ releaseId: "2026-11-30.99" }, { environment: "production" }, { repository: "other" }, { project: "doctorapp-7e8b3" }]) {
    m = model(); n = recordsPr(m, { json: { releaseId: "2026-11-30.16", environment: "staging", project: "trustydr-healthcare-staging", repository: "r", ...bad } }); assert.equal((await run(m, n)).pass, false, JSON.stringify(bad));
  }
});
test("class R: parent off master and not the record's source commit fails", async () => {
  const m = model(); m.add("ELSE", []); const n = recordsPr(m, { parent: "ELSE", json: { releaseId: "2026-11-30.16", environment: "staging", commit: "M0" } }); assert.equal((await run(m, n)).pass, false);
});

// ---------- class S ----------
function syncPr(m, { n = 11, headRef = "main", neutral = true } = {}) {
  m.add("MP", [m.refs.main, "F"], { tree: "TP" }); m.add("F", [m.refs.master]); m.refs.main = "MP";
  const head = headRef === "main" ? "MP" : (m.add("SY", [m.refs.master, "MP"]), "SY");
  m.add("SM", [m.refs.master, head], { tree: neutral ? m.commits[m.refs.master].tree : "CHANGED" });
  m.prs[n] = { number: n, state: "open", base: { ref: "master" }, head: { ref: headRef, sha: head, repo: { full_name: "o/r" } }, mergeable: true, merge_commit_sha: "SM" };
  m.files[n] = []; return n;
}
test("AT-6: tree-neutral base sync from main passes; content-changing fails", async () => {
  let m = model(); assert.equal((await run(m, syncPr(m, {}))).pass, true);
  m = model(); assert.equal((await run(m, syncPr(m, { neutral: false }))).pass, false);
  m = model(); assert.equal((await run(m, syncPr(m, { headRef: "sync/main-into-master" }))).pass, true, "merge of main into master");
});
test("AT-18: a tree-neutral PR from an arbitrary head is not class S", async () => {
  const m = model(); m.add("Z", [m.refs.master]);
  m.prs[12] = { number: 12, state: "open", base: { ref: "master" }, head: { ref: "feat/noop", sha: "Z", repo: { full_name: "o/r" } }, mergeable: true, merge_commit_sha: "ZM" };
  m.add("ZM", [m.refs.master, "Z"], { tree: m.commits[m.refs.master].tree }); m.files[12] = [];
  assert.equal((await run(m, 12)).pass, false);
});
test("fork PRs and non-master bases fail", async () => {
  const m = model(); const n = candidatePr(m, {}); m.prs[n].head.repo = { full_name: "evil/r" }; assert.equal((await run(m, n)).pass, false);
  const m2 = model(); const n2 = candidatePr(m2, {}); m2.prs[n2].base.ref = "main"; assert.equal((await run(m2, n2)).pass, false);
});

// ---------- parity and closure ----------
const P = (m) => checkParity({ api: fakeApi(m), cfg: CFG, now: NOW });
test("AT-9: parity passes on a repository in parity", async () => { const m = model(); const r = await P(m); assert.deepEqual(r.violations, []); assert.equal(r.parity, true); });
test("AT-9/19: unpromoted candidate older than the maximum age is flagged; younger is reported only", async () => {
  let m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA", "tooling"), date: day(8) });
  assert.match((await P(m)).violations.join(), /older than 7 days/);
  m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA", "tooling"), date: day(2) });
  const r = await P(m); assert.deepEqual(r.violations, []); assert.equal(r.parity, false);
});
test("AT-9: legacy content, a closed promotion issue and two candidates are flagged", async () => {
  let m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "docs/x", msg: "docs" }); assert.match((await P(m)).violations.join(), /unattributed/);
  m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA", "tooling", "#71") }); assert.match((await P(m)).violations.join(), /not open/);
  m = model(); mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA") }); mergeOnMaster(m, { sha: "X2", pr: 4, headRef: "feat/b", msg: TR("CANDB") }); assert.match((await P(m)).violations.join(), /more than one candidate/);
});
test("AT-9: an unmerged release-records branch is flagged", async () => {
  const m = model(); m.add("RB", ["M0"]); m.refs["release-records/staging/2026-11-30.16"] = "RB"; assert.match((await P(m)).violations.join(), /not merged into master/);
});
test("AT-9/10: a production tag without records on main is flagged; closure OPEN then CLOSED", async () => {
  const m = model(); m.tags["release/production/2026-11-30.1"] = "M0"; m.contents["main:deploy/governance/releases/production"] = []; m.contents["master:deploy/governance/releases/production"] = [{ name: "2026-11-30.1.production-release.json" }];
  assert.match((await P(m)).violations.join(), /records are not on main/);
  let c = await checkClosure({ api: fakeApi(m), releaseId: "2026-11-30.1" }); assert.equal(c.closed, false);
  m.contents["main:deploy/governance/releases/production"] = [{ name: "2026-11-30.1.production-release.json" }];
  c = await checkClosure({ api: fakeApi(m), releaseId: "2026-11-30.1" }); assert.equal(c.closed, true, c.violations.join());
  assert.deepEqual((await P(m)).violations, []);
});
test("closure: parity required", async () => {
  const m = model(); m.tags["release/production/2026-11-30.1"] = "M0"; for (const r of ["main", "master"]) m.contents[`${r}:deploy/governance/releases/production`] = [{ name: "2026-11-30.1.x.json" }];
  mergeOnMaster(m, { sha: "X1", pr: 3, headRef: "feat/a", msg: TR("CANDA") });
  const c = await checkClosure({ api: fakeApi(m), releaseId: "2026-11-30.1" }); assert.equal(c.closed, false); assert.match(c.violations.join(), /parity/);
});
test("parity: promoted runtime content not released within the maximum age is flagged", async () => {
  const m = model(); m.tags["release/production/2026-11-29.1"] = "M0"; m.add("MR", ["M0"], { date: day(9) }); m.refs.main = "MR"; m.refs.master = "MR";
  m.treesContent = { T0: { "functions/src/a.js": "b1", "docs/x.md": "d1" }, "t-MR": { "functions/src/a.js": "b2", "docs/x.md": "d2" } }; m.contents["main:deploy/governance/releases/production"] = [];
  assert.match((await P(m)).violations.join(), /not released/);
});
const B1 = "1".repeat(40), B2 = "2".repeat(40), B3 = "3".repeat(40);
const EXC = (over = {}) => ({ path: "functions/package.json", blob: B2, reason: "deploy guard; ships with the next functions release", until: "2026-12-31", approvedBy: "mazinabed", approvedAt: "2026-12-01", ...over });
const mkExc = (mainBlob = B2) => { const m = model(); m.tags["release/production/2026-11-29.1"] = "M0"; m.add("MR", ["M0"], { date: day(9) }); m.refs.main = "MR"; m.refs.master = "MR";
  m.treesContent = { T0: { "functions/package.json": B1 }, "t-MR": { "functions/package.json": mainBlob } }; m.contents["main:deploy/governance/releases/production"] = []; return m; };
test("parity: a content-pinned owner exception (blob, reason, approval, future expiry) suppresses that exact content", async () => {
  assert.deepEqual((await checkParity({ api: fakeApi(mkExc()), cfg: { ...CFG, acceptedUnreleased: [EXC()] }, now: NOW })).violations, []);
});
test("AT-26: an excepted path whose content changed on main is flagged again; expired / reasonless / unapproved / unpinned entries never apply", async () => {
  assert.match((await checkParity({ api: fakeApi(mkExc(B3)), cfg: { ...CFG, acceptedUnreleased: [EXC()] }, now: NOW })).violations.join(), /not released/);
  for (const bad of [{ until: "2026-12-01" }, { reason: "" }, { approvedBy: "" }, { approvedAt: "" }, { blob: undefined }, { blob: "abc" }]) {
    assert.match((await checkParity({ api: fakeApi(mkExc()), cfg: { ...CFG, acceptedUnreleased: [EXC(bad)] }, now: NOW })).violations.join(), /not released/, JSON.stringify(bad));
  }
});
test("parity: a truncated tree fails closed (no silent partial diff)", async () => {
  const m = model(); m.tags["release/production/2026-11-29.1"] = "M0"; m.add("MR", ["M0"]); m.refs.main = "MR"; m.refs.master = "MR"; m.truncated = { "t-MR": true }; m.contents["main:deploy/governance/releases/production"] = [];
  await assert.rejects(checkParity({ api: fakeApi(m), cfg: CFG, now: NOW }), /truncated/);
});

test("single-branch (website): only release accountability applies; master is never read", async () => {
  const site = { ...CFG, singleBranch: true, recordsSince: null };
  const m = model(); delete m.refs.master; m.tags["release/production/2026-11-15.3"] = "M0"; m.add("S1", ["M0"], { date: day(9) }); m.refs.main = "S1";
  m.treesContent = { T0: { ".firebaserc": "a".repeat(40), "index.html": "h1" }, "t-S1": { ".firebaserc": "b".repeat(40), "index.html": "h1", ".github/CODEOWNERS": "c" } };
  let r = await checkParity({ api: fakeApi(m), cfg: site, now: NOW });
  assert.match(r.violations.join(), /not released/); assert.match(r.violations.join(), /firebaserc/);
  r = await checkParity({ api: fakeApi(m), cfg: { ...site, acceptedUnreleased: [{ path: ".firebaserc", blob: "b".repeat(40), reason: "fail-closed default project", until: "2026-12-31", approvedBy: "mazinabed", approvedAt: "2026-12-01" }] }, now: NOW });
  assert.deepEqual(r.violations, []);
  assert.equal((await checkClosure({ api: fakeApi(m), releaseId: "2026-11-15.3", cfg: site })).closed, true);
});

// ---------- #138 code review: K2 workflow invariant, M1 promotion allow-list, M3 workflow self-check ----------
const WF_OK = "name: ci\non:\n  push:\npermissions:\n  contents: read\njobs: {}\n";
test("AT-25: workflow invariant: statuses/checks write or write-all or no top-level permissions are flagged outside branch-lifecycle.yml", () => {
  assert.deepEqual(workflowViolations("ci.yml", WF_OK), []);
  assert.equal(workflowViolations("ci.yml", WF_OK + "    permissions:\n      statuses: write\n").length, 1);
  assert.equal(workflowViolations("x.yml", WF_OK.replace("contents: read", "checks: write")).length, 1);
  assert.equal(workflowViolations("x.yml", "on: push\npermissions: write-all\n").length, 1);
  assert.equal(workflowViolations("x.yml", "on: push\njobs: {}\n").length, 1, "no permissions block");
  assert.ok(workflowViolations("branch-lifecycle.yml", "on:\n  pull_request:\n").length >= 1);
  assert.ok(workflowViolations("branch-lifecycle.yml", "steps:\n  - uses: actions/checkout@v4\n").length >= 1, "tag-pinned action");
  assert.ok(workflowViolations("branch-lifecycle.yml", "run: npm ci\n").length >= 1);
  assert.ok(workflowViolations("branch-lifecycle.yml", "ref: ${{ github.event.pull_request.head.sha }}\n").length >= 1);
});
test("AT-25: the gate refuses an owner-approved PR adding a workflow with statuses: write", async () => {
  const m = model(); const n = candidatePr(m, { files: [".github/workflows/spoof.yml"], msg: TR("GOV70C", "tooling") });
  m.files[n][0].status = "added";
  m.contents["H1:.github/workflows/spoof.yml"] = { content: Buffer.from("on: push\npermissions:\n  statuses: write\n").toString("base64") };
  const r = await run(m, n); assert.equal(r.pass, false); assert.match(r.reason, /workflow invariant/);
  m.contents["H1:.github/workflows/spoof.yml"] = { content: Buffer.from(WF_OK).toString("base64") };
  assert.equal((await run(m, n)).pass, true);
});
test("AT-25: parity flags a workflow on master or main that breaks the invariant", async () => {
  const m = model(); m.contents["master:.github/workflows"] = [{ name: "ci.yml" }]; m.contents["master:.github/workflows/ci.yml"] = { content: Buffer.from("on: push\njobs: {}\n").toString("base64") };
  assert.match((await P(m)).violations.join(), /master: ci.yml: no top-level permissions/);
});
test("M1: Promotion in a repository outside the allow-list fails; the allow-listed governance repository passes", async () => {
  let m = model(); let n = candidatePr(m, { msg: TR("GOV70C", "tooling", "someone/public-repo#1") }); m.issues[1] = { state: "open" };
  assert.match((await run(m, n)).reason, /not allowed/);
  m = model(); n = candidatePr(m, { msg: TR("GOV70C", "tooling", "mazinabed/doctor_functions#70") });
  const api = fakeApi(m); const get = api.get.bind(api); api.get = async (u) => (u === "/repos/mazinabed/doctor_functions/issues/70" ? { state: "open" } : get(u));
  const r = await evaluate({ api, cfg: CFG, prNumber: n, evalSha: "H1" }); assert.equal(r.pass, true, r.reason);
});
test("M3: this repository's branch-lifecycle.yml (when present) keeps the invariant", () => {
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "workflows", "branch-lifecycle.yml");
  if (!fs.existsSync(f)) return;
  assert.deepEqual(workflowViolations("branch-lifecycle.yml", fs.readFileSync(f, "utf8")), []);
});

// ---------- live finding R-1: records sync branches (protected records branches cannot be updated behind a strict master) ----------
const RP = "deploy/governance/releases/staging/2026-11-30.16.functions.json", RQ = "deploy/governance/releases/staging/2026-11-30.16.staging-release.json";
function protectedRecordsBranch(m, blobs = { [RP]: "a".repeat(40), [RQ]: "b".repeat(40) }) {
  m.add("PR0", ["M0"]); m.refs["release-records/staging/2026-11-30.16"] = "PR0";
  m.commitFiles = { ...(m.commitFiles || {}), PR0: Object.entries(blobs).map(([filename, sha]) => ({ filename, sha, status: "added" })) };
}
function recordsSyncPr(m, files) {
  const n = recordsPr(m, { files: files.map(([f]) => f) }); m.prs[n].head.ref = "release-records-sync/staging/2026-11-30.16";
  m.files[n] = files.map(([filename, sha]) => ({ filename, sha, status: "added" })); return n;
}
test("records sync branch: byte-identical to the protected branch passes", async () => {
  const m = model(); protectedRecordsBranch(m); const r = await run(m, recordsSyncPr(m, [[RP, "a".repeat(40)], [RQ, "b".repeat(40)]]));
  assert.equal(r.pass, true, r.reason); assert.match(r.reason, /byte-identical/);
});
test("records sync branch: changed content, a missing or extra file, or no protected source fails", async () => {
  let m = model(); protectedRecordsBranch(m); assert.equal((await run(m, recordsSyncPr(m, [[RP, "c".repeat(40)], [RQ, "b".repeat(40)]]))).pass, false, "changed blob");
  m = model(); protectedRecordsBranch(m); assert.equal((await run(m, recordsSyncPr(m, [[RP, "a".repeat(40)]]))).pass, false, "missing file");
  m = model(); protectedRecordsBranch(m, { [RP]: "a".repeat(40) }); assert.equal((await run(m, recordsSyncPr(m, [[RP, "a".repeat(40)], [RQ, "b".repeat(40)]]))).pass, false, "extra file");
  m = model(); assert.match((await run(m, recordsSyncPr(m, [[RP, "a".repeat(40)]]))).reason, /not found/, "no protected source");
});
test("parity: a protected records branch whose records are on master byte-identically (via sync) counts as merged; different content does not", async () => {
  const m = model(); protectedRecordsBranch(m);
  m.contents["master:" + RP] = { sha: "a".repeat(40) }; m.contents["master:" + RQ] = { sha: "b".repeat(40) };
  assert.doesNotMatch((await P(m)).violations.join(), /not merged/);
  m.contents["master:" + RQ] = { sha: "d".repeat(40) };
  assert.match((await P(m)).violations.join(), /not merged into master/);
});

// ---------- #138 R2-1: no other workflow may produce a check run named master-gate ----------
test("R2-1: any workflow other than branch-lifecycle.yml that names a job master-gate (any spelling) is flagged", () => {
  const base = "on: pull_request\npermissions:\n  contents: read\njobs:\n";
  for (const j of ["  master-gate:\n    runs-on: ubuntu-latest\n", "  x:\n    name: master-gate\n", "  x:\n    name: Master Gate\n", "  x:\n    name: ${{ 'master_gate' }}\n", "  MASTER-GATE-2:\n"])
    assert.ok(workflowViolations("ci.yml", base + j).some((x) => /master-gate/.test(x)), j);
  assert.deepEqual(workflowViolations("ci.yml", base + "  tests:\n    runs-on: ubuntu-latest\n"), []);
});
test("R2-1: the gate refuses an owner-approved PR whose workflow adds a master-gate job", async () => {
  const m = model(); const n = candidatePr(m, { files: [".github/workflows/ci.yml"], msg: TR("GOV70C", "tooling") });
  m.contents["H1:.github/workflows/ci.yml"] = { content: Buffer.from("on: pull_request\npermissions:\n  contents: read\njobs:\n  master-gate:\n    runs-on: ubuntu-latest\n").toString("base64") };
  const r = await run(m, n); assert.equal(r.pass, false); assert.match(r.reason, /master-gate/);
});

// ---------- live finding S2 (AT-10): verify-closure must accept records present byte-identically (same rule as P2) ----------
test("verify-closure: production records merged via a duplicate/sync branch (byte-identical, not an ancestor) count as merged; different content does not", async () => {
  const P1 = "deploy/governance/releases/production/2026-11-30.1.production-release.json";
  const mk = (masterBlob) => { const m = model(); m.tags["release/production/2026-11-30.1"] = "M0";
    for (const r of ["main", "master"]) m.contents[`${r}:deploy/governance/releases/production`] = [{ name: "2026-11-30.1.production-release.json" }];
    m.add("PB", ["M0"]); m.refs["release-records/production/2026-11-30.1"] = "PB"; m.commitFiles = { PB: [{ filename: P1, sha: "e".repeat(40), status: "added" }] };
    m.contents["master:" + P1] = { sha: masterBlob }; return m; };
  let c = await checkClosure({ api: fakeApi(mk("e".repeat(40))), releaseId: "2026-11-30.1" }); assert.equal(c.closed, true, c.violations.join());
  c = await checkClosure({ api: fakeApi(mk("f".repeat(40))), releaseId: "2026-11-30.1" }); assert.equal(c.closed, false); assert.match(c.violations.join(), /not merged/);
});
