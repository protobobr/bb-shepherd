// server/core.test.ts — tests for PR parsing, wake decisions and statuses.
//
// What: covers the rules that decide when a shepherd agent is woken and what
// the panel shows.
// Why: a wrong rule here either burns model tokens every poll or silently
// never wakes the shepherd.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findIssueLinks,
  findPrLinks,
  itemUrl,
  needsAssessment,
  normalize,
  parseItemRef,
  parsePrRef,
  parseRepoMap,
  prId,
  questionIn,
  repoOfRemote,
  resolveProject,
  signature,
  statusOf,
  type PrSnapshot,
  type TrackedPr,
} from "./core.ts";

function snap(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    title: "Fix it",
    url: "https://github.com/o/r/pull/1",
    state: "OPEN",
    isDraft: false,
    author: "me",
    headRef: "feature",
    headRepo: "o/r",
    updatedAt: "2026-12-22T00:00:00Z",
    baseRef: "main",
    headSha: "abc123",
    checks: "SUCCESS",
    failingChecks: [],
    reviewDecision: null,
    changesRequestedReviewIds: [],
    mergeable: "MERGEABLE",
    unresolvedThreadIds: [],
    otherCommentIds: [],
    ...over,
  };
}

function tracked(over: Partial<TrackedPr> = {}): TrackedPr {
  return {
    owner: "o",
    repo: "r",
    number: 1,
    kind: "pr",
    id: "o/r#1",
    url: "https://github.com/o/r/pull/1",
    title: "Fix it",
    addedAt: "2026-12-22T00:00:00Z",
    addedBy: "tool",
    projectId: null,
    resolvedProjectId: null,
    blocked: null,
    originThreadId: null,
    originProjectId: null,
    seenAt: "2026-12-22T00:00:00Z",
    shepherdThreadId: null,
    paused: false,
    snapshot: null,
    checkedAt: null,
    error: null,
    handledFingerprint: null,
    seenCommentIds: [],
    outcome: null,
    outcomeFingerprint: null,
    outcomeNote: null,
    outcomeAt: null,
    workingSince: null,
    workingBy: null,
    waitingChecks: [],
    pendingReport: null,
    assessedSignature: null,
    baseline: null,
    assessedAt: null,
    rebaseline: null,
    triageError: null,
    ...over,
  };
}

test("finds each PR link once, ignoring issue links", () => {
  const text =
    "Opened https://github.com/Acme/web-app/pull/42 and see https://github.com/acme/web-app/pull/42/files, issue https://github.com/acme/web-app/issues/7, also https://github.com/x/y.z/pull/3.";
  assert.deepEqual(findPrLinks(text).map(prId), ["acme/web-app#42", "x/y.z#3"]);
});

test("parses URLs and owner/repo#n shorthand", () => {
  assert.deepEqual(parsePrRef("acme/web#12"), { owner: "acme", repo: "web", number: 12 });
  assert.equal(parsePrRef("not a pr"), null);
  assert.equal(prId(parsePrRef(" https://github.com/A/B/pull/9 ")!), "a/b#9");
});

test("maps git remotes to repos", () => {
  assert.equal(repoOfRemote("git@github.com:Acme/Web.git"), "acme/web");
  assert.equal(repoOfRemote("https://github.com/acme/web"), "acme/web");
  assert.equal(repoOfRemote("https://gitlab.com/acme/web"), null);
  assert.equal(repoOfRemote(null), null);
});

test("any change on a PR gets assessed, including comments from anyone", () => {
  const base = snap();
  const assessed = tracked({ snapshot: base, assessedSignature: signature(base) });
  assert.equal(needsAssessment(assessed, base), false);
  assert.equal(needsAssessment(assessed, { ...base, updatedAt: "2026-12-23T01:00:00Z" }), true); // a comment, edit or label
  assert.equal(needsAssessment(assessed, { ...base, headSha: "def" }), true);
  assert.equal(needsAssessment(assessed, { ...base, checks: "FAILURE", failingChecks: ["lint"] }), true);
  assert.equal(needsAssessment(assessed, { ...base, reviewDecision: "APPROVED" }), true);
  assert.equal(needsAssessment(tracked(), base), true); // never assessed
});

