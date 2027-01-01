import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Branch, BranchInfo, Commit, FileStatus } from "@/bindings";

const vcsStatus = vi.fn();
const vcsRemote = vi.fn();
const vcsLog = vi.fn();
const branchInfo = vi.fn((_repo: string | null) => info());
// Fork wiring: the mocks give the data, the ipc mock wraps it (a throw is a rejected command).
type RootRow = { root: string; operation: string | null; head?: string; headCommit?: string; kind?: string };
const vcsRoots = vi.fn((): RootRow[] => [{ root: "/p", operation: null }]);
const branchesOf = vi.fn((_repo: string | null): Branch[] => []);
const remotesOf = vi.fn((_repo: string | null) => [{ name: "origin", url: "https://example.com/r.git" }]);
/** Repository-scoped git calls of the dialogs: `[command, repo, ...args]`. */
const gitCall = vi.fn((..._args: unknown[]) => Promise.resolve({ status: "ok", data: null }));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      vcsStatus: () => vcsStatus(),
      vcsBranchInfo: async (repo: string | null) => ({ status: "ok", data: branchInfo(repo) }),
      vcsRoots: async () => ({ status: "ok", data: vcsRoots() }),
      vcsRemote: (repo: string | null, _request: number, op: unknown) => vcsRemote(repo, op),
      vcsLog: (repo: string | null, query: unknown) => vcsLog(repo, query),
      vcsRemotes: async (repo: string | null) => ({ status: "ok", data: remotesOf(repo) }),
      vcsBranches: async (repo: string | null) => ({ status: "ok", data: branchesOf(repo) }),
      vcsMergeWith: (...a: unknown[]) => gitCall("merge", ...a),
      vcsRebaseWith: (...a: unknown[]) => gitCall("rebase", ...a),
      vcsEditRemote: (...a: unknown[]) => gitCall("editRemote", ...a),
      vcsStashPush: (...a: unknown[]) => gitCall("stash", ...a),
      vcsAddWorktree: (...a: unknown[]) =>
        gitCall("addWorktree", ...a).then(() => ({ status: "ok", data: { copyWarning: null, setupWarning: null } })),
      vcsWorktrees: async () => ({ status: "ok", data: [] }),
      // Upstream v0.1.55's Merge, Rebase and New Worktree dialogs check these before enabling their button.
      vcsMergeBase: async () => ({ status: "ok", data: "base" }),
      vcsGitVersion: async () => ({ status: "ok", data: { version: "git version 2.49.0", path: "git" } }),
      vcsHasCommit: async () => ({ status: "ok", data: true }),
      vcsTags: async () => ({ status: "ok", data: [] }),
      vcsWorktreeInclude: async (repo: string | null) => ({
        status: "ok",
        data: { path: `${repo}/.worktreeinclude`, exists: false },
      }),
      // Upstream's Update Project plan: every root (`[]`), else the given ones, no submodules.
      vcsProjectUpdatePlan: async (roots: (string | null)[]) => ({
        status: "ok",
        data: (roots.length ? roots : vcsRoots().map((r) => r.root)).map((root) => ({
          root,
          parent: null,
          detachedSubmodule: false,
        })),
      }),
    },
  };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));

