/**
 * History for Selection: the fork's dialog fed by the backend's `git log -L` history
 * (renames, Local Changes, diffs read on demand as in upstream #6754) and its client-side
 * tracking when the backend fails.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorSelection, EditorState } from "@codemirror/state";
import type { BlockHistory, BlockHistorySummary, BlockRevision, Commit } from "@/bindings";

const vcsLog = vi.fn();
const vcsFileAt = vi.fn();
const vcsCommitFiles = vi.fn();
const vcsBlockHistory = vi.fn();
const vcsBlockHistorySummary = vi.fn();
const vcsBlockHistoryRevisions = vi.fn();
const vcsBlockHistoryRevisionsAt = vi.fn();
const cancelRequest = vi.fn();
const fsReadText = vi.fn();
const openDiff = vi.fn();
const editors = vi.hoisted(() => new Map<string, { ctx: { path: string }; view: { state: unknown } }>());
/** Commands the connected host lacks (an older remote server). */
const unsupported = vi.hoisted(() => new Set<string>());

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
      vcsBlockHistorySummary: (...args: unknown[]) => vcsBlockHistorySummary(...args),
      vcsBlockHistoryRevisions: (...args: unknown[]) => vcsBlockHistoryRevisions(...args),
      vcsBlockHistoryRevisionsAt: (...args: unknown[]) => vcsBlockHistoryRevisionsAt(...args),
      cancelRequest: (id: number) => cancelRequest(id),
      fsReadText: (path: string) => fsReadText(path),
    },
  };
});

vi.mock("@/platform/hostCommands", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/hostCommands")>();
  return { ...real, hostSupports: (command: string) => !unsupported.has(command) };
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
  blockHistoryRows,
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

/**
 * `history` as upstream's summary: the first `eager` revisions with their diffs, the
 * others as headers (with the ranges Git followed, or none) whose diffs load on demand.
 */
function summaryOf(history: BlockHistory, eager = history.revisions.length, withRanges = true): BlockHistorySummary {
  return {
    anchor: history.headLines ? { commit: "e".repeat(40), lines: history.headLines } : null,
    head: history.head ?? null,
    diffs: history.revisions.slice(0, eager),
    rest: history.revisions.slice(eager).map((r) => ({
      id: r.id,
      shortId: r.shortId,
      author: r.author,
      email: r.email,
      timeMs: r.timeMs,
      summary: r.summary,
      ranges: withRanges ? [{ path: r.path, start: r.afterLine + 1, end: r.afterLine + 2 }] : null,
    })),
  };
}

/** The revisions of HISTORY with these ids, as the revisions commands answer. */
const revisionsOf = (ids: readonly string[]) => ok(HISTORY.revisions.filter((r) => ids.includes(r.id)));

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
  vcsBlockHistorySummary.mockReset().mockImplementation(() => ok(summaryOf(HISTORY)));
  vcsBlockHistoryRevisions
    .mockReset()
    .mockImplementation((_r: number, _p: string, _a: unknown, _i: number, ids: string[]) => revisionsOf(ids));
  vcsBlockHistoryRevisionsAt
    .mockReset()
    .mockImplementation((_r: number, _p: string, spots: { id: string }[]) => revisionsOf(spots.map((s) => s.id)));
  unsupported.clear();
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
    const [request, path, text, lines] = vcsBlockHistorySummary.mock.calls[0]!;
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
    vcsBlockHistorySummary.mockImplementation(() => ok(summaryOf({ headLines: null, revisions: [] })));
    const { unmount } = open();
    await screen.findByText("These lines are not committed yet");
    unmount();
    vcsBlockHistorySummary.mockImplementation(() => ok(summaryOf({ headLines: [1, 2], revisions: [] })));
    open();
    await screen.findByText("No commits changed these lines");
  });

  it("cancels the backend request still running when closed", async () => {
    const { unmount } = open();
    await rows(3);
    unmount();
    expect(cancelRequest).not.toHaveBeenCalled();
    vcsBlockHistorySummary.mockImplementation(() => new Promise(() => {}));
    const pending = open();
    await waitFor(() => expect(vcsBlockHistorySummary).toHaveBeenCalledTimes(2));
    pending.unmount();
    expect(cancelRequest).toHaveBeenCalledWith(vcsBlockHistorySummary.mock.calls.at(-1)![0]);
  });

  it("scrolls the row chosen with the keyboard into view", async () => {
    const scrolled: Element[] = [];
    const scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    });
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      open();
      const options = await rows(3);
      expect(scrollIntoView).not.toHaveBeenCalled();
      const listbox = screen.getByRole("listbox", { name: "Selection revisions" });
      fireEvent.keyDown(listbox, { key: "End" });
      expect(options[2]).toHaveAttribute("aria-selected", "true");
      expect(scrolled).toEqual([options[2]]);
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
      fireEvent.keyDown(listbox, { key: "ArrowUp" });
      expect(scrolled).toEqual([options[2], options[1]]);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("asks a server that predates the summary for the whole history", async () => {
    unsupported.add("vcs_block_history_summary");
    open();
    const options = await rows(3);
    expect(vcsBlockHistorySummary).not.toHaveBeenCalled();
    expect(vcsBlockHistory).toHaveBeenCalledTimes(1);
    fireEvent.click(options[1]!);
    expect(screen.getByTestId("excerpt").textContent).toBe(
      "Revision aaaaaaaa@2: two\nthree| Revision bbbbbbbb@2: TWO\nthree",
    );
    expect(vcsBlockHistoryRevisionsAt).not.toHaveBeenCalled();
  });
});

