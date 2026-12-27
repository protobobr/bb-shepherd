// server/shepherd.test.ts — tests for Shepherd thread lifecycle and provider rotation.
//
// What: covers rotating shepherd threads when the configured provider changes,
// preserving the old thread when the target host is offline, and updating the
// sticky model when reusing a thread on the same provider.
// Why: BB cannot switch a thread's provider in place, so stale threads must be
// archived and replaced without losing them on transient host-offline errors.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TrackedPr } from "./core.ts";
import type { GitHub } from "./github.ts";
import type { HistoryStore } from "./history.ts";
import { createShepherd, type EngineSettings } from "./shepherd.ts";

function makePr(over: Partial<TrackedPr> = {}): TrackedPr {
  return {
    owner: "acme",
    repo: "app",
    number: 42,
    kind: "pr",
    id: "acme/app#42",
    url: "https://github.com/acme/app/pull/42",
    title: "Fix bug",
    addedAt: "2026-12-22T00:00:00Z",
    addedBy: "ui",
    projectId: "proj_1",
    resolvedProjectId: "proj_1",
    blocked: null,
    originThreadId: null,
    originProjectId: null,
    seenAt: "2026-12-22T00:00:00Z",
    shepherdThreadId: "thr_old",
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

function makeHarness(options: {
  initialPr: TrackedPr;
  existingThread: { id: string; providerId: string; archivedAt: number | null; environmentId: string | null; status: string };
  settings: Partial<EngineSettings>;
  hostOnline?: boolean;
}) {
  let stored: TrackedPr[] = [options.initialPr];
  const archived: string[] = [];
  const updated: Array<{ threadId: string; model?: string | null; visibility?: string }> = [];
  const spawned: Array<{ providerId?: string; model?: string }> = [];
  const sent: string[] = [];
  const disposers: Array<() => void> = [];

  const bb = {
    storage: {
      kv: {
        async get() {
          return structuredClone(stored);
        },
        async set(_key: string, value: TrackedPr[]) {
          stored = structuredClone(value);
        },
      },
    },
    realtime: { publish() {} },
    log: { info() {}, warn() {} },
    onDispose(fn: () => void) {
      disposers.push(fn);
    },
    sdk: {
      projects: {
        async list() {
          return [{ id: "proj_1", name: "app", kind: "standard", gitRemoteUrl: "git@github.com:acme/app.git" }];
        },
        async get() {
          return { id: "proj_1", name: "app", sources: [{ hostId: "host_1", isDefault: true }] };
        },
      },
      hosts: {
        async get() {
          return { id: "host_1", name: "kitchen", status: options.hostOnline === false ? "disconnected" : "connected" };
        },
      },
      environments: {
        async get() {
          return { id: "env_1", hostId: "host_1" };
        },
      },
      threads: {
        async get({ threadId }: { threadId: string }) {
          if (threadId === options.existingThread.id) return options.existingThread;
          return { id: threadId, providerId: options.settings.providerId ?? "antigravity-cli", archivedAt: null, environmentId: "env_1", status: "idle", visibility: "hidden" };
        },
        async spawn(args: { providerId?: string; model?: string }) {
          spawned.push({ providerId: args.providerId, model: args.model });
          return { id: "thr_new" };
        },
        async send({ threadId }: { threadId: string }) {
          sent.push(threadId);
        },
        async update(args: { threadId: string; model?: string | null; visibility?: string }) {
          updated.push(args);
        },
        async archive({ threadId }: { threadId: string }) {
          archived.push(threadId);
        },
      },
    },
  } as unknown as BbPluginApi;

  const github = {} as GitHub;
  const history = {
    async read() { return { events: [], github: { updatedAt: null, fetchedAt: null, items: [] } }; },
    async exists() { return true; },
    async log() {},
    async cacheGitHub() {},
    async remove() {},
  } as unknown as HistoryStore;

  const engineSettings: EngineSettings = {
    autoFix: true,
    allowedFixes: "",
    providerId: "antigravity-cli",
    model: "gemini-4-neon",
    harvestLinks: true,
    autoDiscover: true,
    archiveOnMerge: true,
    repoProjects: "",
    sidebarThreads: "needs-you",
    triageCommand: "agy",
    triageModel: "gemini-helium",
    ...options.settings,
  };

  const shepherd = createShepherd(bb, github, async () => engineSettings, history);
  const cleanup = () => {
    for (const fn of disposers) fn();
  };
  return { shepherd, archived, updated, spawned, sent, getStored: () => stored, cleanup };
}

test("openChat rotates to a new thread and archives the old one when providerId mismatches", async () => {
  const h = makeHarness({
    initialPr: makePr({ shepherdThreadId: "thr_old" }),
    existingThread: { id: "thr_old", providerId: "claude-code", archivedAt: null, environmentId: "env_1", status: "error" },
    settings: { providerId: "antigravity-cli", model: "gemini-4-neon" },
  });
  try {
    const threadId = await h.shepherd.openChat("acme/app#42");
    assert.equal(threadId, "thr_new");
    assert.deepEqual(h.spawned, [{ providerId: "antigravity-cli", model: "gemini-4-neon" }]);
    assert.deepEqual(h.archived, ["thr_old"]);
    assert.equal(h.getStored()[0]!.shepherdThreadId, "thr_new");
  } finally {
    h.cleanup();
  }
});

test("openChat does not archive the old thread if the host is offline when rotating", async () => {
  const h = makeHarness({
    initialPr: makePr({ shepherdThreadId: "thr_old" }),
    existingThread: { id: "thr_old", providerId: "claude-code", archivedAt: null, environmentId: "env_1", status: "idle" },
    settings: { providerId: "antigravity-cli", model: "gemini-4-neon" },
    hostOnline: false,
  });
  try {
    await assert.rejects(() => h.shepherd.openChat("acme/app#42"), /offline/);
    assert.deepEqual(h.archived, []);
    assert.deepEqual(h.spawned, []);
    assert.equal(h.getStored()[0]!.shepherdThreadId, "thr_old");
  } finally {
    h.cleanup();
  }
});

test("openChat reuses thread and updates sticky model when providerId matches", async () => {
  const h = makeHarness({
    initialPr: makePr({ shepherdThreadId: "thr_old" }),
    existingThread: { id: "thr_old", providerId: "antigravity-cli", archivedAt: null, environmentId: "env_1", status: "idle" },
    settings: { providerId: "antigravity-cli", model: "gemini-4-neon" },
  });
  try {
    const threadId = await h.shepherd.openChat("acme/app#42");
    assert.equal(threadId, "thr_old");
    assert.deepEqual(h.spawned, []);
    assert.deepEqual(h.archived, []);
    assert.deepEqual(h.updated, [{ threadId: "thr_old", model: "gemini-4-neon" }]);
  } finally {
    h.cleanup();
  }
});

test("refresh tracks issues without requiring a matching bb project, and escalation marks needs-you without spawning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bb-shepherd-triage-"));
  const fakeAgy = join(dir, "fake-agy");
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node\nconsole.log(JSON.stringify({ structured_output: { decision: "escalate", note: "Maintainer asked a question", summary: "Can you share a flamegraph?" } }));\n`,
  );
  chmodSync(fakeAgy, 0o755);

  const issue = makePr({
    owner: "peteonrails",
    repo: "voxtype",
    number: 1271,
    kind: "issue",
    id: "peteonrails/voxtype#1271",
    url: "https://github.com/peteonrails/voxtype/issues/1271",
    title: "Lightweight OSD",
    projectId: null,
    resolvedProjectId: null,
    shepherdThreadId: null,
    paused: false,
  });
  const snap = {
    title: "Lightweight OSD",
    url: issue.url,
    state: "OPEN" as const,
    isDraft: false,
    author: "me",
    headRef: "",
    headRepo: "",
    updatedAt: "2026-12-24T16:09:27Z",
    baseRef: "",
    headSha: "",
    checks: "NONE" as const,
    failingChecks: [],
    reviewDecision: null,
    changesRequestedReviewIds: [],
    mergeable: "UNKNOWN" as const,
    unresolvedThreadIds: [],
    otherCommentIds: ["c1"],
    labels: ["enhancement"],
    commentCount: 1,
    stateReason: null,
  };
  let saved: TrackedPr[] = [issue];
  let spawnedCount = 0;
  const gh = {
    async viewer() { return "me"; },
    async fetch() { return new Map([[issue.id, snap]]); },
    async timelines() { return new Map([[issue.id, []]]); },
    async detail() { return { body: "", comments: [], files: [] }; },
    async myOpenPrs() { return []; },
    async myOpenIssues() { return []; },
  } as unknown as GitHub;
  const bb = {
    storage: {
      kv: {
        async get() { return structuredClone(saved); },
        async set(_k: string, v: TrackedPr[]) { saved = structuredClone(v); },
      },
    },
    realtime: { publish() {} },
    log: { info() {}, warn() {} },
    onDispose() {},
    sdk: {
      projects: { async list() { return []; } },
      threads: {
        async get() { return null; },
        async spawn() { spawnedCount += 1; return { id: "thr_should_not_exist" }; },
      },
    },
  } as unknown as BbPluginApi;
  const history = {
    async read() { return { events: [], github: { updatedAt: null, fetchedAt: null, items: [] } }; },
    async exists() { return true; },
    async log() {},
    async cacheGitHub() {},
    async remove() {},
  } as unknown as HistoryStore;
  const shepherd = createShepherd(
    bb,
    gh,
    async () => ({
      autoFix: true,
      allowedFixes: "",
      providerId: "antigravity-cli",
      model: "gemini-4-neon",
      harvestLinks: true,
      autoDiscover: true,
      archiveOnMerge: true,
      repoProjects: "",
      sidebarThreads: "needs-you",
      triageCommand: fakeAgy,
      triageModel: "gemini-helium",
    }),
    history,
  );
  try {
    const result = await shepherd.refresh([issue.id]);
    assert.equal(result.woken, 0);
    assert.equal(spawnedCount, 0);
    assert.equal(saved[0]!.blocked, null);
    assert.equal(saved[0]!.resolvedProjectId, null);
    assert.equal(saved[0]!.snapshot?.commentCount, 1);
    assert.equal(saved[0]!.outcome, "needs-you");
    assert.equal(saved[0]!.outcomeNote, "Can you share a flamegraph?");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discover sets watermark first without importing backlog, then adds only new items to Inbox", async () => {
  const store = new Map<string, unknown>([["prs", []]]);
  const prsResp = [
    { owner: "peteonrails", repo: "voxtype", number: 1293, kind: "pr" as const, title: "Old PR", url: "https://github.com/peteonrails/voxtype/pull/1293", createdAt: "2026-12-27T20:00:00Z" },
  ];
  const issuesResp = [
    { owner: "peteonrails", repo: "voxtype", number: 1271, kind: "issue" as const, title: "Old issue", url: "https://github.com/peteonrails/voxtype/issues/1271", createdAt: "2026-12-24T05:00:00Z" },
  ];
  let currentPrs = prsResp;
  let currentIssues = issuesResp;
  const gh = {
    async viewer() { return "me"; },
    async fetch() { return new Map(); },
    async timelines() { return new Map(); },
    async detail() { return { body: "", comments: [], files: [] }; },
    async myOpenPrs() { return currentPrs; },
    async myOpenIssues() { return currentIssues; },
  } as unknown as GitHub;
  const bb = {
    storage: {
      kv: {
        async get(key: string) { return structuredClone(store.get(key)); },
        async set(key: string, value: unknown) { store.set(key, structuredClone(value)); },
      },
    },
    realtime: { publish() {} },
    log: { info() {}, warn() {} },
    onDispose() {},
    sdk: {
      projects: { async list() { return []; } },
      threads: { async get() { return null; } },
    },
  } as unknown as BbPluginApi;
  const history = {
    async read() { return { events: [], github: { updatedAt: null, fetchedAt: null, items: [] } }; },
    async exists() { return true; },
    async log() {},
    async cacheGitHub() {},
    async remove() {},
  } as unknown as HistoryStore;
  const shepherd = createShepherd(
    bb,
    gh,
    async () => ({
      autoFix: true,
      allowedFixes: "",
      providerId: "antigravity-cli",
      model: "gemini-4-neon",
      harvestLinks: true,
      autoDiscover: true,
      archiveOnMerge: true,
      repoProjects: "",
      sidebarThreads: "needs-you",
      triageCommand: "agy",
      triageModel: "gemini-helium",
    }),
    history,
  );

  // First run only records the watermark so old backlog is ignored.
  assert.equal(await shepherd.discover(), 0);
  assert.equal((await shepherd.read()).length, 0);
  assert.equal(typeof store.get("discoverySince"), "string");

  // Force watermark earlier than a new PR and new issue, later than old items.
  store.set("discoverySince", "2026-12-27T20:30:00Z");
  currentPrs = [
    ...prsResp,
    { owner: "peteonrails", repo: "voxtype", number: 1299, kind: "pr" as const, title: "New PR", url: "https://github.com/peteonrails/voxtype/pull/1299", createdAt: "2026-12-27T21:00:00Z" },
  ];
  currentIssues = [
    ...issuesResp,
    { owner: "peteonrails", repo: "voxtype", number: 1300, kind: "issue" as const, title: "New issue", url: "https://github.com/peteonrails/voxtype/issues/1300", createdAt: "2026-12-27T21:05:00Z" },
  ];
  assert.equal(await shepherd.discover(), 2);
  const listed = await shepherd.read();
  assert.deepEqual(listed.map((item) => [item.id, item.kind, item.seenAt, item.paused, item.addedBy]), [
    ["peteonrails/voxtype#1299", "pr", null, true, "discover"],
    ["peteonrails/voxtype#1300", "issue", null, true, "discover"],
  ]);
  assert.equal(store.get("discoverySince"), "2026-12-27T21:05:00Z");

  // Removing an item does not re-add it on the next poll because the watermark advanced.
  await shepherd.remove("peteonrails/voxtype#1299");
  assert.equal(await shepherd.discover(), 0);

  // Explicit Move to Off marks seenAt and stays paused.
  await shepherd.markSeen("peteonrails/voxtype#1300");
  const after = (await shepherd.read()).find((item) => item.id === "peteonrails/voxtype#1300")!;
  assert.equal(after.paused, true);
  assert.ok(after.seenAt !== null);

  // Manually added items also enter Inbox (seenAt: null, paused: true).
  const manual = await shepherd.add({ owner: "acme", repo: "x", number: 1, kind: "pr" }, "ui");
  assert.equal(manual.pr.seenAt, null);
  assert.equal(manual.pr.paused, true);
});
