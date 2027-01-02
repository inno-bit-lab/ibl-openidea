/**
 * The Compare tool window: `Show Diff with Working Tree` shows the worktree diff
 * in the sidebar instead of a dialog, with Jump to Source, Get and Swap Sides (#2442).
 * Branch and revision comparisons open here too (one closable tab per comparison,
 * titled after what is compared, as in IDEA's VCS changes tool window): Compare with
 * Branch…/Revision… on a folder or multi-selection, two-commit Compare Versions from
 * the Git Log and the branches' Show Diff between two revisions (#7813). A single
 * file keeps its diff editor tab, and Compare with Current keeps the two-pane
 * BranchComparisonEditor.
 */
import clsx from "clsx";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";
import { IconButton, Spinner, Tabs, Toolbar, lazyComponent, showContextMenu, type MenuItem } from "@/ui";
import { writeClipboardText } from "@/platform/clipboard";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import {
  maybeEditorService,
  notifications,
  registerToolWindow,
  type EditorInput,
  type OpenEditorTab,
} from "@/workbench/contributions";
import { hideToolWindow, showToolWindow } from "@/workbench/toolwindows/store";
import { COMBINED_DIFF_KIND, type CombinedDiffData } from "./allInOneDiff";
import { combinedDiffInput, DIFF_KIND, diffInput, openDiff, openVcsDiff, withChain, type DiffData } from "./diffInput";
import { focusedDiffSource } from "./diffSource";
import { getFilesFromRevision } from "./logChanges";
import type { ReviewOrder } from "./reviewOrder/model";
import {
  ChangesBetweenDialog,
  comparisonDiffData,
  selectionRevisionFiles,
  type ComparisonFile,
  type ComparisonResults,
  type Revision,
  type ScopedComparison,
} from "./operations";
import { repositoryPath } from "./repositoryPaths";
import { baseName } from "./model";
import { showCreatePatchForComparison } from "./patches";
import { currentRepo, vcsKindOf } from "./store";
import styles from "./common.module.css";

const ReviewOrderList = lazyComponent(() => import("./reviewOrder/ReviewOrderList").then((m) => m.ReviewOrderList));

/** The review order of one tab; `status: "off"` with an order shows the tree and keeps the order. */
interface TabReview {
  status: "off" | "running" | "ready" | "error";
  order?: ReviewOrder;
  error?: string;
  viewed: string[];
  /** Which request this is: tab ids are used again after the last tab closes. */
  run: number;
}

/** One comparison open in the tool window: IDEA's closable tab of the VCS changes view. */
export interface CompareTab {
  id: number;
  title: string;
  from: Revision;
  to: Revision | null;
  repositories?: readonly string[];
  scope?: ScopedComparison;
  repo?: string | null;
}

/** The caption of a comparison, as on the comparison window's title bar. */
export function comparisonTitle(from: Revision, to: Revision | null): string {
  return to
    ? tx`Changes between ${from.label} and ${to.label}`
    : tx`Changes between ${from.label} and Local Working Tree`;
}

interface CompareToolState {
  tabs: CompareTab[];
  activeId: number | null;
  swapped: boolean;
  current: ComparisonFile | null;
  /** The files of the tree's selected rows, those under selected directories included (Get). */
  selection: readonly ComparisonFile[];
  files: readonly ComparisonFile[];
  /** The last loaded comparison of each tab, shown again at once when switching back. */
  results: Record<number, ComparisonResults>;
  setResult: (id: number, result: ComparisonResults) => void;
  reviews: Record<number, TabReview>;
  setViewed: (id: number, path: string, viewed: boolean) => void;
  /** Bumped by Refresh and Get so the list reloads without leaving the tool window. */
  reloads: number;
  /** From Refresh until the shown tab's new result is in: the listed files are the old ones. */
  reloading: boolean;
  show: (
    from: Revision,
    to: Revision | null,
    repositories?: readonly string[],
    scope?: ScopedComparison,
    repo?: string | null,
  ) => void;
  activate: (id: number) => void;
  closeTab: (id: number) => void;
  close: () => void;
  toggleSwapped: () => void;
  select: (file: ComparisonFile | null) => void;
  choose: (files: readonly ComparisonFile[]) => void;
  refresh: () => void;
}