describe("History for Selection with diffs read on demand (upstream #6754)", () => {
  it("reads the next rows' diffs from their commits, and shows them with their real lines and file", async () => {
    vcsBlockHistorySummary.mockImplementation(() => ok(summaryOf(HISTORY, 1)));
    open();
    const options = await rows(3);
    expect(screen.getByTestId("excerpt").textContent).toBe(
      "Revision dddddddd@2: TWO\nthree| Revision eeeeeeee@2: TWO\nTHREE",
    );
    // Prefetched in the direction of travel: both rows below, from where Git followed the block.
    await waitFor(() => expect(vcsBlockHistoryRevisionsAt).toHaveBeenCalledTimes(1));
    const [, path, spots] = vcsBlockHistoryRevisionsAt.mock.calls[0]!;
    expect([path, spots]).toEqual([
      "/p/b.txt",
      [
        { id: "b".repeat(40), ranges: [{ path: "a.txt", start: 2, end: 3 }] },
        { id: "a".repeat(40), ranges: [{ path: "a.txt", start: 2, end: 3 }] },
      ],
    ]);
    fireEvent.click(options[1]!);
    await waitFor(() =>
      expect(screen.getByTestId("excerpt").textContent).toBe(
        "Revision aaaaaaaa@2: two\nthree| Revision bbbbbbbb@2: TWO\nthree",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Show Diff" }));
    expect(openDiff.mock.calls[0]![0]).toMatchObject({
      left: { rev: "a".repeat(40), path: "/p/a.txt" },
      right: { rev: "b".repeat(40), path: "/p/a.txt" },
    });
    expect(vcsBlockHistoryRevisions).not.toHaveBeenCalled();
  });

  it("reads from the anchor by the row's place in the backend's list when Git's ranges are unknown", async () => {
    // Local Changes first and the unchanged rows shown: the backend index stays the row's own.
    editWith("one\nTWO\nTHREE!\nfour\nFIVE\n");
    vcsBlockHistorySummary.mockImplementation(() => ok(summaryOf({ ...HISTORY, head: "TWO\nTHREE\n" }, 1, false)));
    open();
    await rows(4);
    fireEvent.click(screen.getByRole("checkbox", { name: "Changes only" }));
    const options = await rows(6);
    fireEvent.click(options[4]!);
    expect(options[4]!.textContent).toContain("Shout two");
    await waitFor(() =>
      expect(screen.getByTestId("excerpt").textContent).toBe(
        "Revision aaaaaaaa@2: two\nthree| Revision bbbbbbbb@2: TWO\nthree",
      ),
    );
    const [, path, anchor, index, commits] = vcsBlockHistoryRevisions.mock.calls[0]!;
    expect([path, anchor, index, commits]).toEqual([
      "/p/b.txt",
      { commit: "e".repeat(40), lines: [1, 2] },
      1,
      ["b".repeat(40), "a".repeat(40)],
    ]);
    expect(vcsBlockHistoryRevisionsAt).not.toHaveBeenCalled();
  });

  it("reads the row a pending row is compared with, and keeps the list when a read fails", async () => {
    editWith("one\nTWO\nTHREE!\nfour\nFIVE\n");
    vcsBlockHistorySummary.mockImplementation(() => ok(summaryOf({ ...HISTORY, head: "TWO\nTHREE\n" }, 1)));
    const first = open();
    const options = await rows(4);
    // Local Changes is selected: nothing to read yet.
    expect(screen.getByTestId("excerpt").textContent).toBe("Revision HEAD@2: TWO\nTHREE| Local Changes@2: TWO\nTHREE!");
    expect(vcsBlockHistoryRevisionsAt).not.toHaveBeenCalled();
    fireEvent.click(options[2]!, { ctrlKey: true });
    await waitFor(() =>
      expect(screen.getByTestId("excerpt").textContent).toBe(
        "Revision bbbbbbbb@2: TWO\nthree| Local Changes@2: TWO\nTHREE!",
      ),
    );
    expect(vcsBlockHistoryRevisionsAt.mock.calls[0]![2]).toEqual([
      expect.objectContaining({ id: "b".repeat(40) }),
      expect.objectContaining({ id: "a".repeat(40) }),
    ]);

    first.unmount();
    vcsBlockHistoryRevisionsAt.mockImplementation(() => fail("fatal: bad object"));
    open();
    fireEvent.click((await rows(4))[3]!);
    expect(await screen.findByText("fatal: bad object")).toBeTruthy();
    expect(await rows(4)).toHaveLength(4);
  });

  it("cancels a diff still being read when closed", async () => {
    vcsBlockHistorySummary.mockImplementation(() => ok(summaryOf(HISTORY, 1)));
    vcsBlockHistoryRevisionsAt.mockImplementation(() => new Promise(() => {}));
    const { unmount } = open();
    await rows(3);
    await waitFor(() => expect(vcsBlockHistoryRevisionsAt).toHaveBeenCalledTimes(1));
    unmount();
    expect(cancelRequest).toHaveBeenCalledWith(vcsBlockHistoryRevisionsAt.mock.calls[0]![0]);
  });
});

describe("Local Changes", () => {
  it("comes first, selected, when the editor's block differs from HEAD's", async () => {
    editWith("one\nTWO\nTHREE!\nfour\nFIVE\n");
    open();
    const options = await rows(4);
    expect(vcsBlockHistorySummary.mock.calls[0]![2]).toBe("one\nTWO\nTHREE!\nfour\nFIVE\n");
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
    open(4, 5);
    expect((await rows(3))[0]!.textContent).toContain("Shout three");
    expect(vcsBlockHistorySummary.mock.calls[0]![3]).toEqual([3, 4]);
  });
});

describe("History for Selection without the backend", () => {
  it("falls back to the client-side tracking, through the rename, with Local Changes", async () => {
    vcsBlockHistorySummary.mockImplementation(() => fail("fatal: bad range"));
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
    vcsBlockHistorySummary.mockImplementation(() => fail("fatal: bad range"));
    vcsLog.mockImplementation(() => fail("log failed"));
    open();
    await screen.findByText(/fatal: bad range/);
  });
});

describe("mergeBlockHistory", () => {
  it("lists nothing when no selected line is committed", () => {
    expect(mergeBlockHistory(blockHistoryRows({ headLines: null, revisions: [] }), [], [], "/p")).toEqual([]);
  });
});

describe("localFromBlockHistory", () => {
  // Upstream #6034: `git log -L` prints no patch for a merge, so the newest row can have empty sides.
  it("compares with HEAD's block, not the newest row, when that row is a merge without a diff", () => {
    const merge = revision("m", "Merge branch 'side'", "b.txt", "", "", [2, 2]);
    const history: BlockHistory = { headLines: [1, 2], head: "TWO\nTHREE\n", revisions: [merge] };
    const range = { startLine: 2, endLine: 3 };
    expect(localFromBlockHistory(blockHistoryRows(history), "one\nTWO\nTHREE\n", range)).toBeNull();
    expect(localFromBlockHistory(blockHistoryRows(history), "one\nTWO\nTHREE!\n", range)).toMatchObject({
      local: true,
      beforeText: "TWO\nTHREE",
      afterText: "TWO\nTHREE!",
      parentStartLine: 2,
      parentEndLine: 3,
    });
  });
});
