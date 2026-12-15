/**
 * Git `Show History for Selection…` dialog. The block is tracked by the backend's
 * `git log -L` history when it answers (it follows renames), and by comparing the file
 * at each commit of its log otherwise; see `loadSelectionHistory`. Like upstream's tab
 * (#6754), the backend sends the first diffs only; the others are read from their
 * commits when their row is shown, with a prefetch in the direction of travel.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Text, type EditorState } from "@codemirror/state";
import { Chunk } from "@codemirror/merge";
import type {
  BlockHistory,
  BlockHistoryAnchor,
  BlockHistorySummary,
  BlockRevision,
  BlockRevisionSpot,
  BlockRevisionSummary,
  Commit,
  RequestId,
} from "@/bindings";
import { activeEditor, editorsFor, focusedCellEditor } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { hostSupports } from "@/platform/hostCommands";
import { call, commands, isCancelled, nextRequestId } from "@/platform/ipc";
import { Checkbox, Dialog, Icon, IconButton, Spinner, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { DiffEditor, mapLine } from "./DiffEditor";
import { openDialog } from "./dialogs";
import { diffInput, openDiff } from "./diffInput";
import { IssueText } from "./issueLinks";
import { formatTime } from "./model";
import { errorMessage, readWorkingText } from "./ops";
import { repositoryPath } from "./repositoryPaths";
import { currentRepo, repoOf } from "./store";
import styles from "./GitLog.module.css";

const SELECTION_HISTORY_LIMIT = 150;
/** Upstream #6754: diffs read per request, rows prefetched around the shown one, diffs kept. */
const DIFF_BATCH = 4;
const PREFETCH_AHEAD = 2;
const DIFF_CACHE_SIZE = 64;

// ---------------------------------------------------------------------------
// Line-range tracking

/** Extracts 1-based inclusive `[startLine, endLine]` from `text`. */
export function sliceLineRange(text: string, startLine: number, endLine: number): string {
  if (!text) return "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const from = Math.max(1, Math.min(startLine, lines.length));
  const to = Math.max(from, Math.min(endLine, lines.length));
  return lines.slice(from - 1, to).join("\n");
}

/**
 * Maps a 1-based inclusive line range `[newStartLine, newEndLine]` in `newText`
 * back to its corresponding 1-based inclusive line range in `oldText`, and
 * reports whether the selected block changed between `oldText` and `newText`.
 */
export function mapRangeToOlder(
  oldText: string,
  newText: string,
  newStartLine: number,
  newEndLine: number,
): { startLine: number; endLine: number; changed: boolean; emptyInOld?: boolean } {
  const normOld = oldText.replace(/\r\n?/g, "\n");
  const normNew = newText.replace(/\r\n?/g, "\n");
  if (!normOld) {
    return { startLine: 1, endLine: 1, changed: normNew.length > 0, emptyInOld: true };
  }
  const docOld = Text.of(normOld.split("\n"));
  const docNew = Text.of(normNew.split("\n"));
  const clampedStart0 = Math.max(0, Math.min(newStartLine - 1, docNew.lines - 1));
  const clampedEnd0 = Math.max(clampedStart0, Math.min(newEndLine - 1, docNew.lines - 1));

  if (normOld === normNew) {
    return { startLine: clampedStart0 + 1, endLine: clampedEnd0 + 1, changed: false };
  }

  const span = (start: number, end: number, doc: Text) => {
    const first = doc.lineAt(Math.min(start, doc.length)).number - 1;
    return [first, end > start ? doc.lineAt(Math.min(end - 1, doc.length)).number : first] as const;
  };

  const chunks = Chunk.build(docNew, docOld);
  const chunkSpans = chunks.map((c) => {
    const [fromA, toA] = span(c.fromA, c.toA, docNew);
    const [fromB, toB] = span(c.fromB, c.toB, docOld);
    return { fromA, toA, fromB, toB };
  });

  let minOld0 = Infinity;
  let maxOld0 = -1;
  let overlapped = false;
  let anchorOld0: number | null = null;

  for (let line0 = clampedStart0; line0 <= clampedEnd0; line0++) {
    const inChunk = chunkSpans.find((c) => c.toA > c.fromA && line0 >= c.fromA && line0 < c.toA);
    if (!inChunk) {
      const mapped0 = mapLine(chunks, line0, docNew, docOld);
      minOld0 = Math.min(minOld0, mapped0);
      maxOld0 = Math.max(maxOld0, mapped0);
    }
  }

  for (const c of chunkSpans) {
    const aEndInclusive = Math.max(c.fromA, c.toA - 1);
    const touches =
      c.fromA === c.toA
        ? c.fromA > clampedStart0 && c.fromA <= clampedEnd0
        : c.fromA <= clampedEnd0 && aEndInclusive >= clampedStart0;
    if (touches) {
      overlapped = true;
      if (anchorOld0 === null) anchorOld0 = c.fromB;
      if (c.toB > c.fromB) {
        minOld0 = Math.min(minOld0, c.fromB);
        maxOld0 = Math.max(maxOld0, c.toB - 1);
      }
    }
  }

  if (minOld0 > maxOld0) {
    const anchor = Math.max(
      1,
      Math.min((anchorOld0 ?? mapLine(chunks, clampedStart0, docNew, docOld)) + 1, docOld.lines),
    );
    return {
      startLine: anchor,
      endLine: anchor,
      changed: true,
      emptyInOld: true,
    };
  }

  const startLine = Math.max(1, Math.min(minOld0 + 1, docOld.lines));
  const endLine = Math.max(startLine, Math.min(maxOld0 + 1, docOld.lines));
  const beforeSlice = sliceLineRange(normOld, startLine, endLine);
  const afterSlice = sliceLineRange(normNew, clampedStart0 + 1, clampedEnd0 + 1);
  return {
    startLine,
    endLine,
    changed: overlapped || beforeSlice !== afterSlice,
  };
}