export const useCompareTool = create<CompareToolState>()((set) => ({
  tabs: [],
  activeId: null,
  swapped: false,
  current: null,
  selection: [],
  files: [],
  results: {},
  reviews: {},
  reloads: 0,
  reloading: false,
  // A comparison loaded again may hold other changes than the ones the agent rated.
  setResult: (id, result) =>
    set((s) => ({ results: { ...s.results, [id]: result }, reviews: without(s.reviews, id), reloading: false })),
  setViewed: (id, path, viewed) =>
    set((s) => {
      const review = s.reviews[id];
      if (!review) return s;
      const others = review.viewed.filter((p) => p !== path);
      return { reviews: { ...s.reviews, [id]: { ...review, viewed: viewed ? [...others, path] : others } } };
    }),
  show: (from, to, repositories, scope, repo) =>
    set((s) => {
      const id = (s.tabs.at(-1)?.id ?? 0) + 1;
      return {
        tabs: [...s.tabs, { id, title: comparisonTitle(from, to), from, to, repositories, scope, repo }],
        activeId: id,
        reloading: false,
        swapped: false,
        current: null,
        selection: [],
        files: [],
      };
    }),
  // The selection belongs to the shown list, which a tab switch remounts.
  activate: (activeId) =>
    set((s) => (s.activeId === activeId ? s : { activeId, current: null, selection: [], files: [], reloading: false })),
  closeTab: (id) => {
    const { tabs, activeId, results, reviews } = useCompareTool.getState();
    const next = tabs.filter((tab) => tab.id !== id);
    set({
      tabs: next,
      activeId: next.length ? (id === activeId ? next.at(-1)!.id : activeId) : null,
      results: without(results, id),
      reviews: without(reviews, id),
      ...(id === activeId ? { reloading: false } : {}),
      ...(id === activeId ? { current: null, selection: [], files: [] } : {}),
      ...(next.length ? {} : { swapped: false }),
    });
    if (!next.length) disposeCompareWindowNow();
  },
  close: () =>
    set({
      tabs: [],
      activeId: null,
      swapped: false,
      current: null,
      selection: [],
      files: [],
      results: {},
      reviews: {},
    }),
  // The sides are swapped for every tab, so no tab keeps its order.
  toggleSwapped: () => set((s) => ({ swapped: !s.swapped, reviews: {} })),
  select: (current) => set((s) => (s.current === current ? s : { current })),
  choose: (selection) => set({ selection }),
  refresh: () =>
    set((s) => ({
      current: null,
      selection: [],
      reloads: s.reloads + 1,
      reloading: s.activeId !== null,
      reviews: s.activeId === null ? s.reviews : without(s.reviews, s.activeId),
    })),
}));

function without<T>(byTab: Record<number, T>, id: number): Record<number, T> {
  if (!(id in byTab)) return byTab;
  const kept = { ...byTab };
  delete kept[id];
  return kept;
}

/** The repository whose changes the agent can rate: one Git repository, not a selection of paths. */
function reviewRepository(tab: CompareTab, files: readonly ComparisonFile[]): string | null {
  if (tab.scope || (tab.repositories?.length ?? 0) > 1) return null;
  const root = files[0]?.root || tab.repositories?.[0] || tab.repo || currentRepo();
  return vcsKindOf(root) === "git" ? root : null;
}

let reviewRuns = 0;

/** True of a load under way and of one that failed. */
const NOT_READY = "Wait for the comparison to load, or refresh it";
/** The agent reads the changes from `from` to `to`, and would describe the diffs shown backwards. */
const SWAPPED = "Turn off Swap Sides to order by risk";

/** Order by Risk with Agent: the list of the shown comparison, or back to its tree. */
export async function toggleReviewOrder() {
  const { activeId, tabs, files, reviews, reloading, results, swapped } = useCompareTool.getState();
  const tab = tabs.find((t) => t.id === activeId);
  if (!tab || useProject.getState().project?.trusted === false) return;
  // The palette reaches here while the button is disabled.
  if (swapped || reloading || !results[tab.id]) {
    notifications().notify({ group: "vcs", level: "info", title: swapped ? SWAPPED : NOT_READY });
    return;
  }
  if (!files.length) return;
  const repo = reviewRepository(tab, files);
  if (!repo) {
    notifications().notify({
      group: "vcs",
      level: "info",
      title: "The agent can order the files of a whole Git repository only",
    });
    return;
  }
  const put = (review: TabReview) => useCompareTool.setState((s) => ({ reviews: { ...s.reviews, [tab.id]: review } }));
  const review = reviews[tab.id];
  if (review?.status === "ready") return put({ ...review, status: "off" });
  // A request given up: its answer finds no run of its own.
  if (review?.status === "running") return put({ status: "off", viewed: [], run: ++reviewRuns });
  if (review?.order) return put({ ...review, status: "ready" });
  const run = ++reviewRuns;
  put({ status: "running", viewed: [], run });
  const wanted = () => useCompareTool.getState().reviews[tab.id]?.run === run;
  const answer = (done: Pick<TabReview, "status" | "order" | "error">) => {
    if (wanted()) put({ ...done, viewed: [], run });
  };
  try {
    // Both chunks first: an order that cannot be shown is not asked for.
    const [{ requestReviewOrder }] = await Promise.all([import("./reviewOrder/request"), ReviewOrderList.preload()]);
    const [before, after] = [tab.from.rev, tab.to?.rev ?? null];
    const order = await requestReviewOrder({ repo, before, after, files, wanted });
    answer({ status: "ready", order });
  } catch (error) {
    answer({ status: "error", error: error instanceof Error ? error.message : String(error) });
  }
}

