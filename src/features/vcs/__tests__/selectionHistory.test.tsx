/**
 * History for Selection: the fork's dialog fed by the backend's `git log -L` history
 * (renames, Local Changes) and its client-side tracking when the backend fails.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { BlockHistory, BlockRevision, Commit } from "@/bindings";

const vcsLog = vi.fn();
const vcsFileAt = vi.fn();
const vcsCommitFiles = vi.fn();
const vcsBlockHistory = vi.fn();
const cancelRequest = vi.fn();
const fsReadText = vi.fn();
const openDiff = vi.fn();
const editors = vi.hoisted(() => new Map<string, { ctx: { path: string }; view: { state: unknown } }>());

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      vcsLog: (...args: unknown[]) => vcsLog(...args),
      vcsFileAt: (...args: unknown[]) => vcsFileAt(...args),
      vcsCommitFiles: (...args: unknown[]) => vcsCommitFiles(...args),
      vcsBlockHistory: (...args: unknown[]) => vcsBlockHistory(...args),
      cancelRequest: (id: number) => cancelRequest(id),
      fsReadText: (path: string) => fsReadText(path),
    },
  };
});

vi.mock("@/editor/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/editor/api")>();
  return {
    ...real,
    editorsFor: (path: string) => (editors.has(path) ? [editors.get(path)] : []),
    activeEditor: () => undefined,
  };
});

vi.mock("../diffInput", async (importOriginal) => {
  const real = await importOriginal<typeof import("../diffInput")>();
  return { ...real, openDiff: (...args: unknown[]) => openDiff(...args) };
});

vi.mock("../DiffEditor", async (importOriginal) => {
  const real = await importOriginal<typeof import("../DiffEditor")>();
  type Side = { label?: string; text?: string; firstLine?: number };
  return {
    ...real,
    DiffEditor: ({ input }: { input: { data: { left: Side; right: Side } } }) => {
      const { left, right } = input.data;
      return (
        <div data-testid="excerpt">
          {`${left.label}@${left.firstLine}: ${left.text}| ${right.label}@${right.firstLine}: ${right.text}`}
        </div>
      );
    },
  };
});

import {
  SelectionHistoryDialog,
  localFromBlockHistory,
  mergeBlockHistory,
  resolveSelectionTarget,
} from "../SelectionHistory";
import { useVcs } from "../store";

const ok = (data: unknown) => Promise.resolve({ status: "ok", data });
const fail = (message: string) => Promise.resolve({ status: "error", error: { kind: "internal", message } });

function commit(id: string, summary: string, parent: string | null, historyPath: string): Commit {
  return {
    id: id.repeat(40),
    shortId: id.repeat(7),
    parents: parent ? [parent.repeat(40)] : [],
    historyPath,
    author: "Ada",
    email: "ada@example.com",
    committer: "Ada",
    committerEmail: "ada@example.com",
    timeMs: 1_700_000_000_000,
    commitTimeMs: 1_700_000_000_000,
    summary,
    message: `${summary}\n\nBody of ${summary}`,
    messageTruncated: false,
    refs: [],
  };
}

function revision(id: string, summary: string, path: string, before: string, after: string, lines: [number, number]) {
  return {
    id: id.repeat(40),
    shortId: id.repeat(7),
    author: "Ada",
    email: "ada@example.com",
    timeMs: 1_700_000_000_000,
    summary,
    path,
    before,
    after,
    beforeLine: lines[0],
    afterLine: lines[1],
  } satisfies BlockRevision;
}

// a.txt: added, line 2 edited, line 5 edited, renamed to b.txt, line 3 edited (the backend's own fixture).
const COMMITS = [
  commit("e", "Shout three", "d", "b.txt"),
  commit("d", "Rename a to b", "c", "b.txt"),
  commit("c", "Shout five", "b", "a.txt"),
  commit("b", "Shout two", "a", "a.txt"),
  commit("a", "Add a", null, "a.txt"),
];
const FILES: Record<string, string> = {
  "/p/a.txt@a": "one\ntwo\nthree\nfour\nfive\n",
  "/p/a.txt@b": "one\nTWO\nthree\nfour\nfive\n",
  "/p/a.txt@c": "one\nTWO\nthree\nfour\nFIVE\n",
  "/p/b.txt@d": "one\nTWO\nthree\nfour\nFIVE\n",
  "/p/b.txt@e": "one\nTWO\nTHREE\nfour\nFIVE\n",
};
const HEAD_TEXT = FILES["/p/b.txt@e"]!;
const HISTORY: BlockHistory = {
  headLines: [1, 2],
  revisions: [
    revision("e", "Shout three", "b.txt", "TWO\nthree\n", "TWO\nTHREE\n", [1, 1]),
    revision("b", "Shout two", "a.txt", "two\nthree\n", "TWO\nthree\n", [1, 1]),
    revision("a", "Add a", "a.txt", "", "two\nthree\n", [0, 1]),
  ],
};

function editWith(text: string, from = 0, to = from) {
  const state = EditorState.create({ doc: text, selection: EditorSelection.single(from, to) });
  editors.set("/p/b.txt", { ctx: { path: "/p/b.txt" }, view: { state } });
}

function open(startLine = 2, endLine = 3) {
  return render(<SelectionHistoryDialog target={{ path: "/p/b.txt", startLine, endLine }} onClose={() => {}} />);
}

async function rows(count: number) {
  const listbox = await screen.findByRole("listbox", { name: "Selection revisions" });
  await waitFor(() => expect(within(listbox).getAllByRole("option")).toHaveLength(count));
  return within(listbox).getAllByRole("option");
}

beforeEach(() => {
  editors.clear();
  vcsLog.mockReset().mockImplementation(() => ok(COMMITS));
  vcsFileAt.mockReset().mockImplementation((path: string, rev: string) => ok(FILES[`${path}@${rev[0]}`] ?? null));
  vcsCommitFiles
    .mockReset()
    .mockImplementation((_repo: string, id: string) =>
      ok(id[0] === "d" ? [{ path: "b.txt", oldPath: "a.txt", kind: "renamed" }] : []),
    );
  vcsBlockHistory.mockReset().mockImplementation(() => ok(HISTORY));
  cancelRequest.mockReset().mockReturnValue(Promise.resolve(null));
  fsReadText.mockReset().mockImplementation(() => ok(HEAD_TEXT));
  openDiff.mockReset();
  useVcs.setState({ available: true, root: "/p", roots: ["/p"], repo: "/p" });
});

describe("selected lines", () => {
  // Upstream's cases, on the fork's target resolution (1-based lines).
  it.each([
    ["the caret line without a selection", 6, 6, [2, 2]],
    ["every line the selection touches", 7, 11, [2, 3]],
    ["a selection backwards", 11, 7, [2, 3]],
    ["not the line a selection ends at the start of", 5, 13, [2, 3]],
    ["the line itself when selecting just its start", 9, 9, [3, 3]],
  ])("%s", (_, from, to, [startLine, endLine]) => {
    editWith("zero\none\ntwo\nthree\n", from, to);
    expect(resolveSelectionTarget({ path: "/p/b.txt" })).toEqual({ path: "/p/b.txt", startLine, endLine });
  });
});

describe("History for Selection with the backend's history", () => {
  it("asks for the editor's text and the selected lines, and follows the block through a rename", async () => {
    open();
    const options = await rows(3);
    const [request, path, text, lines] = vcsBlockHistory.mock.calls[0]!;
    expect([typeof request, path, text, lines]).toEqual(["number", "/p/b.txt", HEAD_TEXT, [1, 2]]);
    expect(vcsLog).toHaveBeenCalledWith("/p", expect.objectContaining({ path: "/p/b.txt", follow: true }));
    // Edits outside the block and the pure rename are left out while "Changes only" is on.
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("Shout three"),
      expect.stringContaining("Shout two"),
      expect.stringContaining("Add a"),
    ]);
    expect(screen.getByTestId("excerpt").textContent).toBe(
      "Revision dddddddd@2: TWO\nthree| Revision eeeeeeee@2: TWO\nTHREE",
    );

    // A commit from before the rename: its block, real line numbers, message, and file name.
    fireEvent.click(options[1]!);
    expect(screen.getByTestId("excerpt").textContent).toBe(
      "Revision aaaaaaaa@2: two\nthree| Revision bbbbbbbb@2: TWO\nthree",
    );
    expect(screen.getByText(/Body of Shout two/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show Diff" }));
    expect(openDiff).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/p/b.txt",
        left: expect.objectContaining({ rev: "a".repeat(40), path: "/p/a.txt" }),
        right: expect.objectContaining({ rev: "b".repeat(40), path: "/p/a.txt" }),
      }),
    );

    // The commit that added the block: nothing before it.
    fireEvent.click(options[2]!);
    expect(screen.getByTestId("excerpt").textContent).toBe("Revision (initial)@1: | Revision aaaaaaaa@2: two\nthree");

    // "Changes only" off: the commits that left the block alone, in log order.
    fireEvent.click(screen.getByRole("checkbox", { name: "Changes only" }));
    expect((await rows(5)).map((o) => o.textContent)).toEqual(
      ["Shout three", "Rename a to b", "Shout five", "Shout two", "Add a"].map((s) => expect.stringContaining(s)),
    );
  });

  it("keeps the backend's history when the log fails, with commits made from its revisions", async () => {
    vcsLog.mockImplementation(() => fail("log failed"));
    open();
    const options = await rows(3);
    fireEvent.click(options[1]!);
    expect(screen.getByTestId("excerpt").textContent).toBe(
      "Revision bbbbbbbb^@2: two\nthree| Revision bbbbbbbb@2: TWO\nthree",
    );
    fireEvent.click(screen.getByRole("button", { name: "Show Diff" }));
    expect(openDiff.mock.calls[0]![0]).toMatchObject({
      left: { rev: `${"b".repeat(40)}^`, path: "/p/a.txt" },
      right: { rev: "b".repeat(40), path: "/p/a.txt" },
    });
  });

  it("says why there is nothing to show", async () => {
    vcsBlockHistory.mockImplementation(() => ok({ headLines: null, revisions: [] }));
    const { unmount } = open();
    await screen.findByText("These lines are not committed yet");
    unmount();
    vcsBlockHistory.mockImplementation(() => ok({ headLines: [1, 2], revisions: [] }));
    open();
    await screen.findByText("No commits changed these lines");
  });

  it("cancels the backend request still running when closed", async () => {
    const { unmount } = open();
    await rows(3);
    unmount();
    expect(cancelRequest).not.toHaveBeenCalled();
    vcsBlockHistory.mockImplementation(() => new Promise(() => {}));
    const pending = open();
    await waitFor(() => expect(vcsBlockHistory).toHaveBeenCalledTimes(2));
    pending.unmount();
    expect(cancelRequest).toHaveBeenCalledWith(vcsBlockHistory.mock.calls.at(-1)![0]);
  });
});

describe("Local Changes", () => {
  it("comes first, selected, when the editor's block differs from HEAD's", async () => {
    editWith("one\nTWO\nTHREE!\nfour\nFIVE\n");
    open();
    const options = await rows(4);
    expect(vcsBlockHistory.mock.calls[0]![2]).toBe("one\nTWO\nTHREE!\nfour\nFIVE\n");
    expect(options[0]!.textContent).toBe("Local ChangesNot Committed Yet");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("excerpt").textContent).toBe("Revision HEAD@2: TWO\nTHREE| Local Changes@2: TWO\nTHREE!");
    expect(screen.getByRole("button", { name: "Copy Revision Number" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Show Diff" }));
    expect(openDiff.mock.calls[0]![0]).toMatchObject({
      left: { type: "rev", rev: "HEAD" },
      right: { type: "worktree" },
    });

    // Compared with a commit: the commit's block against the working one.
    fireEvent.click(options[2]!, { ctrlKey: true });
    expect(screen.getByTestId("excerpt").textContent).toBe(
      "Revision bbbbbbbb@2: TWO\nthree| Local Changes@2: TWO\nTHREE!",
    );
  });

  it("is left out when the block is as in HEAD", async () => {
    editWith(HEAD_TEXT);
    open();
    expect((await rows(3))[0]!.textContent).toContain("Shout three");
  });

  it("maps the selection to HEAD's lines when lines were inserted above it", async () => {
    // Two unsaved lines at the top: lines 4..5 are HEAD's 2..3, unchanged.
    editWith(`new\nnew\n${HEAD_TEXT}`);
    vcsBlockHistory.mockImplementation(() => ok(HISTORY));
    open(4, 5);
    expect((await rows(3))[0]!.textContent).toContain("Shout three");
    expect(vcsBlockHistory.mock.calls[0]![3]).toEqual([3, 4]);
  });
});

describe("History for Selection without the backend", () => {
  it("falls back to the client-side tracking, through the rename, with Local Changes", async () => {
    vcsBlockHistory.mockImplementation(() => fail("fatal: bad range"));
    editWith("one\nTWO\nTHREE!\nfour\nFIVE\n");
    open();
    const options = await rows(4);
    expect(options.map((o) => o.textContent)).toEqual(
      ["Local Changes", "Shout three", "Shout two", "Add a"].map((s) => expect.stringContaining(s)),
    );
    expect(screen.getByTestId("excerpt").textContent).toBe("Revision HEAD@2: TWO\nTHREE| Local Changes@2: TWO\nTHREE!");
    fireEvent.click(options[2]!);
    expect(screen.getByTestId("excerpt").textContent).toBe(
      "Revision aaaaaaaa@2: two\nthree| Revision bbbbbbbb@2: TWO\nthree",
    );
    expect(screen.queryByText(/fatal: bad range/)).toBeNull();
  });

  it("shows the backend's error when the client-side tracking fails too", async () => {
    vcsBlockHistory.mockImplementation(() => fail("fatal: bad range"));
    vcsLog.mockImplementation(() => fail("log failed"));
    open();
    await screen.findByText(/fatal: bad range/);
  });
});

describe("mergeBlockHistory", () => {
  it("lists nothing when no selected line is committed", () => {
    expect(mergeBlockHistory({ headLines: null, revisions: [] }, [], [], "/p")).toEqual([]);
  });
});

describe("localFromBlockHistory", () => {
  // Upstream #6034: `git log -L` prints no patch for a merge, so the newest row can have empty sides.
  it("compares with HEAD's block, not the newest row, when that row is a merge without a diff", () => {
    const merge = revision("m", "Merge branch 'side'", "b.txt", "", "", [2, 2]);
    const history: BlockHistory = { headLines: [1, 2], head: "TWO\nTHREE\n", revisions: [merge] };
    const range = { startLine: 2, endLine: 3 };
    expect(localFromBlockHistory(history, "one\nTWO\nTHREE\n", range)).toBeNull();
    expect(localFromBlockHistory(history, "one\nTWO\nTHREE!\n", range)).toMatchObject({
      local: true,
      beforeText: "TWO\nTHREE",
      afterText: "TWO\nTHREE!",
      parentStartLine: 2,
      parentEndLine: 3,
    });
  });
});