test("paused, working or closed PRs are not assessed", () => {
  const changed = snap({ updatedAt: "later" });
  assert.equal(needsAssessment(tracked({ paused: true }), changed), false);
  assert.equal(needsAssessment(tracked({ workingSince: "x" }), changed), false);
  assert.equal(needsAssessment(tracked(), snap({ state: "MERGED" })), false);
});

test("the latest assessment is the status while the PR is unchanged", () => {
  const failing = snap({ checks: "FAILURE", failingChecks: ["readiness"] });
  const at = signature(failing);
  assert.equal(statusOf(tracked({ snapshot: failing, assessedSignature: at, outcome: "waiting" })), "waiting-others");
  assert.equal(statusOf(tracked({ snapshot: failing, assessedSignature: at, outcome: "needs-you" })), "needs-you");
  // Assessed as fine although CI is red (a cancelled run): calm, not "CI failing".
  assert.equal(statusOf(tracked({ snapshot: failing, assessedSignature: at, outcome: "nothing-to-do" })), "waiting-review");
});

test("a stale assessment never sticks: an unassessed change shows what GitHub says", () => {
  const failing = snap({ checks: "FAILURE", failingChecks: ["build"] });
  const old = signature(snap());
  assert.equal(statusOf(tracked({ snapshot: failing, assessedSignature: old, outcome: "needs-you" })), "ci-failing");
});

test("statuses", () => {
  assert.equal(statusOf(tracked()), "unchecked");
  assert.equal(statusOf(tracked({ snapshot: snap() })), "waiting-review");
  assert.equal(statusOf(tracked({ snapshot: snap({ reviewDecision: "APPROVED" }) })), "approved");
  assert.equal(statusOf(tracked({ snapshot: snap({ state: "MERGED" }) })), "merged");
  assert.equal(statusOf(tracked({ snapshot: snap(), workingSince: "x" })), "working");
  assert.equal(statusOf(tracked({ snapshot: snap(), error: "boom" })), "error");
  assert.equal(statusOf(tracked({ snapshot: snap(), paused: true })), "paused");
});

test("an offline machine is gray, a missing project is red", () => {
  assert.equal(statusOf(tracked({ snapshot: snap(), blocked: { kind: "machine", message: "x", hostId: "h" } })), "offline");
  assert.equal(statusOf(tracked({ snapshot: snap(), blocked: { kind: "project", message: "x" } })), "blocked");
});

test("repo map parsing", () => {
  const map = parseRepoMap("# checkouts\nAcme/Kernel = kernel-checkout\n\nbad line\nme/x -> X Project");
  assert.deepEqual([...map], [["acme/kernel", "kernel-checkout"], ["me/x", "X Project"]]);
});

test("project resolution: pick, map, remote, fork", () => {
  const projects = [
    { id: "p1", name: "kernel-checkout", gitRemoteUrl: "https://github.com/mirror/kernel.git" },
    { id: "p2", name: "fork-clone", gitRemoteUrl: "git@github.com:me/linux.git" },
    { id: "p3", name: "upstream", gitRemoteUrl: "https://github.com/o/r" },
  ];
  const fork = snap({ headRepo: "me/linux" });
  const none = new Map<string, string>();
  assert.equal(resolveProject(tracked({ snapshot: snap() }), projects, none)?.id, "p3");
  assert.equal(resolveProject(tracked({ owner: "acme", repo: "linux", snapshot: fork }), projects, none)?.id, "p2");
  const map = parseRepoMap("acme/linux = kernel-checkout");
  assert.equal(resolveProject(tracked({ owner: "acme", repo: "linux", snapshot: fork }), projects, map)?.id, "p1");
  assert.equal(resolveProject(tracked({ projectId: "p2", snapshot: snap() }), projects, none)?.id, "p2");
  assert.equal(resolveProject(tracked({ owner: "x", repo: "y", snapshot: snap({ headRepo: "x/y" }) }), projects, none), null);
});