export function jumpToComparisonSource() {
  jumpToSource(useCompareTool.getState().current);
}

function jumpToSource(current: ComparisonFile | null) {
  if (!current || current.kind === "deleted") return;
  void maybeEditorService()?.openFile(repositoryPath(current.root, current.path), { focus: true });
}

let disposeCompareWindow: (() => void) | null = null;

function ensureCompareWindow() {
  disposeCompareWindow ??= registerToolWindow({
    id: "compare",
    title: "Compare",
    icon: "diff",
    anchor: "left",
    order: 2,
    component: CompareToolWindow,
    headerContent: CompareTabs,
    tabsReplaceTitle: true,
    useBadge: () => useCompareTool((s) => s.tabs.length || null),
  });
}

function disposeCompareWindowNow() {
  hideToolWindow("compare");
  disposeCompareWindow?.();
  disposeCompareWindow = null;
}

/** Worktree diff of `rev` in the sidebar's Compare tool window (no dialog). */
export function showWorktreeComparison(rev: string, label: string, repositories?: readonly string[]) {
  // Keep the repository the comparison was opened in: Refresh and tab switches reload the list.
  const repo = repositories ? undefined : currentRepo();
  useCompareTool.getState().show({ rev, label }, null, repositories, undefined, repo);
  ensureCompareWindow();
  showToolWindow("compare", true);
}

/** Branch/revision comparison as a tab of the Compare tool window (folder/multi-selection scope included). */
export function showComparisonTab(from: Revision, to: Revision | null, scope?: ScopedComparison, repo?: string | null) {
  useCompareTool.getState().show(from, to, scope?.repositories ?? undefined, scope, repo);
  ensureCompareWindow();
  showToolWindow("compare", true);
}

// The comparisons belong to a project: a switch closes the tabs and the stripe button with them.
useProject.subscribe((current, previous) => {
  if (current.project !== previous.project) {
    useCompareTool.setState({
      tabs: [],
      activeId: null,
      swapped: false,
      current: null,
      selection: [],
      files: [],
      results: {},
      reviews: {},
    });
    disposeCompareWindowNow();
  }
});

function openComparisonSwaps(
  tabs: readonly OpenEditorTab[],
  files: readonly ComparisonFile[],
  from: Revision,
  to: Revision | null,
  prevSwapped: boolean,
  nextSwapped: boolean,
): { closeKey: string; next: DiffData }[] {
  if (!files.length || !tabs.length) return [];
  const prevItems = files.map((file) => comparisonDiffData(file, from, to, prevSwapped));
  const nextItems = files.map((file) => comparisonDiffData(file, from, to, nextSwapped));
  const byKey = new Map<string, { next: DiffData; nextKey: string }>();
  for (const [index, prev] of prevItems.entries()) {
    const next = withChain(nextItems, index);
    byKey.set(diffInput(prev).key, { next, nextKey: diffInput(next).key });
  }
  const combinedPrevKey = prevItems.length >= 2 ? combinedDiffInput({ items: prevItems }).key : null;
  const combinedNextKey = nextItems.length >= 2 ? combinedDiffInput({ items: nextItems }).key : null;
  const swaps: { closeKey: string; next: DiffData }[] = [];
  // openTabs() lists the most recently active tab first; flip background tabs before the active one.
  for (const { input } of [...tabs].reverse()) {
    if (input.kind === DIFF_KIND) {
      const match = byKey.get(input.key);
      if (match && match.nextKey !== input.key) swaps.push({ closeKey: input.key, next: match.next });
    } else if (
      input.kind === COMBINED_DIFF_KIND &&
      combinedPrevKey &&
      combinedNextKey &&
      combinedNextKey !== combinedPrevKey &&
      input.key === combinedPrevKey
    ) {
      const reveal = (input.data as CombinedDiffData).reveal;
      const at = Math.max(
        0,
        nextItems.findIndex((item) => item.path === reveal),
      );
      swaps.push({ closeKey: input.key, next: withChain(nextItems, at) });
    }
  }
  return swaps;
}