import { executeAction, registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { provideNotificationService } from "@/workbench/contributions";
import { registerVcsActions } from "../actions";
import { rollbackPlan, stashChanges } from "../changeOps";
import { addToVcsTargets } from "../changeTargets";
import { commitRepos, planCommit, renamedFromPath } from "../changes";
import { VcsDialogHost } from "../dialogs";
import { showManageRemotes, showMergeDialog, showPullDialog, showRebaseDialog } from "../gitMenuDialogs";
import { showNewWorktree } from "../NewWorktreeDialog";
import { refsSignature } from "../logStore";
import { newestFirst } from "../operations";
import {
  clearConsole,
  formatRemoteFailures,
  lastRemoteFailure,
  runRemote,
  summarizeRepoError,
  useVcsConsole,
} from "../ops";
import { showPushDialog, showUpdateDialog } from "../remoteUi";
import {
  combineRebaseRows,
  combinedCommitMessage,
  headPushed,
  initialRows,
  moveRebaseRows,
  nativePlanProblem,
  nativePlanReply,
  nativePlanRows,
  planIsNoop,
  planProblem,
  rebaseRange,
  rebaseRowKey,
  rebaseRowsMatch,
  setRebaseRowAction,
  singleCommitPlan,
  squashPlan,
  toEntries,
  undoCommitProblem,
} from "../rebasePlan";
import { refreshNow, useVcs } from "../store";

const info = (patch: Partial<BranchInfo> = {}): BranchInfo => ({
  head: "main",
  headCommit: "c3",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
  ...patch,
});

const commit = (id: string, parents: string[] = [], summary = id): Commit => ({
  id,
  shortId: id.slice(0, 8),
  parents,
  author: "A",
  email: "a@example.com",
  timeMs: 0,
  summary,
  message: summary,
  refs: [],
});

const fs = (rel: string, patch: Partial<FileStatus> = {}): FileStatus => ({
  path: `/p/${rel}`,
  relPath: rel,
  staged: null,
  unstaged: null,
  renamedFrom: null,
  ...patch,
});

const branch = (name: string, commitId: string, remote = false): Branch => ({
  name,
  remote,
  current: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  lastCommitMs: 0,
  commit: commitId,
});

describe("commit plan and rollback with renames", () => {
  const renamed = fs("src/new.ts", { staged: "renamed", renamedFrom: "src/old.ts" });

  it("resolves the absolute source of a rename", () => {
    expect(renamedFromPath(renamed)).toBe("/p/src/old.ts");
    expect(renamedFromPath(fs("a.ts"))).toBeNull();
  });

  it("resolves the source of a rename whose path is spelled like the disk", () => {
    // macOS file APIs write "é" decomposed where Git stores it composed; a case-only rename differs the same way.
    const [disk, git] = ["Résumé".normalize("NFD"), "Résumé".normalize("NFC")];
    const decomposed = fs(`${git}/new.ts`, {
      path: `/p/${disk}/new.ts`,
      staged: "renamed",
      renamedFrom: `${git}/old.ts`,
    });
    expect(renamedFromPath(decomposed)).toBe(`/p/${git}/old.ts`);
    const recased = fs("src/new.ts", { path: "/p/Src/new.ts", staged: "renamed", renamedFrom: "src/old.ts" });
    expect(renamedFromPath(recased)).toBe("/p/src/old.ts");
  });

  it("leaves both sides of an excluded rename out so the deletion is not committed alone", () => {
    const plan = planCommit([renamed], new Map([[renamed.path, "none"]]));
    expect(plan.exclude).toEqual(["/p/src/new.ts", "/p/src/old.ts"]);
    expect(plan.included).toEqual([]);
  });

  it("rolls back renames on both paths and keeps added files unless asked", () => {
    const added = fs("added.ts", { staged: "added" });
    const modified = fs("m.ts", { staged: "modified", unstaged: "modified" });
    const conflicted = fs("c.ts", { unstaged: "conflicted" });
    expect(rollbackPlan([renamed, added, modified, conflicted], false)).toEqual({
      unstage: ["/p/src/new.ts", "/p/src/old.ts", "/p/added.ts", "/p/m.ts"],
      discard: ["/p/src/new.ts", "/p/src/old.ts", "/p/m.ts", "/p/c.ts"],
    });
    expect(rollbackPlan([added], true).discard).toEqual(["/p/added.ts"]);
  });

  it("unstages intent-to-add and edited staged additions without restoring empty or stale index content", () => {
    const intent = fs("new.ts", { unstaged: "added" });
    const staged = fs("edited.ts", { staged: "added", unstaged: "modified" });
    const paths = [intent.path, staged.path];
    expect(rollbackPlan([intent, staged], false)).toEqual({ unstage: paths, discard: [] });
    expect(rollbackPlan([intent, staged], true)).toEqual({ unstage: paths, discard: paths });
  });

  it("keeps a Subversion working copy's added file unless asked to delete it (Review #3 High 2)", () => {
    useVcs.setState({ roots: ["/p/app", "/p/wc"], kinds: { "/p/app": "git", "/p/wc": "subversion" } });
    try {
      // svn's rows have no staged side: an added file is `unstaged: added`.
      const added = fs("wc/new.txt", { unstaged: "added" });
      const modified = fs("wc/m.txt", { unstaged: "modified" });
      expect(rollbackPlan([added, modified], false)).toEqual({ unstage: ["/p/wc/new.txt"], discard: ["/p/wc/m.txt"] });
      expect(rollbackPlan([added], true)).toEqual({ unstage: [], discard: ["/p/wc/new.txt"] });
      // The same status in Git has an index entry even when the user also wants to delete the file.
      const intent = fs("app/n.ts", { unstaged: "added" });
      expect(rollbackPlan([intent, added], false)).toEqual({ unstage: [intent.path, added.path], discard: [] });
      expect(rollbackPlan([intent, added], true)).toEqual({
        unstage: [intent.path],
        discard: [intent.path, added.path],
      });
    } finally {
      useVcs.setState({ roots: [], kinds: {} });
    }
  });
});

describe("Add to VCS", () => {
  it("adds only unversioned files, also below a selected directory", () => {
    const status = [
      fs("dir/new.ts", { unstaged: "untracked" }),
      fs("dir/sub/n2.ts", { unstaged: "untracked" }),
      fs("dir/tracked.ts", { unstaged: "modified" }),
      fs("other.ts", { unstaged: "untracked" }),
    ];
    expect(addToVcsTargets(["/p/dir"], status)).toEqual(["/p/dir/new.ts", "/p/dir/sub/n2.ts"]);
    expect(addToVcsTargets(["/p/dir/tracked.ts", "/p/other.ts"], status)).toEqual(["/p/other.ts"]);
    expect(addToVcsTargets(["/p/di"], status)).toEqual([]);
  });
});

describe("Undo Commit", () => {
  it("is offered for the latest non-merge commit only", () => {
    expect(undoCommitProblem(commit("c3", ["c2"]), info())).toBeNull();
    expect(undoCommitProblem(commit("c2", ["c1"]), info())).toMatch(/latest commit/);
    expect(undoCommitProblem(commit("c3", ["c2", "x"]), info())).toMatch(/merge commit/);
    expect(undoCommitProblem(commit("c3", ["c2"]), info({ operation: "rebase" }))).toMatch(/rebase is in progress/);
    expect(undoCommitProblem(commit("c3"), info())).toBeNull();
    expect(undoCommitProblem(commit("c3"), info({ head: null }))).toMatch(/detached/);
  });

  it("warns when HEAD is already pushed", () => {
    expect(headPushed(info({ upstream: "origin/main", ahead: 0 }))).toBe(true);
    expect(headPushed(info({ upstream: "origin/main", ahead: 1 }))).toBe(false);
    expect(headPushed(info())).toBe(false);
  });
});

describe("interactive rebase plan", () => {
  it("reorders Git's real commands and preserves comments, abbreviations and line endings", () => {
    const text = "p abcd # A\r\n\r\n  f -C 1234 # amend! A\r\n# Git instructions\r\n";
    const data = [
      {
        kind: "commit",
        line: 0,
        action: "pick",
        id: "abcd0000",
        revision: "abcd",
        author: "A",
        summary: "A",
        message: "A\n\nBody",
      },
      {
        kind: "commit",
        line: 2,
        action: "fixup",
        fixupMessage: "replace",
        id: "12340000",
        revision: "1234",
        author: "B",
        summary: "amend! A",
        message: "amend! A\n\nReplacement\n\n# Details",
      },
    ] as const;
    const rows = nativePlanRows(data);
    expect(nativePlanReply(text, data, rows)).toEqual({ text, rewords: {} });
    const edited = setRebaseRowAction(rows, new Set(["12340000"]), "fixup", "edit");
    expect(rebaseRowsMatch(rows, edited)).toBe(false);
    expect(nativePlanReply(text, data, edited).text).toBe(text.replace("f -C", "f -c"));
    const plain = setRebaseRowAction(rows, new Set(["12340000"]), "fixup");
    expect(nativePlanReply(text, data, plain).text).toBe(text.replace("f -C", "f"));
    const rewordedRoot = setRebaseRowAction(rows, new Set(["abcd0000"]), "reword");
    expect(nativePlanReply(text, data, rewordedRoot)).toEqual({
      text: "reword abcd # A\r\n\r\n  f 1234 # amend! A\r\n# Git instructions\r\n",
      rewords: { abcd0000: "Replacement\n\n# Details" },
    });
    const moved = moveRebaseRows(rows, new Set(["12340000"]), -1);
    expect(moved[0]?.action).toBe("pick");
    if (moved[0]?.action === "pick") moved[0] = { ...moved[0], action: "reword", message: "Prepared message" };
    expect(nativePlanProblem(moved)).toBeNull();
    expect(nativePlanReply(text, data, moved)).toEqual({
      text: "  reword 1234 # amend! A\r\n\r\np abcd # A\r\n# Git instructions\r\n",
      rewords: { "12340000": "Prepared message" },
    });
  });

  it("moves a ref update through command slots while preserving its name and excluding it from commit actions", () => {
    const text = "p a111 # A\n  u refs/heads/review\n\np b222 # B\n# Help\n";
    const plan = [
      {
        kind: "commit",
        line: 0,
        action: "pick",
        id: "a1110000",
        revision: "a111",
        author: "A",
        summary: "A",
        message: "A",
      },
      { kind: "updateRef", line: 1, reference: "refs/heads/review" },
      {
        kind: "commit",
        line: 3,
        action: "pick",
        id: "b2220000",
        revision: "b222",
        author: "B",
        summary: "B",
        message: "B",
      },
    ] as const;
    const rows = nativePlanRows(plan);
    const key = rebaseRowKey(rows[1]!);
    const moved = moveRebaseRows(rows, new Set([key]), 1);
    expect(nativePlanReply(text, plan, moved).text).toBe("p a111 # A\np b222 # B\n\n  u refs/heads/review\n# Help\n");
    expect(setRebaseRowAction(rows, new Set(rows.map(rebaseRowKey)), "drop").map((row) => row.action)).toEqual([
      "drop",
      "updateRef",
      "drop",
    ]);
    expect(combineRebaseRows(rows, new Set(rows.map(rebaseRowKey)), "squash").rows).toBe(rows);
    expect(nativePlanProblem([rows[1]!, { ...initialRows([commit("x")])[0]!, action: "fixup" }])).toMatch(/fixed up/);
  });
  const history = [commit("c4", ["c3"]), commit("c3", ["c2"]), commit("c2", ["c1"]), commit("c1")];

  it("takes the commits from the target to HEAD, oldest first", () => {
    const range = rebaseRange(history[2]!, history);
    expect(range).toEqual({ base: "c1", commits: [history[2], history[1], history[0]] });
    expect(rebaseRange(history[3]!, history)).toMatchObject({ base: null });
    expect(rebaseRange(commit("zz", ["c1"]), history)).toEqual({ error: "The commit is not in the current branch" });
    const merged = [commit("m", ["c2", "x"]), ...history.slice(2)];
    expect(rebaseRange(history[2]!, merged)).toMatchObject({ error: expect.stringMatching(/merge commits/) });
  });

  it("validates, reorders and serialises the plan", () => {
    const commits = [history[2]!, history[1]!, history[0]!];
    let rows = initialRows(commits);
    expect(planIsNoop(rows, commits)).toBe(true);
    expect(planProblem(rows)).toBeNull();
    rows = moveRebaseRows(rows, new Set(["c4"]), -1).filter((row) => row.action !== "updateRef");
    expect(rows.map(rebaseRowKey)).toEqual(["c2", "c4", "c3"]);
    expect(moveRebaseRows(rows, new Set(["c2"]), -1)).toBe(rows);
    expect(planIsNoop(rows, commits)).toBe(false);

    rows = rows.map((r, i) => (i === 0 ? { ...r, action: "squash" as const } : r));
    expect(planProblem(rows)).toMatch(/first commit cannot be squashed/);
    rows = rows.map((r, i) => (i === 0 ? { ...r, action: "drop" as const } : r));
    expect(planProblem(rows)).toBeNull();
    rows = rows.map((r, i) => (i === 1 ? { ...r, action: "fixup" as const } : r));
    expect(planProblem(rows)).toMatch(/fixed up/);
    rows = rows.map((r, i) => (i === 1 ? { ...r, action: "reword" as const, message: "  " } : r));
    expect(planProblem(rows)).toMatch(/needs a message/);
    rows = rows.map((r, i) => (i === 1 ? { ...r, message: " new message " } : r));
    expect(toEntries(rows)).toEqual([
      { commit: "c2", action: "drop", message: null },
      { commit: "c4", action: "reword", message: "new message" },
      { commit: "c3", action: "pick", message: null },
    ]);
    expect(planProblem(rows.map((r) => ({ ...r, action: "drop" as const })))).toMatch(/At least one/);
  });

  it("moves noncontiguous selections without changing the relative order of any selected rows", () => {
    const rows = initialRows(["a", "b", "c", "d", "e"].map((id) => commit(id)));
    const selected = new Set(["b", "c", "e"]);
    const moved = moveRebaseRows(rows, selected, -1);
    expect(moved.map(rebaseRowKey)).toEqual(["b", "c", "a", "e", "d"]);
    expect(moveRebaseRows(moved, selected, 1)).toEqual(rows);
    expect(moveRebaseRows(rows, selected, 1)).toBe(rows);
  });

  it("moves roots with all their fixups and crosses neighboring groups intact", () => {
    const rows = initialRows([
      commit("a"),
      commit("b"),
      commit("b1", [], "fixup! b"),
      commit("c"),
      commit("c1", [], "squash! c"),
    ]);
    const moved = (ids: string[], delta: -1 | 1) => moveRebaseRows(rows, new Set(ids), delta).map(rebaseRowKey);
    expect(moved(["b"], -1)).toEqual(["b", "b1", "a", "c", "c1"]);
    expect(moved(["b", "b1"], 1)).toEqual(["a", "c", "c1", "b", "b1"]);
    expect(moved(["a"], 1)).toEqual(["b", "b1", "a", "c", "c1"]);
    expect(moveRebaseRows(rows, new Set(["c"]), 1)).toBe(rows);
  });

  it("keeps a child joined when reordering siblings and makes it a pick across a group boundary", () => {
    const rows = initialRows([
      commit("a"),
      commit("b"),
      commit("x", [], "fixup! b"),
      commit("y", [], "squash! b"),
      commit("c"),
    ]);
    const moved = (id: string, delta: -1 | 1) =>
      moveRebaseRows(rows, new Set([id]), delta).map((r) => [rebaseRowKey(r), r.action].join(":"));
    expect(moved("y", -1)).toEqual(["a:pick", "b:pick", "y:squash", "x:fixup", "c:pick"]);
    expect(moved("x", -1)).toEqual(["a:pick", "x:pick", "b:pick", "y:squash", "c:pick"]);
    expect(moved("y", 1)).toEqual(["a:pick", "b:pick", "x:fixup", "c:pick", "y:pick"]);
  });

  it("combines noncontiguous rows, including existing dependent fixups, at the first selection", () => {
    const rows = initialRows([commit("a"), commit("b"), commit("c"), commit("d", [], "fixup! c"), commit("e")]);
    const { rows: combined } = combineRebaseRows(rows, new Set(["a", "c"]), "fixup");
    expect(combined.map((r) => [rebaseRowKey(r), r.action])).toEqual([
      ["a", "pick"],
      ["c", "fixup"],
      ["d", "fixup"],
      ["b", "pick"],
      ["e", "pick"],
    ]);
    expect(combineRebaseRows(combined, new Set(["c", "d"]), "squash").rows).toBe(combined);
    const squash = combineRebaseRows(combined, new Set(["d", "e"]), "squash");
    expect(squash.messageCommit).toBe("a");
    expect(squash.rows.map((r) => [rebaseRowKey(r), r.action])).toEqual([
      ["a", "reword"],
      ["c", "fixup"],
      ["d", "fixup"],
      ["e", "fixup"],
      ["b", "pick"],
    ]);
    expect(squash.rows[0]).toMatchObject({ message: "a\n\n\ne" });
    expect(toEntries(squash.rows)).toEqual([
      { commit: "a", action: "pick", message: null },
      { commit: "c", action: "fixup", message: null },
      { commit: "d", action: "fixup", message: null },
      { commit: "e", action: "fixup", message: "a\n\n\ne" },
      { commit: "b", action: "pick", message: null },
    ]);
    expect(combinedCommitMessage(["Subject\n\nBody", "fixup! Subject\n\n# Note", "Subject\n\nBody"])).toBe(
      "Subject\n\nBody\n\n\n# Note",
    );
    expect(setRebaseRowAction(squash.rows, new Set(["a"]), "drop").map((r) => r.action)).toEqual([
      "drop",
      "drop",
      "drop",
      "drop",
      "pick",
    ]);
    const detached = setRebaseRowAction(squash.rows, new Set(["c"]), "pick");
    expect(detached.map((r) => [rebaseRowKey(r), r.action])).toEqual([
      ["a", "reword"],
      ["d", "fixup"],
      ["e", "fixup"],
      ["c", "pick"],
      ["b", "pick"],
    ]);
  });

  it("builds single-commit plans for Edit Commit Message and Drop Commit", () => {
    const range = { base: "c1", commits: [history[2]!, history[1]!] };
    expect(singleCommitPlan(range, "c3", "reword", "msg\n")).toEqual([
      { commit: "c2", action: "pick", message: null },
      { commit: "c3", action: "reword", message: "msg" },
    ]);
    expect(singleCommitPlan(range, "c2", "drop").map((e) => e.action)).toEqual(["drop", "pick"]);
  });

  it("autosquashes fixup! / squash! commits after their target", () => {
    const commits = [
      commit("a1", [], "Add parser"),
      commit("b2", ["a1"], "Add lexer"),
      commit("c3", ["b2"], "fixup! Add parser"),
      commit("d4", ["c3"], "squash! Add lexer"),
      commit("e5", ["d4"], "fixup! fixup! Add parser"),
      commit("f6", ["e5"], "fixup! Unknown"),
    ];
    const rows = initialRows(commits);
    expect(rows.map((r) => `${r.action}:${r.commit.id}`)).toEqual([
      "pick:a1",
      "fixup:c3",
      "fixup:e5",
      "pick:b2",
      "squash:d4",
      "pick:f6",
    ]);
    expect(planIsNoop(rows, commits)).toBe(false);
  });

  it("squashes selected commits into the oldest one's position", () => {
    const range = { base: "c1", commits: [history[2]!, history[1]!, history[0]!] };
    expect(squashPlan(range, new Set(["c2", "c4"]), " merged \n")).toEqual([
      { commit: "c2", action: "pick", message: null },
      { commit: "c4", action: "squash", message: "merged" },
      { commit: "c3", action: "pick", message: null },
    ]);
  });
});

describe("log ordering and staleness", () => {
  it("orders commits by their position in the log, not by date", () => {
    const log = [commit("new"), commit("mid"), commit("old")];
    const picked = [
      { ...log[2]!, timeMs: 3 },
      { ...log[0]!, timeMs: 1 },
    ];
    expect(newestFirst(picked, log).map((c) => c.id)).toEqual(["new", "old"]);
    expect(newestFirst([commit("a"), { ...commit("b"), timeMs: 5 }], []).map((c) => c.id)).toEqual(["b", "a"]);
  });

  it("changes the refs signature when HEAD or any branch tip moves", () => {
    const base = refsSignature(info(), [branch("main", "c3"), branch("origin/main", "c3", true)]);
    expect(refsSignature(info(), [branch("origin/main", "c3", true), branch("main", "c3")])).toBe(base);
    expect(
      refsSignature(info({ headCommit: "c2" }), [branch("main", "c2"), branch("origin/main", "c3", true)]),
    ).not.toBe(base);
    expect(refsSignature(info(), [branch("main", "c3"), branch("origin/main", "c4", true)])).not.toBe(base);
    expect(refsSignature(info(), [branch("main", "c3")])).not.toBe(base);
  });
});

describe("status refresh", () => {
  beforeEach(() => {
    vcsStatus.mockReset();
    branchInfo.mockReset().mockImplementation(() => info());
    vcsRoots.mockReset().mockImplementation(() => [{ root: "/p", operation: null }]);
    useVcs.setState({ available: true, branchesLoaded: false, stashesLoaded: false, status: [] });
  });

  afterEach(() => {
    branchInfo.mockReset().mockImplementation(() => info());
    vcsRoots.mockReset().mockImplementation(() => [{ root: "/p", operation: null }]);
  });

  it("does not leave another repository's branch metadata selected after a failed refresh", async () => {
    const first = "/p/a";
    const second = "/p/b";
    useVcs.setState({
      roots: [first, second],
      repo: first,
      branchRoot: first,
      branch: info({ head: "feature-a", operation: "rebase" }),
      operations: { [first]: "rebase" },
      status: [fs("a/committed.ts", { staged: "modified" })],
    });
    vcsRoots.mockReturnValue([
      { root: first, head: "feature-a", operation: null, kind: "git" },
      { root: second, head: "feature-b", operation: "rebase", kind: "git" },
    ]);
    vcsStatus.mockResolvedValue({ status: "ok", data: [] });
    branchInfo.mockImplementation((repo) => {
      if (repo === first) throw new Error("first repository refs unavailable");
      return info({ head: "feature-b", operation: "rebase" });
    });

    await refreshNow();
    expect(useVcs.getState()).toMatchObject({
      repo: first,
      branchRoot: first,
      branch: { head: "feature-a" },
      status: [],
      error: "first repository refs unavailable",
    });

    branchInfo.mockReturnValueOnce(info({ head: "feature-a" }));
    await refreshNow();
    await vi.waitFor(() =>
      expect(useVcs.getState()).toMatchObject({ repo: second, branchRoot: second, branch: { head: "feature-b" } }),
    );
  });

  it("keeps newly discovered worktree rows routed to their repository when metadata fails", async () => {
    const first = "/p";
    const second = "/p/sub";
    useVcs.setState({ roots: [first], repo: first, branchRoot: first, branch: info(), operations: {} });
    vcsRoots.mockReturnValue([
      { root: first, head: "main", operation: null, kind: "git" },
      { root: second, head: "main", operation: null, kind: "git" },
    ]);
    vcsStatus.mockResolvedValue({
      status: "ok",
      data: [fs("sub/main.ts", { relPath: "main.ts", unstaged: "modified" })],
    });
    branchInfo.mockImplementation(() => {
      throw new Error("selected repository refs unavailable");
    });

    await refreshNow();
    const state = useVcs.getState();
    expect(state).toMatchObject({ repo: first, branchRoot: first, kinds: { [first]: "git", [second]: "git" } });
    expect(state.status.map((f) => f.path)).toEqual([second + "/main.ts"]);
    expect(commitRepos(state.status, state.roots, state.repo)).toEqual([second]);
  });

  it("a refresh requested while one is running resolves only after a newer refresh", async () => {
    let release: (v: unknown) => void = () => {};
    vcsStatus
      .mockImplementationOnce(() => new Promise((r) => (release = r)))
      .mockImplementationOnce(async () => ({ status: "ok", data: [fs("after.ts", { unstaged: "modified" })] }));
    const first = refreshNow();
    await Promise.resolve();
    // An operation finished while the first refresh was in flight.
    const second = refreshNow();
    const third = refreshNow();
    expect(third).toBe(second);
    release({ status: "ok", data: [fs("before.ts", { unstaged: "modified" })] });
    await first;
    await second;
    expect(useVcs.getState().status.map((f) => f.relPath)).toEqual(["after.ts"]);
    expect(vcsStatus).toHaveBeenCalledTimes(2);
  });
});

type Notice = { level: string; title: string; body?: unknown; actions?: Array<{ label: string; run: () => void }> };

describe("multi-repository remote failure formatting", () => {
  it("extracts the primary error line without its fatal/error prefix", () => {
    const multiRemoteStderr = [
      "fatal: unable to access 'https://example.com/a.git/': The requested URL returned error: 999",
      "error: could not fetch origin",
      "fatal: unable to access 'https://example.com/b.git/': The requested URL returned error: 999",
      "error: could not fetch upstream",
    ].join("\n");
    expect(summarizeRepoError(multiRemoteStderr)).toBe(
      "unable to access 'https://example.com/a.git/': The requested URL returned error: 999",
    );
    expect(summarizeRepoError("error: RPC failed; HTTP 502")).toBe("RPC failed; HTTP 502");
    expect(summarizeRepoError("  Connection reset by peer  ")).toBe("Connection reset by peer");
  });

  it("bounds the failures to 4 repositories plus a count of the others", () => {
    const two = [
      { name: "chb", message: "fatal: unable to access 'https://example/chb.git/': error 999" },
      { name: "ecs", message: "fatal: unable to access 'https://example/ecs.git/': error 999" },
    ];
    expect(formatRemoteFailures(two)).toBe(
      "chb: unable to access 'https://example/chb.git/': error 999\necs: unable to access 'https://example/ecs.git/': error 999",
    );
    const five = Array.from({ length: 5 }, (_, i) => ({
      name: `repo-${i + 1}`,
      message: `fatal: network unreachable (${i + 1})`,
    }));
    expect(formatRemoteFailures(five)).toBe(
      [
        "repo-1: network unreachable (1)",
        "repo-2: network unreachable (2)",
        "repo-3: network unreachable (3)",
        "repo-4: network unreachable (4)",
        "…and 1 more repository",
      ].join("\n"),
    );
    const sixteen = Array.from({ length: 16 }, (_, i) => ({
      name: `repo-${i + 1}`,
      message: `fatal: unable to access 'https://example/repo-${i + 1}.git/': error 999\nerror: could not fetch origin`,
    }));
    const formatted = formatRemoteFailures(sixteen);
    expect(formatted.split("\n")).toHaveLength(5);
    expect(formatted).toContain("…and 12 more repositories");
  });

  it("summarizes a 16-repository fetch failure in the balloon, keeps the full output, and opens the Git console", async () => {
    clearConsole();
    vcsStatus.mockResolvedValue({ status: "ok", data: [] });
    const repos = Array.from({ length: 16 }, (_, i) => `/p/repo-${i + 1}`);
    useVcs.setState({ available: true, root: "/p", roots: repos, repo: repos[0]!, remoteBusy: null });
    vcsRemote.mockReset().mockImplementation(async (repo: string) => ({
      status: "error",
      error: {
        code: "git",
        message: `fatal: unable to access 'https://example/${repo.slice(3)}.git/': The requested URL returned error: 999\nerror: could not fetch origin`,
      },
    }));
    const notified: Notice[] = [];
    provideNotificationService({ notify: (n) => void notified.push(n) });
    // The balloon's console action runs upstream's Show Git Console action.
    const showConsole = vi.fn();
    const unregister = registerActions([{ id: "vcs.showConsole", title: "Show Git Console", run: showConsole }]);

    expect(await runRemote({ op: "fetch" }, "16 repositories", repos)).toBe(false);

    const error = notified.at(-1)!;
    expect(error).toMatchObject({ level: "error", title: "Fetch failed" });
    expect(String(error.body).split("\n")).toEqual([
      "repo-1: unable to access 'https://example/repo-1.git/': The requested URL returned error: 999",
      "repo-2: unable to access 'https://example/repo-2.git/': The requested URL returned error: 999",
      "repo-3: unable to access 'https://example/repo-3.git/': The requested URL returned error: 999",
      "repo-4: unable to access 'https://example/repo-4.git/': The requested URL returned error: 999",
      "…and 12 more repositories",
    ]);
    // The full output stays available: in lastRemoteFailure() and once per repository in the console.
    expect(lastRemoteFailure()?.split("\n")).toHaveLength(32);
    expect(useVcsConsole.getState().lines.filter((l) => l.kind === "err")).toHaveLength(32);

    error.actions!.find((a) => a.label === "Show Git Console")!.run();
    await waitFor(() => expect(showConsole).toHaveBeenCalledTimes(1));
    unregister();
  });
});

describe("Update Project and Push scoped to repositories", () => {
  const ROOTS = ["/p/a", "/p/b", "/p/c"];
  const outgoing = { ...commit("o1"), summary: "outgoing change" };

  beforeEach(() => {
    vcsStatus.mockReset().mockResolvedValue({ status: "ok", data: [] });
    vcsRemote.mockReset().mockResolvedValue({ status: "ok", data: { summary: "ok" } });
    vcsLog.mockReset().mockResolvedValue({ status: "ok", data: [outgoing] });
    branchInfo.mockReset().mockImplementation(() => info({ upstream: "origin/main" }));
    vcsRoots
      .mockReset()
      .mockReturnValue(ROOTS.map((root) => ({ root, operation: null, head: "main", headCommit: "c3" })));
    provideNotificationService({ notify: () => {} });
    useProject.setState({ settings: { vcs: { confirmation: { showUpdateOptions: false } } } });
    useVcs.setState({
      available: true,
      root: "/p",
      roots: ROOTS,
      repo: "/p/a",
      branch: info({ upstream: "origin/main" }),
      remoteBusy: null,
    });
  });

  const pulled = () => vcsRemote.mock.calls.map(([repo, op]) => [repo, op]);

  it("Update Project without the options dialog pulls at once in the one chosen repository", async () => {
    render(createElement(VcsDialogHost));
    showUpdateDialog({ repo: "/p/b" });
    await waitFor(() => expect(pulled()).toEqual([["/p/b", { op: "updateProjectBranch", rebase: false }]]));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("pulls only the chosen subset, with the configured update method", async () => {
    useProject.setState({
      settings: { vcs: { git: { updateMethod: "rebase" }, confirmation: { showUpdateOptions: false } } },
    });
    showUpdateDialog({ repos: ["/p/a", "/p/c"] });
    await waitFor(() =>
      expect(pulled()).toEqual([
        ["/p/a", { op: "updateProjectBranch", rebase: true }],
        ["/p/c", { op: "updateProjectBranch", rebase: true }],
      ]),
    );
  });

  it("without a target updates every repository", async () => {
    showUpdateDialog();
    await waitFor(() => expect(pulled().map(([repo]) => repo)).toEqual(ROOTS));
  });

  it("the Update Project dialog keeps the chosen repository", async () => {
    useProject.setState({ settings: { vcs: { confirmation: { showUpdateOptions: true } } } });
    render(createElement(VcsDialogHost));
    showUpdateDialog({ repo: "/p/c" });
    const dialog = await screen.findByRole("dialog", { name: "Update Project" });
    fireEvent.click(within(dialog).getByRole("button", { name: "OK" }));
    await waitFor(() => expect(pulled()).toEqual([["/p/c", { op: "updateProjectBranch", rebase: false }]]));
  });

  it("Push for a subset lists and pushes only those repositories", async () => {
    render(createElement(VcsDialogHost));
    void showPushDialog({ repositories: ["/p/a", "/p/c"] });
    // Upstream refreshes first (a placeholder dialog), then shows the push dialog. Its repository rows
    // hold the name with the branch and target (`a main→origin/…`).
    const dialog = () => screen.getByRole("dialog", { name: "Push Commits" });
    const repositoryRows = () =>
      within(dialog())
        .queryAllByRole("treeitem")
        .map((row) => row.textContent ?? "")
        .filter((text) => text.includes("→"));
    await waitFor(() => expect(repositoryRows()).toEqual([expect.stringMatching(/^a/), expect.stringMatching(/^c/)]));
    expect(vcsLog.mock.calls.map(([repo]) => repo).sort()).toEqual(["/p/a", "/p/c"]);
    fireEvent.click(within(dialog()).getByRole("button", { name: "Push" }));
    await waitFor(() =>
      expect(vcsRemote.mock.calls.map(([repo, op]) => [repo, (op as { op: string }).op])).toEqual([
        ["/p/a", "pushSelected"],
        ["/p/c", "pushSelected"],
      ]),
    );
  });

  // Upstream #3782 (taken in the resync): one repository of several opens the multi-repository dialog
  // restricted to it, which pushes only that repository without changing the selected one.
  it("Push for one repository opens the push dialog restricted to that repository", async () => {
    render(createElement(VcsDialogHost));
    const selected = useVcs.getState().repo;
    void showPushDialog({ repo: "/p/b" });
    const dialog = await screen.findByRole("dialog", { name: "Push Commits to b" });
    expect(useVcs.getState().repo).toBe(selected);
    await within(dialog).findByText("outgoing change");
    expect(vcsLog.mock.calls.map(([repo]) => repo)).toEqual(["/p/b"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Push" }));
    await waitFor(() =>
      expect(vcsRemote.mock.calls.map(([repo, op]) => [repo, (op as { op: string }).op])).toEqual([
        ["/p/b", "pushSelected"],
      ]),
    );
  });
});

describe("Git dialogs: repository picker", () => {
  const ROOTS = ["/p/a", "/p/b", "/p/c"];

  beforeEach(() => {
    vcsStatus.mockReset().mockResolvedValue({ status: "ok", data: [] });
    vcsRemote.mockReset().mockResolvedValue({ status: "ok", data: { summary: "ok" } });
    gitCall.mockClear();
    branchInfo.mockReset().mockImplementation(() => info({ upstream: "origin/main" }));
    branchesOf
      .mockReset()
      .mockImplementation((repo) =>
        repo === "/p/a"
          ? [{ ...branch("main", "c3"), current: true }]
          : [{ ...branch("main", "c3"), current: true }, branch("feature", "c4"), branch("origin/main", "c3", true)],
      );
    remotesOf.mockReset().mockImplementation(() => [{ name: "origin", url: "https://example.com/r.git" }]);
    // Refreshes after an operation keep the three repositories.
    vcsRoots
      .mockReset()
      .mockReturnValue(ROOTS.map((root) => ({ root, operation: null, head: "main", headCommit: "c3" })));
    provideNotificationService({ notify: () => {} });
    useProject.setState({ settings: {} });
    useVcs.setState({
      available: true,
      root: "/p",
      roots: ROOTS,
      repo: "/p/a",
      branch: info({ upstream: "origin/main" }),
      remoteBusy: null,
    });
  });

  const pick = async (dialog: HTMLElement, label: string, option: RegExp) => {
    // Upstream's dialogs enable their pickers once the repository's data is loaded.
    await waitFor(() => expect(within(dialog).getByLabelText(label)).toBeEnabled());
    fireEvent.click(within(dialog).getByLabelText(label));
    fireEvent.click(await screen.findByRole("option", { name: option }));
  };
  const repoCalls = (command: string) => gitCall.mock.calls.filter(([c]) => c === command).map(([, repo]) => repo);

  it("Pull pulls into the picked repository", async () => {
    render(createElement(VcsDialogHost));
    showPullDialog();
    const dialog = await screen.findByRole("dialog", { name: /^Pull to/ });
    await pick(dialog, "Repository", /^b/);
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Pull" })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Pull" }));
    await waitFor(() =>
      expect(vcsRemote.mock.calls.map(([repo, op]) => [repo, (op as { op: string }).op])).toEqual([
        ["/p/b", "pullFrom"],
      ]),
    );
  });

  it("Merge offers and merges the picked repository's branches", async () => {
    render(createElement(VcsDialogHost));
    showMergeDialog();
    const dialog = await screen.findByRole("dialog", { name: /^Merge into/ });
    await pick(dialog, "Repository", /^b/);
    await pick(dialog, "Branch to merge", /^feature/);
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Merge" })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Merge" }));
    await waitFor(() => expect(repoCalls("merge")).toEqual(["/p/b"]));
    // Upstream merges the full ref.
    expect(gitCall.mock.calls.find(([c]) => c === "merge")?.[2]).toEqual(["refs/heads/feature"]);
  });

  it("Rebase rebases the picked repository", async () => {
    render(createElement(VcsDialogHost));
    showRebaseDialog();
    const dialog = await screen.findByRole("dialog", { name: /^Rebase/ });
    await pick(dialog, "Repository", /^c/);
    await pick(dialog, "Upstream", /^feature/);
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Rebase" })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole("button", { name: "Rebase" }));
    await waitFor(() => expect(repoCalls("rebase")).toEqual(["/p/c"]));
  });

  it("Stash stashes the picked repository's changes", async () => {
    render(createElement(VcsDialogHost));
    void stashChanges();
    const dialog = await screen.findByRole("dialog", { name: "Stash" });
    await pick(dialog, "Repository", /^b/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Create Stash" }));
    await waitFor(() => expect(repoCalls("stash")).toEqual(["/p/b"]));
  });

  it("New Worktree creates the worktree of the picked repository", async () => {
    render(createElement(VcsDialogHost));
    showNewWorktree();
    let dialog = await screen.findByRole("dialog", { name: "New Worktree" });
    await pick(dialog, "Repository", /^c/);
    // Upstream's dialog is rebuilt for the picked repository.
    dialog = await screen.findByRole("dialog", { name: "New Worktree" });
    await pick(dialog, "Check out", /^feature/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(repoCalls("addWorktree")).toEqual(["/p/c"]));
    // Upstream v0.1.55 checks out a branch no worktree uses as it is (no new branch); it added the
    // .worktreeinclude copy and setup script arguments after these.
    const added = gitCall.mock.calls.find(([c]) => c === "addWorktree");
    expect(added?.slice(2, 5)).toEqual(["/p/c-feature", "feature", null]);
  });

  it("Manage Remotes groups remotes by repository and adds a remote to the chosen one", async () => {
    remotesOf.mockImplementation((repo) =>
      repo === "/p/a" ? [{ name: "origin", url: "https://example.com/a.git" }] : [],
    );
    render(createElement(VcsDialogHost));
    showManageRemotes("/p/b");
    const dialog = await screen.findByRole("dialog", { name: "Git Remotes" });
    await within(dialog).findByText("https://example.com/a.git");
    for (const name of ["a", "b", "c"]) expect(within(dialog).getByRole("group", { name })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Add Remote…" }));
    const define = await screen.findByRole("dialog", { name: "Define Remote" });
    fireEvent.change(within(define).getByLabelText("URL"), { target: { value: "https://example.com/b.git" } });
    fireEvent.click(within(define).getByRole("button", { name: "OK" }));
    await waitFor(() =>
      expect(gitCall.mock.calls.filter(([c]) => c === "editRemote").map(([, ...rest]) => rest)).toEqual([
        ["/p/b", { op: "add", name: "origin", url: "https://example.com/b.git" }],
      ]),
    );
  });

  describe("Git actions resolve their argument to repositories", () => {
    let off: () => void = () => {};
    beforeEach(() => {
      off = registerVcsActions();
      setContext("vcsAvailable", true);
      useProject.setState({ settings: { vcs: { confirmation: { showUpdateOptions: false } } } });
    });
    afterEach(() => off());
    const fetched = () => vcsRemote.mock.calls.map(([repo]) => repo);

    it("a file opens Merge in its repository", async () => {
      render(createElement(VcsDialogHost));
      await executeAction("vcs.merge", "/p/b/src/x.ts");
      const dialog = await screen.findByRole("dialog", { name: /^Merge into/ });
      await pick(dialog, "Branch to merge", /^feature/);
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Merge" })).toBeEnabled());
      fireEvent.click(within(dialog).getByRole("button", { name: "Merge" }));
      await waitFor(() => expect(repoCalls("merge")).toEqual(["/p/b"]));
    });

    it("a folder holding repositories fetches each of them, a repository folder only itself", async () => {
      await executeAction("vcs.fetch", "/p");
      await waitFor(() => expect(fetched()).toEqual(ROOTS));
      vcsRemote.mockClear();
      await executeAction("vcs.fetch", "/p/c");
      await waitFor(() => expect(fetched()).toEqual(["/p/c"]));
    });

    it("selected files update their repositories only", async () => {
      await executeAction("vcs.update", ["/p/a/x.ts", "/p/c/y.ts"]);
      await waitFor(() => expect(fetched()).toEqual(["/p/a", "/p/c"]));
    });

    it("a single-repository project keeps the default target", async () => {
      vcsRoots.mockReturnValue([{ root: "/p", operation: null, head: "main", headCommit: "c3" }]);
      useVcs.setState({ roots: ["/p"], repo: "/p" });
      await executeAction("vcs.fetch", "/p/src/x.ts");
      await waitFor(() => expect(fetched()).toEqual(["/p"]));
    });
  });

  it("shows no picker for a single repository", async () => {
    useVcs.setState({ roots: ["/p"], repo: "/p" });
    render(createElement(VcsDialogHost));
    showMergeDialog();
    const dialog = await screen.findByRole("dialog", { name: /^Merge into/ });
    expect(within(dialog).queryByLabelText("Repository")).not.toBeInTheDocument();
  });
});
