#!/usr/bin/env node
// branch-parity: divergence detection and release-closure verification (#70 correction, GOV70C).
// Supports the master-gate (which is the control); runs on push to master/main, daily from main, and on demand.
//   Parity mode:  violations fail the job and are written to one tracking issue "Branch parity: <repo>",
//                 which is closed again when master and main are back in parity with nothing outstanding.
//   Closure mode (RELEASE_ID set): §7.8 for one production release: tag on main, records on main and master,
//                 no unmerged records branch, master tree = main tree. Prints "Release <id>: CLOSED" or "OPEN".
import fs from "node:fs";
import { githubApi, loadConfig, parseRecordsBranch, pathClass, treeOf, isAncestor, masterOnlyMerges, mergedPrClass, diffPaths, acceptedUnreleased, workflowViolations, recordsPresentOn } from "./lifecycle.mjs";

const DAY = 86400000;
async function listDir(api, dir, ref) {
  const d = await api.get(`/repos/${api.repo}/contents/${dir}?ref=${encodeURIComponent(ref)}`);
  return Array.isArray(d) ? d.map((x) => x.name) : [];
}
async function refsUnder(api, prefix) {
  const r = (await api.get(`/repos/${api.repo}/git/matching-refs/${prefix}`)) || [];
  return r.map((x) => ({ name: x.ref.replace(/^refs\/(heads|tags)\//, ""), sha: x.object.sha, type: x.object.type }));
}
async function tagCommit(api, t) {
  if (t.type !== "tag") return t.sha;
  const o = await api.get(`/repos/${api.repo}/git/tags/${t.sha}`); return o.object.sha;
}

export async function checkParity({ api, cfg, now = Date.now() }) {
  const v = []; const info = [];
  // Single-branch repositories (named exception, e.g. trustydr-main-site): main only, owner code-owner review is the
  // authorization; only release accountability (P3/P4) applies.
  if (cfg.singleBranch) return checkReleaseAccountability({ api, cfg, now, v, info, parity: true });
  const master = await treeOf(api, "master"), main = await treeOf(api, "main");
  // P1 divergence
  if (master.tree !== main.tree) {
    const { aheadBy, merges } = await masterOnlyMerges(api);
    const kinds = [];
    for (const m of merges) kinds.push({ m, k: await mergedPrClass(api, m.pr) });
    const oldest = merges.length ? Math.min(...merges.map((m) => Date.parse(m.date))) : now;
    const ageDays = (now - oldest) / DAY;
    const cands = [...new Set(kinds.filter((x) => x.k.kind === "C").map((x) => x.k.candidate))];
    info.push(`master is ${aheadBy} commits ahead of main; candidate(s): ${cands.join(", ") || "none"}; oldest unpromoted merge ${ageDays.toFixed(1)} days`);
    for (const { m, k } of kinds) if (k.kind === "legacy" || k.kind === "unattributed") v.push(`unattributed master content: ${m.sha.slice(0, 12)}${m.pr ? ` (PR #${m.pr.number}, ${m.pr.headRef})` : ""}`);
    if (cands.length > 1) v.push(`more than one candidate on master: ${cands.join(", ")}`);
    if (ageDays > cfg.maxCandidateDays) v.push(`unpromoted master content older than ${cfg.maxCandidateDays} days (${ageDays.toFixed(1)}): promote or restore (GI-3)`);
    for (const { k } of kinds) if (k.kind === "C") {
      const iss = await api.get(`/repos/${k.promotion.repo || api.repo}/issues/${k.promotion.number}`);
      if (!iss || iss.state !== "open") v.push(`candidate ${k.candidate}: promotion issue ${k.promotion.repo || ""}#${k.promotion.number} is not open while its content is unpromoted`);
    }
  }
  // P2 records branches merged into master
  for (const b of await refsUnder(api, "heads/release-records/")) {
    if (!parseRecordsBranch(b.name)) { v.push(`unexpected branch name ${b.name}`); continue; }
    // Merged directly, or carried by a release-records-sync branch with byte-identical records.
    if (!(await isAncestor(api, b.sha, "master")) && !(await recordsPresentOn(api, b.name, "master").catch(() => false))) v.push(`records branch ${b.name} is not merged into master`);
  }
  return checkReleaseAccountability({ api, cfg, now, v, info, parity: master.tree === main.tree });
}

async function checkReleaseAccountability({ api, cfg, now, v, info, parity }) {
  // P3 production tags: on main, records on main (tags from recordsSince on; recordsSince null = no records system)
  const tags = cfg.recordsSince ? (await refsUnder(api, "tags/release/production/")).filter((t) => t.name.replace("release/production/", "") >= cfg.recordsSince) : [];
  const mainRecords = tags.length ? await listDir(api, "deploy/governance/releases/production", "main") : [];
  for (const t of tags) {
    const id = t.name.replace("release/production/", "");
    if (!(await isAncestor(api, await tagCommit(api, t), "main"))) v.push(`tag ${t.name} is not on main`);
    if (!mainRecords.some((n) => n.startsWith(`${id}.`))) v.push(`production release ${id}: records are not on main (§7.8)`);
  }
  // P4 runtime content on main vs the latest production tag
  const all = await refsUnder(api, "tags/release/production/");
  if (all.length) {
    const latest = all.map((t) => t.name).sort().pop();
    const t = all.find((x) => x.name === latest);
    const tc = await tagCommit(api, t);
    const diff = await diffPaths(api, tc, "main");
    const all_ = diff.filter((p) => pathClass(p, cfg) === "application");
    const ok = (p) => acceptedUnreleased(p, cfg, now, diff.blobsB.get(p) || null);
    const accepted = all_.filter(ok);
    const runtime = all_.filter((p) => !ok(p));
    if (accepted.length) info.push(`accepted unreleased runtime paths on main (owner exception, expiring): ${accepted.join(", ")}`);
    if (runtime.length) {
      const cmp = await api.get(`/repos/${api.repo}/compare/${tc}...main`);
      const oldest = cmp?.commits?.length ? Math.min(...cmp.commits.map((c) => Date.parse(c.commit.committer.date))) : now;
      const age = (now - oldest) / DAY;
      info.push(`main has ${runtime.length} runtime file(s) not yet in ${latest} (${age.toFixed(1)} days)`);
      if (age > cfg.maxCandidateDays) v.push(`promoted runtime content not released for ${age.toFixed(1)} days: ${runtime.slice(0, 5).join(", ")}${runtime.length > 5 ? " …" : ""}`);
    }
  }
  // P5 workflow invariant (#138 K2) on every branch that runs workflows from its own content.
  for (const ref of cfg.singleBranch ? ["main"] : ["master", "main"]) {
    const list = await api.get(`/repos/${api.repo}/contents/.github/workflows?ref=${ref}`);
    for (const f of Array.isArray(list) ? list.filter((x) => /.ya?ml$/.test(x.name)) : []) {
      const b = await api.get(`/repos/${api.repo}/contents/.github/workflows/${f.name}?ref=${ref}`);
      for (const x of workflowViolations(f.name, b ? Buffer.from(b.content, "base64").toString("utf8") : "")) v.push(`${ref}: ${x}`);
    }
  }
  return { violations: v, info, parity };
}

export async function checkClosure({ api, releaseId, cfg = {} }) {
  const v = [];
  const tag = (await refsUnder(api, `tags/release/production/${releaseId}`)).find((t) => t.name === `release/production/${releaseId}`);
  if (!tag) v.push(`tag release/production/${releaseId} not found`);
  else if (!(await isAncestor(api, await tagCommit(api, tag), "main"))) v.push("tag is not on main");
  // Single-branch repositories have no master and no records system: the tag on main is the closure condition.
  if (cfg.singleBranch) return { closed: v.length === 0, violations: v };
  for (const ref of ["main", "master"]) {
    const names = await listDir(api, "deploy/governance/releases/production", ref);
    if (!names.some((n) => n.startsWith(`${releaseId}.`))) v.push(`records not on ${ref}`);
  }
  const rb = (await refsUnder(api, `heads/release-records/production/${releaseId}`)).find((b) => b.name === `release-records/production/${releaseId}`);
  // Same rule as parity P2: merged directly, or its records present on master byte-identically (duplicate/sync branch).
  if (rb && !(await isAncestor(api, rb.sha, "master")) && !(await recordsPresentOn(api, rb.name, "master").catch(() => false))) v.push("records branch not merged into master");
  const master = await treeOf(api, "master"), main = await treeOf(api, "main");
  if (master.tree !== main.tree) v.push("master tree != main tree (parity, §3 step 10)");
  return { closed: v.length === 0, violations: v };
}

async function upsertIssue(api, title, body, open) {
  const issues = await api.getAll(`/repos/${api.repo}/issues?state=open&creator=app%2Fgithub-actions`);
  const ex = issues.find((i) => i.title === title && !i.pull_request);
  if (open && !ex) await api.post(`/repos/${api.repo}/issues`, { title, body });
  else if (open && ex) await api.patch(`/repos/${api.repo}/issues/${ex.number}`, { body });
  else if (!open && ex) { await api.post(`/repos/${api.repo}/issues/${ex.number}/comments`, { body: "Parity restored; nothing outstanding." }); await api.patch(`/repos/${api.repo}/issues/${ex.number}`, { state: "closed" }); }
}

async function main() {
  const api = githubApi({ token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY });
  const cfg = loadConfig(); const releaseId = (process.env.RELEASE_ID || "").trim();
  const sum = (s) => { console.log(s); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, s + "\n"); };
  try {
    if (releaseId) {
      if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/.test(releaseId)) throw new Error(`invalid release id ${releaseId}`);
      const r = await checkClosure({ api, releaseId, cfg });
      sum(`### Release ${releaseId}: ${r.closed ? "CLOSED" : "OPEN"}\n${r.violations.map((x) => `- ${x}`).join("\n")}`);
      process.exit(r.closed ? 0 : 1);
    }
    const r = await checkParity({ api, cfg });
    const body = `Automated by the branch-lifecycle workflow (#70 correction). Updated ${new Date().toISOString()}.\n\n**Parity:** ${r.parity ? "master tree = main tree" : "master differs from main"}\n\n${r.info.map((x) => `- ${x}`).join("\n")}\n\n**Violations:**\n${r.violations.map((x) => `- ${x}`).join("\n") || "- none"}`;
    sum(body);
    if (process.env.GITHUB_EVENT_NAME !== "pull_request_target") await upsertIssue(api, `Branch parity: ${api.repo.split("/")[1]}`, body, !r.parity || r.violations.length > 0);
    process.exit(r.violations.length ? 1 : 0);
  } catch (e) { sum(`branch-parity error (fail-closed): ${e.message}`); process.exit(1); }
}
if (process.env.TRUSTYDR_LIFECYCLE_RUN === "branch-parity") main();