export function swapComparisonSides() {
  const { activeId, tabs: comparisons, files, swapped, toggleSwapped } = useCompareTool.getState();
  const active = comparisons.find((tab) => tab.id === activeId);
  if (!active) return;
  const prevSwapped = swapped;
  const nextSwapped = !swapped;
  toggleSwapped();
  const editor = maybeEditorService();
  const tabs = editor?.openTabs?.();
  if (!editor || !tabs?.length) return;
  const swaps = openComparisonSwaps(tabs, files, active.from, active.to, prevSwapped, nextSwapped);
  if (!swaps.length) return;
  const targetId = active.id;
  void (async () => {
    for (const { closeKey, next } of swaps) {
      if (useCompareTool.getState().activeId !== targetId || useCompareTool.getState().swapped !== nextSwapped) return;
      // oxlint-disable-next-line no-await-in-loop -- preserve active-tab order (background tabs first, active tab last)
      await openVcsDiff(next, { focus: false });
      if (useCompareTool.getState().activeId === targetId && useCompareTool.getState().swapped === nextSwapped) {
        // oxlint-disable-next-line no-await-in-loop -- close each replaced tab only after its replacement opens
        await editor.closeInput?.(closeKey);
      }
    }
  })().catch((error) => notifications().notify({ level: "error", title: "Could not show diff", body: String(error) }));
}

/** Content tabs rendered in the Compare tool window header row (#9418). */
export function CompareTabs() {
  const tabs = useCompareTool((s) => s.tabs);
  const activeId = useCompareTool((s) => s.activeId);
  const activate = useCompareTool((s) => s.activate);
  const closeTab = useCompareTool((s) => s.closeTab);
  const active = tabs.find((tab) => tab.id === activeId) ?? null;
  if (!active) return null;
  return (
    <Tabs
      variant="compact"
      className={styles.compareHeaderTabs}
      aria-label="Comparisons"
      items={tabs.map((tab) => ({
        id: String(tab.id),
        label: tab.title,
        verbatim: true,
        tooltip: tab.title,
        closable: true,
      }))}
      activeId={String(active.id)}
      onSelect={(id) => activate(Number(id))}
      onClose={(id) => closeTab(Number(id))}
      onContextMenu={(id, e) => {
        const tab = tabs.find((t) => t.id === Number(id));
        if (!tab) return;
        showContextMenu(e, [
          { id: "close", label: "Close Tab", run: () => closeTab(tab.id) },
          { id: "closeAll", label: "Close All Tabs", run: () => tabs.forEach((t) => closeTab(t.id)) },
          {
            id: "closeOthers",
            label: "Close Other Tabs",
            disabled: tabs.length < 2,
            run: () => tabs.forEach((t) => t.id !== tab.id && closeTab(t.id)),
          },
        ]);
      }}
    />
  );
}

/** The file of a comparison whose diff is `input`, with the comparison's current side order. */
export function comparisonFileForInput(
  files: readonly ComparisonFile[],
  input: EditorInput | null | undefined,
  from: Revision,
  to: Revision | null,
  swapped: boolean,
): ComparisonFile | null {
  if (!input || input.kind !== DIFF_KIND) return null;
  return files.find((file) => diffInput(comparisonDiffData(file, from, to, swapped)).key === input.key) ?? null;
}

