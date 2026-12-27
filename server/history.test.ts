// server/history.test.ts — tests for PR history parsing and merging.
//
// What: covers trimming GitHub bodies, picking out commit SHAs, parsing a
// timeline, and deciding which commits the shepherd pushed.
// Why: the shepherd pushes from the user's own account, so "who pushed
// this" rests entirely on these rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeHistory, parseTimeline, shasIn, trim, type History } from "./history.ts";

test("trim drops HTML comments, folds whitespace and cuts long bodies", () => {
  assert.equal(trim("<!-- bot v=1 -->\n**Ready**\n\n  yes"), "**Ready** yes");
  assert.equal(trim("x".repeat(500)).length, 300);
});

test("shasIn finds hex commit ids but not plain words or numbers", () => {
  assert.deepEqual(shasIn("Pushed 1a2b3c4d and 9e8d7c6b; see 12345678 and deadbeef"), ["1a2b3c4d", "9e8d7c6b"]);
});

test("parseTimeline keeps commits, reviews, comments and only meaningful labels", () => {
  const items = parseTimeline(
    [
      { __typename: "PullRequestCommit", commit: { oid: "1a2b3c4d5e6f", url: "u1", messageHeadline: "stub it", committedDate: "2026-12-23T00:38:31Z", author: { user: { login: "me" } } } },
      { __typename: "LabeledEvent", createdAt: "2026-12-23T00:21:49Z", actor: { login: "bot" }, label: { name: "ci-failing" } },
      { __typename: "LabeledEvent", createdAt: "2026-12-23T00:21:49Z", actor: { login: "bot" }, label: { name: "area:gpu" } },
      { __typename: "PullRequestReview", createdAt: "t", submittedAt: "2026-12-23T00:10:12Z", url: "u2", state: "CHANGES_REQUESTED", body: "Fix the handoff", author: { login: "rev" }, comments: { totalCount: 2 } },
      { __typename: "ReviewRequestedEvent" },
    ],
    "https://github.com/o/r/pull/1",
  );
  assert.deepEqual(
    items.map((item) => [item.kind, item.text]),
    [
      ["commit", "stub it"],
      ["label", "labeled ci-failing"],
      ["review", "changes requested (2 inline comments): Fix the handoff"],
    ],
  );
});

test("commits are the shepherd's when reported, or pushed by the viewer during a shepherd turn", () => {
  const history: History = {
    events: [
      { at: "2026-12-23T00:30:00Z", kind: "woke", text: "woken" },
      { at: "2026-12-23T00:40:00Z", kind: "report", text: "Fixed: pushed 1a2b3c4d", shas: ["1a2b3c4d"] },
    ],
    github: {
      updatedAt: null,
      fetchedAt: null,
      items: [
        { at: "2026-12-22T23:42:30Z", kind: "commit", actor: "me", text: "mine", sha: "9f8e7d6caaaa" },
        { at: "2026-12-23T00:35:00Z", kind: "commit", actor: "me", text: "during the turn", sha: "1111111aaaa" },
        { at: "2026-12-23T03:00:00Z", kind: "commit", actor: "me", text: "reported later", sha: "1a2b3c4d5e6f" },
        { at: "2026-12-23T00:36:00Z", kind: "commit", actor: "someone", text: "theirs", sha: "2222222bbbb" },
      ],
    },
  };
  const rows = mergeHistory(history, "me");
  const commits = Object.fromEntries(rows.filter((row) => row.kind === "commit").map((row) => [row.text, row.byShepherd]));
  assert.deepEqual(commits, { mine: false, "during the turn": true, "reported later": true, theirs: false });
  assert.equal(rows[0]!.text, "reported later");
});

import { snapshotChanges, triagePrompt } from "./triage.ts";

test("snapshotChanges names what moved, and falls back to 'updated' for comments and labels", () => {
  const before = {
    title: "t", url: "u", state: "OPEN" as const, isDraft: false, author: "me", headRef: "b", headRepo: "o/r",
    updatedAt: "1", baseRef: "main", headSha: "aaaaaaaa1", checks: "PENDING" as const, failingChecks: [],
    reviewDecision: null, changesRequestedReviewIds: [], mergeable: "MERGEABLE" as const, unresolvedThreadIds: [], otherCommentIds: [],
  };
  assert.deepEqual(snapshotChanges(before, { ...before, checks: "FAILURE", failingChecks: ["lint"] }), ["CI: PENDING → FAILURE (lint)."]);
  assert.match(snapshotChanges(before, { ...before, updatedAt: "2" })[0]!, /updated/);
  assert.deepEqual(snapshotChanges(null, before), ["First look at this PR."]);
  const prompt = triagePrompt(
    { owner: "o", repo: "r", number: 1, outcome: "waiting", outcomeNote: "maintainer review" } as never,
    before,
    ["CI: PENDING → SUCCESS."],
    [{ at: "2", kind: "comment", actor: "reviewer", text: "Please rename foo" }],
  );
  assert.match(prompt, /reviewer comment: Please rename foo/);
  assert.match(prompt, /Previous assessment: waiting — maintainer review/);
});

test("parseTimeline parses CrossReferencedEvent and issue close events", () => {
  const items = parseTimeline(
    [
      {
        __typename: "CrossReferencedEvent",
        createdAt: "2026-12-25T10:00:00Z",
        actor: { login: "peteonrails" },
        source: {
          __typename: "PullRequest",
          number: 1300,
          title: "Lightweight native OSD",
          url: "https://github.com/peteonrails/voxtype/pull/1300",
          state: "OPEN",
          repository: { nameWithOwner: "peteonrails/voxtype" },
        },
      },
      { __typename: "ClosedEvent", createdAt: "2026-12-26T00:00:00Z", actor: { login: "peteonrails" } },
    ],
    "https://github.com/peteonrails/voxtype/issues/1271",
  );
  assert.deepEqual(
    items.map((item) => [item.kind, item.text, item.url ?? null]),
    [
      ["reference", "referenced in PR peteonrails/voxtype#1300: Lightweight native OSD (open)", "https://github.com/peteonrails/voxtype/pull/1300"],
      ["closed", "closed the issue", null],
    ],
  );
});

test("snapshotChanges and triagePrompt tailor output for issues", () => {
  const before = {
    title: "Native OSD CPU", url: "https://github.com/peteonrails/voxtype/issues/1271", state: "OPEN" as const,
    isDraft: false, author: "me", headRef: "", headRepo: "", updatedAt: "1", baseRef: "", headSha: "",
    checks: "NONE" as const, failingChecks: [], reviewDecision: null, changesRequestedReviewIds: [],
    mergeable: "UNKNOWN" as const, unresolvedThreadIds: [], otherCommentIds: [],
    labels: ["enhancement"], commentCount: 0, stateReason: null,
  };
  const after = { ...before, updatedAt: "2", labels: ["enhancement", "help wanted"], commentCount: 1, otherCommentIds: ["c1"] };
  assert.deepEqual(snapshotChanges(before, after, "issue"), [
    "Labels: enhancement → enhancement, help wanted.",
    "Comments: 0 → 1.",
  ]);
  const prompt = triagePrompt(
    { owner: "peteonrails", repo: "voxtype", number: 1271, kind: "issue", outcome: null, outcomeNote: null } as never,
    after,
    ["Comments: 0 → 1."],
    [{ at: "2", kind: "comment", actor: "peteonrails", text: "Can you share a flamegraph?" }],
  );
  assert.match(prompt, /GitHub issue that the user raised/);
  assert.match(prompt, /peteonrails comment: Can you share a flamegraph\?/);
  assert.match(prompt, /labels enhancement, help wanted/);
});