test("a reply that ends with a question is a question for the user", () => {
  assert.equal(questionIn("I pushed nothing.\n\nWant me to post a comment on PR #7707?"), "Want me to post a comment on PR #7707?");
  assert.equal(questionIn("**Will you run the test yourself?**\n"), "Will you run the test yourself?");
  assert.equal(questionIn("Is this a question? No.\nDone."), null);
  assert.equal(questionIn(null), null);
});

test("an agent-listed PR is New until seen; the opening thread's project is never used", () => {
  assert.equal(statusOf(tracked({ snapshot: snap(), paused: true, seenAt: null })), "new");
  assert.equal(statusOf(tracked({ snapshot: snap(), paused: true })), "paused");
  const projects = [
    { id: "notes", name: "hibernate-mba", gitRemoteUrl: null },
    { id: "vox", name: "voxtype", gitRemoteUrl: "https://github.com/o/r.git" },
  ];
  assert.equal(resolveProject(tracked({ snapshot: snap(), originProjectId: "notes" }), projects, new Map())?.id, "vox");
  assert.equal(
    resolveProject(tracked({ owner: "x", repo: "y", snapshot: snap({ headRepo: "x/y" }), originProjectId: "notes" }), projects, new Map()),
    null,
  );
});

test("parses issue links and refs alongside PRs", () => {
  const text =
    "Opened https://github.com/peteonrails/voxtype/issues/1271 and https://github.com/peteonrails/voxtype/issues/1271#issuecomment-1 plus https://github.com/o/r/pull/4";
  assert.deepEqual(findIssueLinks(text), [
    { owner: "peteonrails", repo: "voxtype", number: 1271, kind: "issue" },
  ]);
  assert.deepEqual(parseItemRef("https://github.com/peteonrails/voxtype/issues/1271"), {
    owner: "peteonrails",
    repo: "voxtype",
    number: 1271,
    kind: "issue",
  });
  assert.deepEqual(parseItemRef("https://github.com/peteonrails/voxtype/pull/1256"), {
    owner: "peteonrails",
    repo: "voxtype",
    number: 1256,
    kind: "pr",
  });
  assert.deepEqual(parseItemRef("peteonrails/voxtype#1271", "issue"), {
    owner: "peteonrails",
    repo: "voxtype",
    number: 1271,
    kind: "issue",
  });
  assert.equal(itemUrl({ owner: "peteonrails", repo: "voxtype", number: 1271 }, "issue"), "https://github.com/peteonrails/voxtype/issues/1271");
  assert.equal(itemUrl({ owner: "peteonrails", repo: "voxtype", number: 1256 }, "pr"), "https://github.com/peteonrails/voxtype/pull/1256");
});

test("normalize infers kind from legacy stored records and statusOf handles issues", () => {
  const legacyPr = tracked({ url: "https://github.com/o/r/pull/1" });
  delete (legacyPr as { kind?: string }).kind;
  assert.equal(normalize(legacyPr).kind, "pr");

  const legacyIssue = tracked({ url: "https://github.com/o/r/issues/7" });
  delete (legacyIssue as { kind?: string }).kind;
  assert.equal(normalize(legacyIssue).kind, "issue");

  const openIssue = snap({ checks: "NONE", reviewDecision: null, mergeable: "UNKNOWN", headRef: "", headRepo: "", otherCommentIds: ["c1"] });
  assert.equal(statusOf(tracked({ kind: "issue", snapshot: openIssue })), "comments");
  assert.equal(statusOf(tracked({ kind: "issue", snapshot: openIssue, assessedSignature: signature(openIssue), outcome: "nothing-to-do" })), "waiting-review");
  assert.equal(statusOf(tracked({ kind: "issue", snapshot: openIssue, assessedSignature: signature(openIssue), outcome: "waiting" })), "waiting-others");
  assert.equal(statusOf(tracked({ kind: "issue", snapshot: openIssue, assessedSignature: signature(openIssue), outcome: "needs-you" })), "needs-you");
  assert.equal(statusOf(tracked({ kind: "issue", snapshot: { ...openIssue, state: "CLOSED" } })), "closed");
});