export function CompareToolWindow() {
  const tabs = useCompareTool((s) => s.tabs);
  const activeId = useCompareTool((s) => s.activeId);
  const swapped = useCompareTool((s) => s.swapped);
  const current = useCompareTool((s) => s.current);
  const selection = useCompareTool((s) => s.selection);
  const choose = useCompareTool((s) => s.choose);
  const files = useCompareTool((s) => s.files);
  const select = useCompareTool((s) => s.select);
  const close = useCompareTool((s) => s.close);
  const results = useCompareTool((s) => s.results);
  const setResult = useCompareTool((s) => s.setResult);
  const active = tabs.find((tab) => tab.id === activeId) ?? null;
  const diffRoot = useRef<HTMLDivElement>(null);
  const reloads = useCompareTool((s) => s.reloads);
  const refresh = useCompareTool((s) => s.refresh);
  const review = useCompareTool((s) => (s.activeId === null ? undefined : s.reviews[s.activeId]));
  const setViewed = useCompareTool((s) => s.setViewed);
  const restricted = useProject((s) => s.project?.trusted === false);
  const reloading = useCompareTool((s) => s.reloading);
  const handleFiles = useCallback((files: readonly ComparisonFile[]) => {
    useCompareTool.setState({ files });
  }, []);
  // The tree follows the active diff tab as it changes (another diff tab, F7 to the next file).
  useEffect(() => {
    const follow = (input: EditorInput | null) => {
      if (!active) return;
      const file = comparisonFileForInput(files, input, active.from, active.to, swapped);
      if (file) select(file);
    };
    follow(maybeEditorService()?.activeInput?.() ?? null);
    return maybeEditorService()?.onActiveInputChange?.(follow);
  }, [active, files, swapped, select]);

  useEffect(() => {
    setContext("vcsCompareOpen", active !== null);
    return () => {
      setContext("vcsCompareOpen", false);
      setContext("vcsCompareFocus", false);
    };
  }, [active]);
  const reviewed = review?.status === "ready" ? review.order : undefined;
  // The review order and the tree hide each other: a focus in the one that goes moves to the other.
  const treeBody = useRef<HTMLDivElement>(null);
  const listLostFocus = useRef(false);
  const listRun = reviewed ? review!.run : null;
  useLayoutEffect(() => {
    const body = treeBody.current;
    const lost = listLostFocus.current;
    listLostFocus.current = false;
    if (!body) return;
    if (listRun === null) {
      if (lost) body.querySelector<HTMLElement>('[role="tree"]')?.focus();
    } else if (lost || body.contains(body.ownerDocument.activeElement)) {
      const list = diffRoot.current;
      (
        list?.querySelector<HTMLElement>("[data-review-path][aria-current]") ??
        list?.querySelector<HTMLElement>("[data-review-path]")
      )?.focus();
    }
  }, [listRun]);
  if (!active) return null;
  // Against the working tree only: the selected files take their content from the compared revision.
  const getFiles = async (chosen: readonly ComparisonFile[]) => {
    if (!chosen.length || !(await getFilesFromRevision(selectionRevisionFiles(chosen)))) return;
    refresh();
  };
  // The tree's selection is out of sight behind the review order.
  const toGet = selection.length && !reviewed ? selection : current ? [current] : [];
  const showDiff = (data: DiffData, tab = false) => {
    void (tab ? openDiff(data) : openVcsDiff(data)).catch((error) =>
      notifications().notify({ level: "error", title: "Could not show diff", body: String(error) }),
    );
  };
  // The diffs step through the files in the order of the list that opened them.
  const chainOf = (paths: readonly string[], index: number): DiffData | null => {
    const byPath = new Map(files.map((file) => [file.path, file]));
    const listed = paths.map((path) => byPath.get(path)).filter((file) => file !== undefined);
    const items = listed.map((file) => comparisonDiffData(file, active.from, active.to, swapped));
    const at = listed.findIndex((file) => file.path === paths[index]);
    return at < 0 ? null : withChain(items, at);
  };
  const showReviewed = (paths: readonly string[], index: number) => {
    const data = chainOf(paths, index);
    const file = files.find((f) => f.path === paths[index]);
    if (!data || !file) return;
    select(file);
    showDiff(data);
  };
  const notReady = reloading || !results[active.id];
  const reviewTitle = restricted
    ? tx("Project is in Restricted Mode. Trust the project to enable execution.")
    : swapped
      ? tx(SWAPPED)
      : notReady
        ? tx(NOT_READY)
        : tx("Order by Risk with Agent");
  const getItem = (chosen: readonly ComparisonFile[]): MenuItem => ({
    label: "Get",
    icon: "download",
    run: () => void getFiles(chosen),
  });
  const fileMenu = (file: ComparisonFile, diff: () => DiffData, chosen: readonly ComparisonFile[]): MenuItem[] => {
    const path = repositoryPath(file.root, file.path);
    const items: MenuItem[] = [
      { label: "Show Diff", icon: "diff", shortcut: shortcutLabel("vcs.showDiff"), run: () => showDiff(diff()) },
      { label: "Show Diff in a New Tab", icon: "diff", run: () => showDiff(diff(), true) },
      {
        label: "Jump to Source",
        icon: "external-link",
        shortcut: shortcutLabel("diff.jumpToSource"),
        disabled: file.kind === "deleted",
        run: () => jumpToSource(file),
      },
      { label: "Copy Path", icon: "copy", run: () => void writeClipboardText(path) },
      { label: "Copy File Name", icon: "copy", run: () => void writeClipboardText(baseName(path)) },
    ];
    if (file.root && vcsKindOf(file.root) === "git") {
      items.push({
        label: "Create Patch…",
        icon: "file-patch",
        run: () => showCreatePatchForComparison(file, active.to?.rev ?? null, swapped),
      });
    }
    if (!active.to) items.push(getItem(chosen));
    return items;
  };
  const handleClose = () => {
    close();
    disposeCompareWindowNow();
  };
  return (
    <div
      className={styles.comparisonWindow}
      ref={diffRoot}
      onFocusCapture={() => setContext("vcsCompareFocus", true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("vcsCompareFocus", false);
      }}
    >
      <Toolbar className={styles.compareToolActions} aria-label="Comparison actions">
        <IconButton icon="refresh" title="Refresh" action="vcs.compare.refresh" size="small" />
        <IconButton
          icon="diff"
          title="Show Diff"
          shortcut={shortcutLabel("vcs.showDiff")}
          size="small"
          disabled={!files.length}
          onClick={() => void focusedDiffSource(diffRoot.current)?.show?.()}
        />
        <IconButton
          icon="edit"
          title="Jump to Source"
          shortcut={shortcutLabel("diff.jumpToSource")}
          size="small"
          disabled={!current || current.kind === "deleted"}
          onClick={jumpToComparisonSource}
        />
        {!active.to && (
          <IconButton
            icon="download"
            title="Get"
            size="small"
            disabled={!toGet.length}
            onClick={() => void getFiles(toGet)}
          />
        )}
        <IconButton
          icon="swap-panels"
          title="Swap Sides"
          shortcut={shortcutLabel("diff.swapSides")}
          size="small"
          pressed={swapped}
          onClick={swapComparisonSides}
        />
        {reviewRepository(active, files) && (
          <IconButton
            icon="sort"
            title={reviewTitle}
            size="small"
            disabled={restricted || swapped || notReady || !files.length}
            pressed={review?.status === "running" || review?.status === "ready"}
            onClick={() => void toggleReviewOrder()}
          />
        )}
        <IconButton icon="close" title="Close" size="small" onClick={handleClose} />
      </Toolbar>
      {review?.status === "running" && (
        <div className={styles.compareNotice} role="status">
          <Spinner size={14} /> {tx("The agent is ordering the files…")}
        </div>
      )}
      {review?.status === "error" && (
        <div className={clsx(styles.error, styles.compareError)} role="alert">
          {review.error}
        </div>
      )}
      <div className={styles.compareViews}>
        {reviewed && (
          <ReviewOrderList
            key={review!.run}
            order={reviewed}
            files={files}
            current={current?.path ?? null}
            viewed={review!.viewed}
            onViewed={(path, viewed) => setViewed(active.id, path, viewed)}
            onOpen={showReviewed}
            diffRoot={diffRoot}
            diffOf={chainOf}
            onFocusLost={() => (listLostFocus.current = true)}
          />
        )}
        {/* Kept mounted: the tree loads the comparison, and again on Refresh. */}
        <div ref={treeBody} className={styles.comparisonWindowBody} aria-hidden={!!reviewed}>
          <ChangesBetweenDialog
            key={active.id}
            from={active.from}
            to={active.to}
            scope={active.scope}
            repositories={active.repositories}
            repo={active.repo}
            native
            listOnly
            swapped={swapped}
            // Read at mount only. Moved to another side, the window is mounted again and the load under
            // way is lost: without the old result it loads the comparison itself.
            cached={reloading ? null : (results[active.id] ?? null)}
            onResult={(result) => setResult(active.id, result)}
            refreshToken={reloads}
            onSelect={select}
            // Behind the list the tree stays where it is, and follows again once it is back.
            selected={reviewed ? null : current}
            onFiles={handleFiles}
            // Behind the list the tree is not the source of Show Diff.
            diffRoot={reviewed ? undefined : diffRoot}
            onShowDiff={showDiff}
            fileMenu={fileMenu}
            selectionMenu={active.to ? undefined : (chosen) => [getItem(chosen)]}
            onSelectFiles={choose}
            onClose={handleClose}
          />
        </div>
      </div>
    </div>
  );
}
