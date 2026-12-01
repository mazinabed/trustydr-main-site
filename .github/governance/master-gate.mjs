#!/usr/bin/env node
// master-gate: the required pre-merge check for every PR into master (#70 correction, GOV70C).
// Runs from the BASE branch under pull_request_target (workflow file and this script come from master); it reads
// the GitHub API only and never checks out or executes PR code. Fail-closed: any error, missing data or unknown
// shape fails. A PR passes only as one of:
//   R  release-record reconciliation (protected release-records/<env>/<id>, additions only, ids bound)
//   S  base sync (head is main, or a merge of main into master) whose merge result tree equals master's tree
//   C  authorized candidate: the owner's latest review APPROVED on the exact head SHA, trailers
//      Candidate/Class/Promotion in the head commit, PR body not edited after that approval, exclusivity,
//      and the declared class allows every changed path.
import fs from "node:fs";
import { githubApi, loadConfig, parseTrailers, ownerDecision, parseRecordsBranch, classAllows, treeOf, isAncestor, masterOnlyMerges, mergedPrClass, workflowViolations, protectedRecords } from "./lifecycle.mjs";

export async function evaluate({ api, cfg, prNumber, evalSha, log = () => {} }) {
  const fail = (reason) => ({ pass: false, reason });
  const pr = await api.get(`/repos/${api.repo}/pulls/${prNumber}`);
  if (!pr) return fail(`PR #${prNumber} not found`);
  if (pr.state !== "open") return fail("PR is not open");
  if (pr.base.ref !== "master") return fail(`base is ${pr.base.ref}, not master`);
  if (!pr.head.repo || pr.head.repo.full_name !== api.repo) return fail("PR from a fork or deleted repository");
  // Re-run safety: the run's SHA must be the PR's current head (an old run can never vouch for a newer head).
  if (pr.head.sha !== evalSha) return fail(`stale evaluation: run SHA ${evalSha.slice(0, 12)} != current head ${pr.head.sha.slice(0, 12)}`);
  const files = await api.getAll(`/repos/${api.repo}/pulls/${prNumber}/files`);
  if (files.length >= 3000) return fail("too many changed files to evaluate");
  const paths = files.map((f) => f.filename).concat(files.filter((f) => f.previous_filename).map((f) => f.previous_filename));
  const master = await treeOf(api, "master");
  log(`PR #${prNumber} head ${evalSha} (${pr.head.ref}) -> master ${master.sha}; ${files.length} files`);

  // ---- class R ----
  const rb = parseRecordsBranch(pr.head.ref);
  if (rb) {
    const prefix = `deploy/governance/releases/${rb.env}/${rb.id}.`;
    const bad = files.filter((f) => f.status !== "added" || !f.filename.startsWith(prefix) || !f.filename.endsWith(".json"));
    if (!files.length || bad.length) return fail(`class R: only added ${prefix}*.json files are allowed (offending: ${bad.map((f) => `${f.status} ${f.filename}`).join(", ") || "no files"})`);
    const head = await treeOf(api, evalSha);
    if (head.parents.length !== 1) return fail("class R: the records commit must have exactly one parent");
    if (rb.sync) {
      // Sync branch: exactly the protected branch's records, byte-identical (blob SHA), on top of master.
      let want; try { want = await protectedRecords(api, rb.source); } catch (e) { return fail(`class R (sync): ${e.message}`); }
      const got = Object.fromEntries(files.map((f) => [f.filename, f.sha]));
      const keys = [...new Set([...Object.keys(want), ...Object.keys(got)])];
      const diff = keys.filter((k) => want[k] !== got[k]);
      if (diff.length) return fail(`class R (sync): files differ from protected ${rb.source}: ${diff.join(", ")}`);
      if (!(await isAncestor(api, head.parents[0], "master"))) return fail("class R (sync): the sync commit's parent is not on master");
    }
    for (const f of files) {
      const blob = await api.get(`/repos/${api.repo}/contents/${encodeURI(f.filename)}?ref=${evalSha}`);
      let j; try { j = JSON.parse(Buffer.from(blob.content, "base64").toString("utf8")); } catch { return fail(`class R: ${f.filename} is not valid JSON`); }
      const id = j.releaseId ?? j.release_id;
      if (id !== rb.id) return fail(`class R: ${f.filename} release id ${id} != branch id ${rb.id}`);
      if (j.environment !== rb.env) return fail(`class R: ${f.filename} environment ${j.environment} != ${rb.env}`);
      const repoName = api.repo.split("/")[1];
      for (const k of ["repository", "repo"]) if (j[k] !== undefined && j[k] !== repoName) return fail(`class R: ${f.filename} ${k} ${j[k]} != ${repoName}`);
      if (j.project !== undefined && !(cfg.projects[rb.env] || []).includes(j.project)) return fail(`class R: ${f.filename} project ${j.project} is not a ${rb.env} project of this repository`);
      const src = j.commit ?? j.commit_sha;
      if (!(await isAncestor(api, head.parents[0], "master")) && head.parents[0] !== src) return fail("class R: the records commit's parent is neither on master nor the record's source commit");
    }
    return { pass: true, reason: `class R: records ${rb.env}/${rb.id} (${files.length} added files${rb.sync ? `, byte-identical to protected ${rb.source}` : ""})` };
  }

  // ---- class S ----
  const head = await treeOf(api, evalSha);
  const trailers = parseTrailers(head.message);
  const syncShape = pr.head.ref === "main" || (head.parents.length === 2 && !trailers.candidate && await isAncestor(api, head.parents[1], "main") && await isAncestor(api, head.parents[0], "master"));
  if (syncShape) {
    if (pr.mergeable !== true || !pr.merge_commit_sha) return fail("class S: mergeability not computed yet or conflicting; re-run");
    const mergeTree = (await treeOf(api, pr.merge_commit_sha)).tree;
    if (mergeTree !== master.tree) return fail("class S: the merge result changes master's content (not a base sync)");
    return { pass: true, reason: "class S: tree-neutral base sync from main" };
  }

  // ---- class C ----
  if (!trailers.ok) return fail(`class C: head commit trailers: ${trailers.errors.join("; ")}`);
  const reviews = await api.getAll(`/repos/${api.repo}/pulls/${prNumber}/reviews`);
  const d = ownerDecision(reviews, cfg.ownerId);
  if (!d || d.state !== "APPROVED") return fail(`class C: no current owner approval (latest owner review: ${d ? d.state : "none"})`);
  if (d.commit_id !== evalSha) return fail(`class C: the owner approved ${String(d.commit_id).slice(0, 12)}, not the head ${evalSha.slice(0, 12)}`);
  // Backstop: the PR body must not have been edited at or after the approval (ties fail; null = never edited).
  const [owner, name] = api.repo.split("/");
  const g = await api.graphql("query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){lastEditedAt}}}", { o: owner, n: name, p: Number(prNumber) });
  const edited = g.repository.pullRequest.lastEditedAt;
  if (edited && Date.parse(edited) >= Date.parse(d.submitted_at)) return fail(`class C: PR description edited (${edited}) at/after the owner approval (${d.submitted_at}); re-approval required`);
  // Promotion issue: this repository or an allow-listed governance repository (#138 M1); must be an open issue.
  const prRepo = trailers.promotion.repo || api.repo;
  if (prRepo !== api.repo && !(cfg.promotionRepos || []).includes(prRepo)) return fail(`class C: Promotion repository ${prRepo} is not allowed (gate-config promotionRepos)`);
  const issue = await api.get(`/repos/${prRepo}/issues/${trailers.promotion.number}`);
  if (!issue || issue.pull_request || issue.state !== "open") return fail(`class C: Promotion ${prRepo}#${trailers.promotion.number} is not an open issue`);
  // Workflow invariant (#138 K2): every added or changed workflow in the PR must keep it, even when approved.
  for (const f of files.filter((x) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(x.filename) && x.status !== "removed")) {
    const blob = await api.get(`/repos/${api.repo}/contents/${encodeURI(f.filename)}?ref=${evalSha}`);
    if (!blob) return fail(`class C: cannot read ${f.filename}`);
    const wv = workflowViolations(f.filename.split("/").pop(), Buffer.from(blob.content, "base64").toString("utf8"));
    if (wv.length) return fail(`class C: workflow invariant: ${wv.join("; ")}`);
  }
  // Declared class must allow every changed path.
  const ca = classAllows(trailers.cls, paths, cfg);
  if (!ca.ok) return fail(`class C: Class ${trailers.cls} does not allow: ${ca.bad.slice(0, 10).join(", ")}${ca.bad.length > 10 ? " …" : ""}`);
  // Exclusivity: master = main, or every unpromoted class-C merge on master carries the same candidate id.
  const main = await treeOf(api, "main");
  if (main.tree !== master.tree) {
    const { merges } = await masterOnlyMerges(api);
    for (const m of merges) {
      const k = await mergedPrClass(api, m.pr);
      if (k.kind === "R" || k.kind === "S") continue;
      if (k.kind !== "C") return fail(`class C: master holds unpromoted content not attributable to a candidate (${m.sha.slice(0, 12)}${m.pr ? ` PR #${m.pr.number}` : ""}: ${k.kind}); promote or restore first`);
      if (k.candidate !== trailers.candidate) return fail(`class C: candidate ${k.candidate} is active on master (PR #${m.pr.number}); ${trailers.candidate} must wait, join it, or follow the hotfix path`);
    }
  }
  return { pass: true, reason: `class C: candidate ${trailers.candidate} (${trailers.cls}, promotion ${prRepo}#${trailers.promotion.number}), owner approval ${d.submitted_at} on ${evalSha.slice(0, 12)}` };
}

async function main() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const api = githubApi({ token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPOSITORY });
  const prNumber = event.pull_request.number, evalSha = event.pull_request.head.sha;
  // Audit: who triggered this run (re-runs included) and which SHA is evaluated.
  console.log(`master-gate: event=${process.env.GITHUB_EVENT_NAME} action=${event.action} actor=${process.env.GITHUB_ACTOR} triggering_actor=${process.env.GITHUB_TRIGGERING_ACTOR} run=${process.env.GITHUB_RUN_ID} attempt=${process.env.GITHUB_RUN_ATTEMPT} sha=${evalSha}`);
  let result;
  try { result = await evaluate({ api, cfg: loadConfig(), prNumber, evalSha, log: console.log }); }
  catch (e) { result = { pass: false, reason: `error (fail-closed): ${e.message}` }; }
  console.log(`${result.pass ? "PASS" : "FAIL"}: ${result.reason}`);
  // The verdict is this job's check run `master-gate` (GitHub Actions, app 15368), which GitHub attaches to the PR head
  // SHA (AT-23, verified live 2026-12-01). No commit status is posted: a status is a second, forgeable signal (#138 K1).
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### master-gate: ${result.pass ? "PASS" : "FAIL"}\n\n${result.reason}\n\nSHA \`${evalSha}\`, triggered by ${process.env.GITHUB_TRIGGERING_ACTOR} (attempt ${process.env.GITHUB_RUN_ATTEMPT})\n`);
  process.exit(result.pass ? 0 : 1);
}
if (process.env.TRUSTYDR_LIFECYCLE_RUN === "master-gate") main();