export interface SelectionRevision {
  commit: Commit;
  parentId: string | null;
  startLine: number;
  endLine: number;
  parentStartLine: number;
  parentEndLine: number;
  beforeText: string;
  afterText: string;
  changed: boolean;
  /** Absolute path of the file in this commit and in its parent, when it had another name (renames). */
  path?: string;
  parentPath?: string;
  /** The Local Changes row: the working block (unsaved edits included) against HEAD's; `commit` is a placeholder. */
  local?: boolean;
  /** The row's place in the backend's `git log -L` list (rows from the backend only). */
  blockIndex?: number;
  /**
   * A backend row whose diff is not loaded yet (upstream #6754): texts, lines and path are
   * unknown until `resolvePending`; `commit` is the log's commit when it was there.
   */
  pending?: { summary: BlockRevisionSummary; logCommit: Commit | undefined };
}

/**
 * Computes the selection history revisions across `commits` (newest first).
 * If `workingText` is provided and differs from the newest commit's text, maps
 * `initialRange` from `workingText` to the newest commit first.
 */
export function buildSelectionRevisions(
  commits: readonly Commit[],
  fileTexts: ReadonlyMap<string, string | null>,
  parentTexts: ReadonlyMap<string, string | null>,
  initialRange: { startLine: number; endLine: number },
  workingText?: string | null,
): SelectionRevision[] {
  if (!commits.length) return [];
  let curStart = Math.max(1, initialRange.startLine);
  let curEnd = Math.max(curStart, initialRange.endLine);

  const firstCommitText = fileTexts.get(commits[0]!.id) ?? "";
  if (workingText != null && workingText !== firstCommitText && firstCommitText) {
    const mapped = mapRangeToOlder(firstCommitText, workingText, curStart, curEnd);
    if (!mapped.emptyInOld) {
      curStart = mapped.startLine;
      curEnd = mapped.endLine;
    }
  }

  const out: SelectionRevision[] = [];
  for (const commit of commits) {
    const commitText = (fileTexts.get(commit.id) ?? "").replace(/\r\n?/g, "\n");
    const parentId = commit.parents[0] ?? null;
    const parentText = (parentId ? (parentTexts.get(commit.id) ?? "") : "").replace(/\r\n?/g, "\n");
    const afterText = sliceLineRange(commitText, curStart, curEnd);

    if (!parentId || !parentText) {
      out.push({
        commit,
        parentId,
        startLine: curStart,
        endLine: curEnd,
        parentStartLine: 1,
        parentEndLine: 1,
        beforeText: "",
        afterText,
        changed: afterText.length > 0 || commitText.length > 0,
      });
      break;
    }

    const mapped = mapRangeToOlder(parentText, commitText, curStart, curEnd);
    if (mapped.emptyInOld) {
      out.push({
        commit,
        parentId,
        startLine: curStart,
        endLine: curEnd,
        parentStartLine: mapped.startLine,
        parentEndLine: mapped.endLine,
        beforeText: "",
        afterText,
        changed: true,
      });
      break;
    }

    const beforeText = sliceLineRange(parentText, mapped.startLine, mapped.endLine);
    out.push({
      commit,
      parentId,
      startLine: curStart,
      endLine: curEnd,
      parentStartLine: mapped.startLine,
      parentEndLine: mapped.endLine,
      beforeText,
      afterText,
      changed: mapped.changed,
    });
    curStart = mapped.startLine;
    curEnd = mapped.endLine;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Backend history (`git log -L`, upstream's History for Selection) and Local Changes

/** A block as Git prints it (each line ends with a line break), as `sliceLineRange` cuts it. */
const excerpt = (block: string) => block.replace(/\r\n?/g, "\n").replace(/\n$/, "");
const lineCount = (block: string) => Math.max(1, excerpt(block).split("\n").length);

/** The Local Changes row's placeholder commit (not a revision: no id to copy or diff). */
const LOCAL_COMMIT: Commit = {
  id: "local",
  shortId: "",
  parents: [],
  author: "",
  email: "",
  committer: "",
  committerEmail: "",
  timeMs: null,
  commitTimeMs: null,
  summary: "",
  message: "",
  messageTruncated: false,
  refs: [],
};

/**
 * A row of the backend's history: `commit` is the log's commit with that id (message,
 * parents); without one (beyond the log's limit) it is made from the revision.
 */
export function revisionFromBlock(
  block: BlockRevision,
  commit: Commit | undefined,
  repo: string | null,
): SelectionRevision {
  const c: Commit = commit ?? {
    id: block.id,
    shortId: block.shortId,
    parents: block.before ? [`${block.id}^`] : [],
    author: block.author,
    email: block.email,
    committer: block.author,
    committerEmail: block.email,
    timeMs: block.timeMs,
    commitTimeMs: block.timeMs,
    summary: block.summary,
    message: block.summary,
    messageTruncated: false,
    refs: [],
  };
  const startLine = block.afterLine + 1;
  const parentStartLine = block.beforeLine + 1;
  return {
    commit: c,
    parentId: c.parents[0] ?? null,
    startLine,
    endLine: startLine + lineCount(block.after) - 1,
    parentStartLine,
    parentEndLine: parentStartLine + lineCount(block.before) - 1,
    beforeText: excerpt(block.before),
    afterText: excerpt(block.after),
    changed: true,
    path: block.path ? repositoryPath(repo, block.path) : undefined,
  };
}

/**
 * The backend's history in one shape: upstream's summary (#6754: the first revisions with
 * their diffs, then the headers of the rest) or, from servers that predate it, the full
 * history (every diff, no anchor to read the rest from).
 */
export interface BlockHistoryRows {
  /** The selected lines in HEAD (0-based, inclusive); none when no selected line is committed. */
  headLines: [number, number] | null;
  head?: string | null;
  /** What the rest's diffs are read from; none with the full history. */
  anchor: BlockHistoryAnchor | null;
  diffs: BlockRevision[];
  rest: BlockRevisionSummary[];
}

export function blockHistoryRows(history: BlockHistory | BlockHistorySummary): BlockHistoryRows {
  if ("revisions" in history)
    return { headLines: history.headLines, head: history.head, anchor: null, diffs: history.revisions, rest: [] };
  return { headLines: history.anchor?.lines ?? null, ...history };
}

/** A row whose diff is still to be read (`git log -L` printed only its header). */
function pendingRevision(summary: BlockRevisionSummary, logCommit: Commit | undefined): SelectionRevision {
  const commit: Commit = logCommit ?? {
    id: summary.id,
    shortId: summary.shortId,
    parents: [`${summary.id}^`],
    author: summary.author,
    email: summary.email,
    committer: summary.author,
    committerEmail: summary.email,
    timeMs: summary.timeMs,
    commitTimeMs: summary.timeMs,
    summary: summary.summary,
    message: summary.summary,
    messageTruncated: false,
    refs: [],
  };
  return {
    commit,
    parentId: commit.parents[0] ?? null,
    startLine: 1,
    endLine: 1,
    parentStartLine: 1,
    parentEndLine: 1,
    beforeText: "",
    afterText: "",
    changed: true,
    pending: { summary, logCommit },
  };
}

/** A pending row once its diff is read. */
export function resolvePending(row: SelectionRevision, block: BlockRevision, repo: string | null): SelectionRevision {
  const resolved = revisionFromBlock(block, row.pending?.logCommit, repo);
  return {
    ...resolved,
    blockIndex: row.blockIndex,
    ...(row.parentPath ? { parentPath: row.parentPath } : {}),
  };
}

/**
 * The rows when the backend answered: its revisions (the commits that changed the
 * block, across renames) in its order, with the client-tracked rows of the commits it
 * left out between them as unchanged (shown with "Changes only" off). Tracked rows
 * older than the commit that added the block are dropped. Revisions sent without their
 * diff are pending rows.
 */
export function mergeBlockHistory(
  history: BlockHistoryRows,
  tracked: readonly SelectionRevision[],
  commits: readonly Commit[],
  repo: string | null,
): SelectionRevision[] {
  if (!history.headLines) return [];
  const trackedAt = new Map(tracked.map((r, i) => [r.commit.id, i]));
  const commitOf = new Map(commits.map((c) => [c.id, c]));
  const out: SelectionRevision[] = [];
  let next = 0;
  const entries = [
    ...history.diffs.map((block) => ({ id: block.id, block, summary: undefined })),
    ...history.rest.map((summary) => ({ id: summary.id, block: undefined, summary })),
  ];
  entries.forEach(({ id, block, summary }, blockIndex) => {
    const at = trackedAt.get(id);
    if (at !== undefined && at >= next) {
      for (; next < at; next++) out.push({ ...tracked[next]!, changed: false });
      next = at + 1;
    }
    const known = at === undefined ? undefined : tracked[at];
    const logCommit = commitOf.get(id) ?? known?.commit;
    const row = block ? revisionFromBlock(block, logCommit, repo) : pendingRevision(summary!, logCommit);
    const dup = out.findIndex((r) => r.commit.id === id);
    if (dup >= 0) out.splice(dup, 1);
    out.push({ ...row, blockIndex, ...(known?.parentPath ? { parentPath: known.parentPath } : {}) });
  });
  return out;
}

/**
 * The Local Changes row: the selected lines of the working text against the block
 * at HEAD (`headStart..headEnd`, 1-based); none when they are equal.
 */
function localRevision(
  head: string,
  current: string,
  { startLine, endLine }: { startLine: number; endLine: number },
  headStart: number,
  headEnd: number,
): SelectionRevision | null {
  if (head === current) return null;
  return {
    commit: LOCAL_COMMIT,
    parentId: "HEAD",
    startLine,
    endLine,
    parentStartLine: headStart,
    parentEndLine: headEnd,
    beforeText: head,
    afterText: current,
    changed: true,
    local: true,
  };
}

/** Local Changes from the backend's history: its newest revision holds HEAD's block. */
export function localFromBlockHistory(
  history: BlockHistoryRows,
  workingText: string | null,
  range: { startLine: number; endLine: number },
): SelectionRevision | null {
  // Upstream #6034: the block at HEAD (`head`); servers that predate it only give the newest
  // row's block, which a merge leaves empty.
  const head = history.head ?? history.diffs[0]?.after;
  if (!history.headLines || head === undefined || workingText == null) return null;
  const [from, to] = history.headLines;
  return localRevision(
    excerpt(head),
    sliceLineRange(workingText, range.startLine, range.endLine),
    range,
    from + 1,
    to + 1,
  );
}

/** Local Changes without the backend: the selection mapped from the working text to HEAD's file. */
export function localFromHeadText(
  headText: string | null,
  workingText: string | null,
  range: { startLine: number; endLine: number },
): SelectionRevision | null {
  if (headText == null || workingText == null) return null;
  const mapped = mapRangeToOlder(headText, workingText, range.startLine, range.endLine);
  const head = mapped.emptyInOld ? "" : sliceLineRange(headText, mapped.startLine, mapped.endLine);
  return localRevision(
    head,
    sliceLineRange(workingText, range.startLine, range.endLine),
    range,
    mapped.startLine,
    mapped.endLine,
  );
}

// ---------------------------------------------------------------------------
// Show History for Selection…

export interface SelectionHistoryTarget {
  path: string;
  startLine: number;
  endLine: number;
}

function resolveRenamedOldPath(
  curPath: string,
  files: readonly { path: string; oldPath: string | null }[],
): string | null {
  const normCur = curPath.replace(/\\/g, "/");
  for (const f of files) {
    if (!f.oldPath) continue;
    const normF = f.path.replace(/\\/g, "/");
    if (normCur === normF) return f.oldPath;
    if (normCur.endsWith(`/${normF}`)) {
      const prefix = curPath.slice(0, curPath.length - normF.length);
      return `${prefix}${f.oldPath}`;
    }
  }
  return null;
}

/** Resolves the active editor selection (or explicit arg) into a 1-based line range. */
export function resolveSelectionTarget(arg?: unknown): SelectionHistoryTarget | null {
  if (arg && typeof arg === "object" && "path" in arg) {
    const a = arg as {
      path?: unknown;
      startLine?: unknown;
      endLine?: unknown;
      fromLine?: unknown;
      toLine?: unknown;
    };
    if (typeof a.path === "string") {
      const rawStart =
        typeof a.startLine === "number" ? a.startLine : typeof a.fromLine === "number" ? a.fromLine : null;
      const rawEnd = typeof a.endLine === "number" ? a.endLine : typeof a.toLine === "number" ? a.toLine : rawStart;
      if (rawStart !== null && rawEnd !== null) {
        const start = Math.max(1, Math.floor(rawStart));
        const end = Math.max(start, Math.floor(rawEnd));
        return { path: a.path, startLine: start, endLine: end };
      }
      const ed = editorsFor(a.path)[0] ?? activeEditor();
      if (ed && ed.ctx.path === a.path) {
        return selectionFromEditor(ed.view.state, a.path);
      }
      return { path: a.path, startLine: 1, endLine: 25 };
    }
  }
  // Upstream #6228: a notebook cell has no line range in its file yet; ask for a file rather than
  // showing the last text tab's selection.
  if (focusedCellEditor()) return null;
  const ed = activeEditor();
  if (ed) return selectionFromEditor(ed.view.state, ed.ctx.path);
  const active = maybeEditorService()?.activePath();
  if (active) return { path: active, startLine: 1, endLine: 25 };
  return null;
}

function selectionFromEditor(state: EditorState, path: string): SelectionHistoryTarget {
  const sel = state.selection.main;
  const startLine = state.doc.lineAt(sel.from).number;
  if (sel.empty) {
    return { path, startLine, endLine: startLine };
  }
  const toLine = state.doc.lineAt(sel.to);
  const endLine = sel.to > sel.from && toLine.from === sel.to ? Math.max(startLine, toLine.number - 1) : toLine.number;
  return { path, startLine, endLine };
}

export function showSelectionHistory(arg?: unknown) {
  const target = resolveSelectionTarget(arg);
  if (!target) {
    notifications().notify({
      group: "vcs",
      level: "info",
      title: "Open a file and select lines to show history for selection",
    });
    return;
  }
  openDialog((close) => <SelectionHistoryDialog target={target} onClose={close} />);
}

/** Why the list is empty: the backend's two answers, or no history at all. */
type EmptyReason = "notCommitted" | "noCommits" | "none";

interface SelectionHistory {
  revisions: SelectionRevision[];
  empty: EmptyReason;
  /** The backend's history, which the pending rows' diffs are read from; none without it. */
  history: BlockHistoryRows | null;
}

/** The fork's client-side tracking: the file at each commit of its log, compared in turn. */
async function trackSelection(
  repo: string | null,
  path: string,
  range: { startLine: number; endLine: number },
  workingText: string | null,
): Promise<{ commits: Commit[]; revisions: SelectionRevision[]; headText: string | null }> {
  const commits = await call(
    commands.vcsLog(repo, {
      branch: "HEAD",
      path,
      // Through renames: commits of the file under an older name keep their message and order.
      follow: true,
      author: null,
      text: null,
      range: null,
      skip: 0,
      limit: SELECTION_HISTORY_LIMIT,
    }),
  );
  const blobCache = new Map<string, Promise<string | null>>();
  const fetchFileAt = (filePath: string, rev: string): Promise<string | null> => {
    const key = `${filePath}\0${rev}`;
    let pending = blobCache.get(key);
    if (!pending) {
      pending = Promise.resolve(call(commands.vcsFileAt(filePath, rev))).catch(() => null);
      blobCache.set(key, pending);
    }
    return pending;
  };
  // Warm cache in parallel for all commit and parent revisions at the initial path.
  for (const c of commits) {
    void fetchFileAt(path, c.id);
    if (c.parents[0]) void fetchFileAt(path, c.parents[0]);
  }
  const fileTexts = new Map<string, string | null>();
  const parentTexts = new Map<string, string | null>();
  const paths = new Map<string, { path: string; parentPath: string }>();
  let curPath = path;
  for (const c of commits) {
    if (c.historyPath && repo) curPath = repositoryPath(repo, c.historyPath);
    const commitPath = curPath;
    const parent = c.parents[0];
    // Sequential on purpose: each commit's path depends on the renames found in the newer ones.
    // oxlint-disable-next-line no-await-in-loop -- the fetches were started above; this awaits them in order
    const atCommit = await fetchFileAt(curPath, c.id);
    // oxlint-disable-next-line no-await-in-loop -- same as above
    let atParent = parent ? await fetchFileAt(curPath, parent) : null;
    if (parent && atParent === null && atCommit !== null) {
      // oxlint-disable-next-line no-await-in-loop -- a rename is only looked up when the parent lacks the file
      const files = await Promise.resolve(call(commands.vcsCommitFiles(repo, c.id))).catch(() => []);
      const oldPath = Array.isArray(files) ? resolveRenamedOldPath(curPath, files) : null;
      if (oldPath) {
        curPath = oldPath;
        // oxlint-disable-next-line no-await-in-loop -- the older path is known only now
        atParent = await fetchFileAt(curPath, parent);
      }
    }
    fileTexts.set(c.id, atCommit);
    parentTexts.set(c.id, atParent);
    paths.set(c.id, { path: commitPath, parentPath: curPath });
  }
  const built = buildSelectionRevisions(commits, fileTexts, parentTexts, range, workingText);
  const revisions = built.map((r) => {
    const at = paths.get(r.commit.id);
    return at && (at.path !== path || at.parentPath !== path) ? { ...r, ...at } : r;
  });
  return { commits, revisions, headText: commits[0] ? (fileTexts.get(commits[0].id) ?? null) : null };
}

/**
 * History for Selection of `range` (1-based) in `path`. Both sources run together:
 * - the backend's `git log -L` history (`vcsBlockHistorySummary`, allowed in Restricted
 *   Mode; `vcsBlockHistory` on servers that predate it) gives the commits that changed the
 *   block, following renames, with the block and its real first line before and after each
 *   (the first ones only: the others are pending rows, read on demand); the client-tracked
 *   commits it leaves out become the unchanged rows (`mergeBlockHistory`);
 * - when the backend fails (not when it is cancelled), the client-side tracking alone
 *   gives the rows, as before the backend existed; when both fail, the backend's error.
 * A Local Changes row comes first when the working block differs from HEAD's.
 */
async function loadSelectionHistory(
  repo: string | null,
  path: string,
  range: { startLine: number; endLine: number },
  request: RequestId,
  alive: () => boolean,
  onBackendStart: () => void,
  onBackendEnd: () => void,
): Promise<SelectionHistory | null> {
  const workingText = await readWorkingText(path);
  if (!alive()) return null;
  onBackendStart();
  const lines: [number, number] = [range.startLine - 1, range.endLine - 1];
  // Released servers only provide the original command with all diffs (upstream #6754).
  const block = (
    hostSupports("vcs_block_history_summary")
      ? call(commands.vcsBlockHistorySummary(request, path, workingText, lines)).then(blockHistoryRows)
      : call(commands.vcsBlockHistory(request, path, workingText, lines)).then(blockHistoryRows)
  ).finally(onBackendEnd);
  const [history, tracked] = await Promise.allSettled([block, trackSelection(repo, path, range, workingText)]);
  if (history.status === "fulfilled") {
    const t = tracked.status === "fulfilled" ? tracked.value : null;
    const rows = mergeBlockHistory(history.value, t?.revisions ?? [], t?.commits ?? [], repo);
    const local = localFromBlockHistory(history.value, workingText, range);
    return {
      revisions: local ? [local, ...rows] : rows,
      empty: history.value.headLines ? "noCommits" : "notCommitted",
      history: history.value,
    };
  }
  if (isCancelled(history.reason)) return null;
  if (tracked.status === "rejected") throw history.reason;
  const local = localFromHeadText(tracked.value.headText, workingText, range);
  return {
    revisions: local ? [local, ...tracked.value.revisions] : tracked.value.revisions,
    empty: "none",
    history: null,
  };
}

/**
 * Runs `run` from a microtask; the returned function drops its answer and cancels it when
 * it started and is still running (upstream #6754's `historyRequest`).
 */
function historyRequest<T>(
  run: (request: RequestId) => Promise<T>,
  onResult: (result: T) => void,
  onError: (error: string) => void,
) {
  const request = nextRequestId();
  let started = false;
  let done = false;
  let live = true;
  void Promise.resolve().then(async () => {
    if (!live) return;
    started = true;
    try {
      const result = await run(request);
      if (live) onResult(result);
    } catch (error) {
      if (live && !isCancelled(error)) onError(errorMessage(error));
    } finally {
      done = true;
    }
  });
  return () => {
    live = false;
    if (started && !done) void commands.cancelRequest(request);
  };
}

const NO_DIFFS: ReadonlyMap<string, BlockRevision> = new Map();

/** A row with its diff: a pending row once its diff is read, none while it is still being read. */
function withLoadedDiff(
  row: SelectionRevision | null,
  loaded: ReadonlyMap<string, BlockRevision>,
  repo: string | null,
): SelectionRevision | null {
  if (!row?.pending) return row;
  const block = loaded.get(row.commit.id);
  return block ? resolvePending(row, block, repo) : null;
}

/**
 * Upstream #6754's lazy diffs, on the fork's rows: the diffs of the pending rows shown
 * (the selected one, then the one it is compared with) are read first, then up to
 * `PREFETCH_AHEAD` rows around the selected one, in the direction of travel. A request reads
 * up to `DIFF_BATCH` neighbouring rows of the backend's list; the last `DIFF_CACHE_SIZE`
 * diffs are kept (the rows around the selected one and the compared one stay).
 */
function useBlockDiffs(
  path: string,
  history: BlockHistoryRows | null,
  active: SelectionRevision | null,
  second: SelectionRevision | null,
) {
  const [cache, setCache] = useState<{
    history: BlockHistoryRows;
    revisions: Map<string, BlockRevision>;
  } | null>(null);
  const [failure, setFailure] = useState<{ history: BlockHistoryRows; id: string; message: string } | null>(null);
  const loaded: ReadonlyMap<string, BlockRevision> = cache && cache.history === history ? cache.revisions : NO_DIFFS;
  const inFlight = useRef<{
    history: BlockHistoryRows;
    start: number;
    end: number;
    urgent: string | null;
    cancel: () => void;
  } | null>(null);
  const nav = useRef<{ history: BlockHistoryRows; index: number; direction: 1 | -1 } | null>(null);
  const shown = useRef<{ history: BlockHistoryRows | null; center: number | undefined; second: string | null }>({
    history: null,
    center: undefined,
    second: null,
  });
  const activeIndex = active?.blockIndex;
  const secondIndex = second?.blockIndex;
  const center = activeIndex ?? secondIndex;

  useLayoutEffect(() => {
    shown.current = { history, center, second: second?.pending ? second.commit.id : null };
  }, [history, center, second]);

  useEffect(
    () => () => {
      inFlight.current?.cancel();
      inFlight.current = null;
    },
    [],
  );

  useEffect(() => {
    const cancelInFlight = () => {
      inFlight.current?.cancel();
      inFlight.current = null;
    };
    if (!history?.anchor || history.rest.length === 0 || center === undefined) {
      cancelInFlight();
      return;
    }
    const { anchor, diffs, rest } = history;
    const total = diffs.length + rest.length;
    const prev = nav.current;
    const direction: 1 | -1 =
      prev && prev.history === history ? (center < prev.index ? -1 : center > prev.index ? 1 : prev.direction) : 1;
    nav.current = { history, index: center, direction };

    const hasDiff = (index: number) => {
      if (index < diffs.length) return true;
      const row = rest[index - diffs.length];
      return row != null && loaded.has(row.id);
    };
    const scan = (step: 1 | -1): number | null => {
      for (let d = 1; d <= PREFETCH_AHEAD; d++) {
        const i = center + step * d;
        if (i < 0 || i >= total) break;
        if (!hasDiff(i)) return i;
      }
      return null;
    };

    let target: number | null = null;
    let urgent: string | null = null;
    let backward = false;
    for (const index of [activeIndex, secondIndex]) {
      if (index === undefined || hasDiff(index)) continue;
      target = index;
      urgent = rest[index - diffs.length]!.id;
      backward = target > diffs.length && !hasDiff(target - 1);
      break;
    }
    if (target === null) {
      const primary = scan(direction);
      if (primary !== null) {
        target = primary;
        backward = direction < 0;
      } else {
        const secondary = scan(direction === 1 ? -1 : 1);
        if (secondary !== null) {
          target = secondary;
          backward = direction > 0;
        }
      }
    }

    const running = inFlight.current;
    if (running && running.history === history && target !== null && target >= running.start && target < running.end) {
      running.urgent = urgent;
      return;
    }
    cancelInFlight();
    if (target === null) return;

    let start: number;
    let end: number;
    if (backward) {
      end = target + 1;
      start = target;
      const minStart = Math.max(diffs.length, target - DIFF_BATCH + 1);
      while (start > minStart && !hasDiff(start - 1)) start--;
    } else {
      start = target;
      end = target + 1;
      const maxEnd = Math.min(total, target + DIFF_BATCH);
      while (end < maxEnd && !hasDiff(end)) end++;
    }
    const slice = rest.slice(start - diffs.length, end - diffs.length);
    if (slice.length === 0) return;
    const spots: BlockRevisionSpot[] | null =
      hostSupports("vcs_block_history_revisions_at") && slice.every((row) => row.ranges !== null)
        ? slice.map((row) => ({ id: row.id, ranges: row.ranges }))
        : null;
    const commits = slice.map((row) => row.id);
    const entry = { history, start, end, urgent, cancel: () => {} };
    entry.cancel = historyRequest(
      (request) =>
        call(
          spots
            ? commands.vcsBlockHistoryRevisionsAt(request, path, spots)
            : commands.vcsBlockHistoryRevisions(request, path, anchor, start, commits),
        ),
      (batch) => {
        if (inFlight.current === entry) inFlight.current = null;
        setFailure(null);
        setCache((previous) => {
          const revisions = new Map(previous?.history === history ? previous.revisions : []);
          const pinned = new Set<string>();
          const now = shown.current;
          if (now.history === history) {
            if (now.second) pinned.add(now.second);
            if (now.center !== undefined) {
              const lo = Math.max(diffs.length, now.center - PREFETCH_AHEAD);
              const hi = Math.min(total - 1, now.center + PREFETCH_AHEAD);
              for (let i = lo; i <= hi; i++) {
                const row = rest[i - diffs.length];
                if (row) pinned.add(row.id);
              }
            }
          }
          for (const id of pinned) {
            const existing = revisions.get(id);
            if (existing) {
              revisions.delete(id);
              revisions.set(id, existing);
            }
          }
          for (const diff of batch) {
            revisions.delete(diff.id);
            revisions.set(diff.id, diff);
          }
          for (const key of revisions.keys()) {
            if (revisions.size <= DIFF_CACHE_SIZE) break;
            if (pinned.has(key)) continue;
            revisions.delete(key);
          }
          return { history, revisions };
        });
      },
      (message) => {
        if (inFlight.current === entry) inFlight.current = null;
        if (entry.urgent) setFailure({ history, id: entry.urgent, message });
      },
    );
    inFlight.current = entry;
  }, [history, center, activeIndex, secondIndex, loaded, path]);

  return { loaded, failure: failure?.history === history ? failure : null };
}

/** `abcdef12` of a commit id (and of `<id>^`); other revisions (`HEAD`) as they are. */
function shortRev(rev: string): string {
  return /^[0-9a-f]{9,}\^?$/i.test(rev) ? `${rev.slice(0, 8)}${rev.endsWith("^") ? "^" : ""}` : rev;
}

/** The short label and the header title of one side of the excerpt diff. */
function sideTitles(rev: string | null): { label: string; title: string } {
  if (rev === null) return { label: tx("Local Changes"), title: tx("Local Changes") };
  return { label: tx`Revision ${shortRev(rev)}`, title: tx`Revision ${rev}` };
}

export function SelectionHistoryDialog({ target, onClose }: { target: SelectionHistoryTarget; onClose: () => void }) {
  const { path, startLine, endLine } = target;
  const repo = repoOf(path) ?? currentRepo();
  const [revisions, setRevisions] = useState<SelectionRevision[] | null>(null);
  const [history, setHistory] = useState<BlockHistoryRows | null>(null);
  const [empty, setEmpty] = useState<EmptyReason>("none");
  const [error, setError] = useState<string | null>(null);
  const [changesOnly, setChangesOnly] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [compareId, setCompareId] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  /** Set by keyboard navigation: the newly selected row is scrolled into view. */
  const revealSelected = useRef(false);

  useEffect(() => {
    let alive = true;
    let running = false;
    const request = nextRequestId();
    loadSelectionHistory(
      repo,
      path,
      { startLine, endLine },
      request,
      () => alive,
      () => (running = true),
      () => (running = false),
    ).then(
      (loaded) => {
        if (!alive || !loaded) return;
        setRevisions(loaded.revisions);
        setHistory(loaded.history);
        setEmpty(loaded.empty);
        // Local Changes when there are some, else the newest commit that changed the block.
        const firstChanged = loaded.revisions.find((r) => r.changed) ?? loaded.revisions[0];
        setSelectedId(firstChanged?.commit.id ?? null);
        setCompareId(null);
      },
      (e: unknown) => {
        if (alive) setError(errorMessage(e));
      },
    );
    return () => {
      alive = false;
      if (running) void commands.cancelRequest(request);
    };
  }, [path, repo, startLine, endLine]);

  const visible = useMemo(() => {
    if (!revisions) return [];
    if (!changesOnly) return revisions;
    const filtered = revisions.filter((r) => r.changed);
    return filtered.length ? filtered : revisions;
  }, [revisions, changesOnly]);

  const activeRev = useMemo(
    () => visible.find((r) => r.commit.id === selectedId) ?? visible[0] ?? null,
    [visible, selectedId],
  );
  const secondRev = useMemo(
    () => (compareId ? (visible.find((r) => r.commit.id === compareId) ?? null) : null),
    [visible, compareId],
  );
  const { loaded, failure } = useBlockDiffs(path, history, activeRev, secondRev);

  useLayoutEffect(() => {
    if (!revealSelected.current) return;
    revealSelected.current = false;
    list.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.scrollIntoView({
      block: "nearest",
    });
  }, [activeRev]);
  const activeDiff = useMemo(() => withLoadedDiff(activeRev, loaded, repo), [activeRev, loaded, repo]);
  const secondDiff = useMemo(() => withLoadedDiff(secondRev, loaded, repo), [secondRev, loaded, repo]);
  /** The error reading a shown pending row's diff (the list stays). */
  const diffError =
    failure && (failure.id === activeRev?.commit.id || failure.id === secondRev?.commit.id) ? failure.message : null;

  const diffSides = useMemo(() => {
    if (!activeRev || !activeDiff) return null;
    const revOf = (r: SelectionRevision) => (r.local ? null : r.commit.id);
    if (secondRev && secondRev.commit.id !== activeRev.commit.id) {
      if (!secondDiff) return null;
      const idxA = visible.indexOf(activeRev);
      const idxB = visible.indexOf(secondRev);
      const [newer, older] = idxA <= idxB ? [activeDiff, secondDiff] : [secondDiff, activeDiff];
      return {
        left: sideTitles(revOf(older)),
        right: sideTitles(revOf(newer)),
        leftText: older.afterText,
        rightText: newer.afterText,
        leftFirstLine: older.startLine,
        rightFirstLine: newer.startLine,
      };
    }
    return {
      left: sideTitles(activeDiff.parentId ?? tx("(initial)")),
      right: sideTitles(revOf(activeDiff)),
      leftText: activeDiff.beforeText,
      rightText: activeDiff.afterText,
      leftFirstLine: activeDiff.parentStartLine,
      rightFirstLine: activeDiff.startLine,
    };
  }, [activeRev, secondRev, activeDiff, secondDiff, visible]);

  return (
    <Dialog
      open
      title={tx("History for Selection")}
      onClose={onClose}
      width={980}
      buttons={[{ label: "Close", role: "cancel" }]}
    >
      <div className={styles.selectionDialog}>
        <SplitGroup orientation="vertical" id="vcs-selection-history" className={styles.split}>
          <SplitPanel id="diff" defaultSize="54%" minSize="180px">
            <div className={styles.selectionTopPane}>
              {diffSides ? (
                <div className={styles.historyDiffBody}>
                  <DiffEditor
                    key={`${diffSides.left.title}:${diffSides.right.title}`}
                    input={diffInput({
                      path,
                      left: {
                        type: "text",
                        text: diffSides.leftText,
                        label: diffSides.left.label,
                        firstLine: diffSides.leftFirstLine,
                      },
                      right: {
                        type: "text",
                        text: diffSides.rightText,
                        label: diffSides.right.label,
                        firstLine: diffSides.rightFirstLine,
                      },
                    })}
                    headerContent={
                      <div className={styles.selectionSideHeaders}>
                        <div className={styles.selectionSideHeader}>
                          <Icon name="lock" size={12} />
                          <span>{diffSides.left.title}</span>
                        </div>
                        <div className={styles.selectionSideHeader}>
                          <Icon name="lock" size={12} />
                          <span>{diffSides.right.title}</span>
                        </div>
                      </div>
                    }
                  />
                </div>
              ) : error ? (
                <div className={styles.message}>{error}</div>
              ) : diffError ? (
                <div className={styles.message}>{diffError}</div>
              ) : !revisions || activeRev ? (
                <div className={styles.message}>
                  <Spinner size={14} />
                </div>
              ) : empty === "notCommitted" ? (
                <div className={styles.message}>
                  <T>These lines are not committed yet</T>
                </div>
              ) : empty === "noCommits" ? (
                <div className={styles.message}>
                  <T>No commits changed these lines</T>
                </div>
              ) : (
                <div className={styles.message}>
                  <T>No history found for selection</T>
                </div>
              )}
            </div>
          </SplitPanel>
          <SplitHandle />
          <SplitPanel id="revisions" defaultSize="30%" minSize="110px">
            <div className={styles.selectionTablePane}>
              <div className={styles.selectionControlsBar}>
                <Checkbox checked={changesOnly} onChange={setChangesOnly} label={tx("Changes only")} />
                <span className={styles.grow} />
                <IconButton
                  icon="diff"
                  title="Show Diff"
                  size="small"
                  disabled={!activeDiff}
                  onClick={() => {
                    // A pending row's file name is known once its diff is read.
                    const activeRev = activeDiff;
                    if (!activeRev) return;
                    if (activeRev.local) {
                      void openDiff({
                        path,
                        left: { type: "rev", rev: "HEAD", path, label: "HEAD" },
                        right: { type: "worktree" },
                      });
                      return;
                    }
                    const parent = activeRev.parentId;
                    // The file's name in that commit (and its parent) when it was renamed since.
                    const revPath = activeRev.path ?? path;
                    void openDiff({
                      path,
                      left: parent
                        ? { type: "rev", rev: parent, path: activeRev.parentPath ?? revPath, label: shortRev(parent) }
                        : { type: "text", text: "", label: "(does not exist)" },
                      right: { type: "rev", rev: activeRev.commit.id, path: revPath, label: activeRev.commit.shortId },
                    });
                  }}
                />
                <IconButton
                  icon="copy"
                  title="Copy Revision Number"
                  size="small"
                  disabled={!activeRev || activeRev.local}
                  onClick={() =>
                    activeRev && !activeRev.local && void navigator.clipboard?.writeText(activeRev.commit.id)
                  }
                />
              </div>
              <div className={styles.selectionTableHeader} role="presentation">
                <span className={styles.selectionColVersion}>
                  <T>Version</T>
                </span>
                <span className={styles.selectionColDate}>
                  <T>Date</T>
                </span>
                <span className={styles.selectionColAuthor}>
                  <T>Author</T>
                </span>
                <span className={styles.selectionColSubject}>
                  <T>Commit Message</T>
                </span>
              </div>
              <div
                ref={list}
                className={styles.selectionTableList}
                role="listbox"
                aria-label={tx("Selection revisions")}
                tabIndex={0}
                onKeyDown={(e) => {
                  if (!visible.length) return;
                  const curIdx = activeRev ? visible.indexOf(activeRev) : -1;
                  let next: number;
                  if (e.key === "ArrowDown") next = Math.min(visible.length - 1, curIdx + 1);
                  else if (e.key === "ArrowUp") next = Math.max(0, curIdx - 1);
                  else if (e.key === "Home") next = 0;
                  else if (e.key === "End") next = visible.length - 1;
                  else return;
                  e.preventDefault();
                  const targetRev = visible[next];
                  if (targetRev) {
                    revealSelected.current = true;
                    setSelectedId(targetRev.commit.id);
                    setCompareId(null);
                  }
                }}
              >
                {visible.map((rev) => {
                  const id = rev.commit.id;
                  const isSelected = id === activeRev?.commit.id || id === secondRev?.commit.id;
                  return (
                    <div
                      key={id}
                      role="option"
                      aria-selected={isSelected}
                      className={clsx(styles.selectionTableRow, isSelected && styles.selectionTableRowSelected)}
                      onClick={(e) => {
                        if ((e.metaKey || e.ctrlKey || e.shiftKey) && activeRev && activeRev.commit.id !== id) {
                          setCompareId((prev) => (prev === id ? null : id));
                        } else {
                          setSelectedId(id);
                          setCompareId(null);
                        }
                      }}
                    >
                      {rev.local ? (
                        <>
                          <span className={styles.selectionColVersion}>
                            <T>Local Changes</T>
                          </span>
                          <span className={styles.selectionColDate} />
                          <span className={styles.selectionColAuthor} />
                          <span className={styles.selectionColSubject}>
                            <T>Not Committed Yet</T>
                          </span>
                        </>
                      ) : (
                        <>
                          <span className={styles.selectionColVersion}>{rev.commit.shortId}</span>
                          <span className={styles.selectionColDate}>{formatTime(rev.commit.timeMs)}</span>
                          <span className={styles.selectionColAuthor}>{rev.commit.author}</span>
                          <span className={styles.selectionColSubject} title={rev.commit.message}>
                            {rev.commit.summary}
                          </span>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </SplitPanel>
          <SplitHandle />
          <SplitPanel id="message" defaultSize="16%" minSize="72px">
            <div className={styles.selectionBottomPane}>
              <div className={styles.selectionBottomLabel}>
                <T>Commit Message:</T>
              </div>
              <div className={styles.selectionBottomMessage}>
                {activeRev && !activeRev.local ? <IssueText text={activeRev.commit.message} /> : null}
              </div>
            </div>
          </SplitPanel>
        </SplitGroup>
      </div>
    </Dialog>
  );
}
