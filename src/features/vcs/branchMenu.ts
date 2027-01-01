/** Branch context menu shared by the Branches popup and the Git Log Branches pane (IDEA's Git.Branch actions). */
import type { Branch } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { showContextMenu, useContextMenuStore, type MenuItem } from "@/ui";
import { isGitActionArgument } from "@/workbench/gitActions";
import { isFavoriteBranch } from "./branches";
import {
  branchRef,
  checkoutAndUpdate,
  checkoutBranch,
  checkoutDetached,
  checkoutInRepos,
  deleteBranch,
  deleteBranches,
  deleteInRepos,
  deleteRemoteBranch,
  mergeInRepos,
  newBranchInRepos,
  renameInRepos,
  favoriteBranches,
  mergeIntoCurrent,
  newBranch,
  renameBranch,
  setFavoriteBranch,
  configuredRemoteNames,
  type BranchUpdateTarget,
} from "./branchOps";
import { branchRebaseProblem } from "./branchRebase";
import { gitBranchContextActions } from "./gitPluginActions";
import type { CommonBranch } from "./repoBranches";
import { showCompareRevisions, showDiffWithWorkingTree } from "./operations";
import { openWorktree } from "./openWorktree";
import { saveAll } from "./ops";
import { currentRepo, currentRepoRoot, focusRepo, repoName, useVcs, vcsKindOf } from "./store";
import { tx } from "@/platform/i18n";

type Run = (fn: () => unknown) => () => void;

/** One selected row of the Branches pane: a branch, or a tag/HEAD row without one. */
type SelectionTarget = { ref?: string; repo?: string; branch?: Branch };

/** Identity of a selected row's ref, so one branch listed in several repositories is still one branch. */
function selectionKey(target: SelectionTarget): string {
  return target.branch ? branchRef(target.branch.name, target.branch.remote) : `ref:${target.ref ?? ""}`;
}

function isMultiSelection(selected: readonly SelectionTarget[]): boolean {
  return new Set(selected.map(selectionKey)).size > 1;
}

function copyBranchNameItem(name: string, selected: readonly BranchUpdateTarget[], done: () => void): MenuItem {
  const names = selected.flatMap(({ branch }) => (branch ? [branch.name] : []));
  return {
    kind: "action",
    action: "vcs.copySelectedBranchName",
    label: "Copy Branch Name",
    arg: names.length ? names : name,
    before: done,
  };
}

function pullBranchItems(branch: string, cur: string | null, run: Run, repositories?: readonly string[]): MenuItem[] {
  return [
    {
      label: cur ? tx`Pull into '${cur}' Using Rebase` : tx("Pull into Current Branch Using Rebase"),
      run: run(() => executeAction("vcs.pullRemoteBranch", { branch, rebase: true, repositories })),
    },
    {
      label: cur ? tx`Pull into '${cur}' Using Merge` : tx("Pull into Current Branch Using Merge"),
      run: run(() => executeAction("vcs.pullRemoteBranch", { branch, rebase: false, repositories })),
    },
  ];
}

function pushBranchItem(branch: string, run: Run, repositories?: readonly string[]): MenuItem {
  return {
    label: "Push…",
    icon: "git-push",
    run: run(() =>
      executeAction("vcs.push", repositories ? { branch, repositories } : { branch, repo: currentRepoRoot() }),
    ),
  };
}

function updateSelection(targets: readonly BranchUpdateTarget[]) {
  return executeAction(
    "vcs.log.branches.update",
    targets.flatMap((target) => (target.branch ? [{ ...target, ref: target.branch.name }] : [])),
  );
}

/** `b` in each of `repos`: a favorite when it is one in any of them, and set in all of them (IDEA). */
function favoriteMenuItem(
  b: Branch,
  run: Run,
  repos: readonly (string | null)[],
  branches?: readonly Branch[],
): MenuItem {
  const favorite = repos.some((repo) => isFavoriteBranch(b, favoriteBranches(repo)));
  return {
    label: favorite ? "Remove from Favorites" : "Add to Favorites",
    icon: "star",
    run: run(() => Promise.all(repos.map((repo) => setFavoriteBranch(b, !favorite, repo, branches)))),
  };
}

function historyMenuItem(name: string, run: Run): MenuItem {
  return { label: "Show History", icon: "history", run: run(() => executeAction("vcs.showLog", { branch: name })) };
}

function worktreeDiffItem(rev: string, label: string, run: Run, repositories?: readonly string[]): MenuItem {
  return {
    label: "Show Diff with Working Tree",
    run: run(() => executeAction("vcs.diffWithWorkingTree", { rev, label, repositories })),
  };
}

/** Fork: menu items acting on the Branches pane's whole selection, each branch in its own repository. */
const selectionItems = new WeakSet<MenuItem>();

/**
 * Fork: whether `item` acts on the whole selection of the Branches pane, each branch in its own
 * repository, so the pane must not scope it to the right-clicked branch's repository (`inRepo`).
 */
export function actsOnSelection(item: MenuItem): boolean {
  return selectionItems.has(item);
}

function selectionItem(item: MenuItem): MenuItem {
  selectionItems.add(item);
  return item;
}

/** The selected branches, once per repository and ref. */
function selectedBranches(selected: readonly { repo?: string; branch?: Branch }[]) {
  const seen = new Set<string>();
  return selected.flatMap((t) => {
    if (!t.branch) return [];
    const repo = t.repo ?? currentRepoRoot() ?? undefined;
    const ref = branchRef(t.branch.name, t.branch.remote);
    const key = `${repo ?? ""}\u0000${ref}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ repo, ref, branch: t.branch }];
  });
}

/** Fork: Push… of several selected current branches at once, each in its own repository. */
function selectionPushItem(selected: readonly { repo?: string; branch?: Branch }[], run: Run): MenuItem | undefined {
  const list = selectedBranches(selected);
  if (list.length < 2 || !list.every((t) => t.branch.current && !t.branch.remote)) return undefined;
  const roots = [...new Set(list.flatMap((t) => (t.repo ? [t.repo] : [])))];
  return selectionItem({
    label: "Push…",
    icon: "git-push",
    run: run(() => executeAction("vcs.push", roots.length === 1 ? { repo: roots[0] } : { repositories: roots })),
  });
}

/**
 * Fork: Show Diff with Working Tree of each of several selected branches, against the working
 * tree of its own repository. One branch in several repositories is upstream's comparison of
 * those repositories; with several branches the first one opens in the Compare tool window
 * (when it is in the selected repository) and every other one in a comparison window of its
 * own, so none replaces another.
 */
function selectionDiffItem(selected: readonly { repo?: string; branch?: Branch }[], run: Run): MenuItem | undefined {
  const list = selectedBranches(selected);
  if (list.length < 2) return undefined;
  const first = list[0]!;
  if (list.every((t) => t.ref === first.ref))
    return selectionItem(
      worktreeDiffItem(
        first.ref,
        first.branch.name,
        run,
        list.flatMap((t) => (t.repo ? [t.repo] : [])),
      ),
    );
  return selectionItem({
    label: "Show Diff with Working Tree",
    run: run(async () => {
      const project = useProject.getState().project;
      await saveAll();
      if (useProject.getState().project !== project) return;
      // The first and the others open through different lazy functions, whose calls are not ordered.
      for (const [i, t] of list.entries())
        // oxlint-disable-next-line no-await-in-loop -- the tabs open in the order of the selection
        await showDiffWithWorkingTree(t.ref, t.branch.name, t.repo, i > 0);
    }),
  });
}

/**
 * Fork: one branch selected once in each of several repositories (as the Branches popup's common
 * branches), when `b` is that branch: Checkout and Compare with Current then act in all of them.
 */
function commonSelection(selected: readonly { repo?: string; branch?: Branch }[], b: Branch) {
  const list = selectedBranches(selected);
  const ref = branchRef(b.name, b.remote);
  if (list.length < 2 || !list.every((t) => t.ref === ref)) return undefined;
  const roots = list.flatMap((t) => (t.repo ? [t.repo] : []));
  if (new Set(roots).size !== list.length) return undefined;
  return { roots, anyCurrent: list.some((t) => t.branch.current), allCurrent: list.every((t) => t.branch.current) };
}

/** Fork: Checkout of a branch selected in several repositories, in each of them (none has it checked out). */
function selectionCheckoutItem(b: Branch, common: ReturnType<typeof commonSelection>, run: Run): MenuItem | undefined {
  if (!common || common.anyCurrent) return undefined;
  return selectionItem({ label: "Checkout", run: run(() => checkoutInRepos(b, common.roots)) });
}

/**
 * Fork: Compare with Current of a branch selected in several repositories, against the current branch
 * of each of them (also when it is the current branch of some of them).
 */
function selectionCompareItem(b: Branch, common: ReturnType<typeof commonSelection>, run: Run): MenuItem | undefined {
  if (!common || common.allCurrent) return undefined;
  const { heads } = useVcs.getState();
  const bases = common.roots.map((root) => heads[root]?.head);
  const base = bases[0];
  return selectionItem({
    label: base && bases.every((name) => name === base) ? tx`Compare with '${base}'` : "Compare with Current",
    icon: "diff",
    run: run(() =>
      executeAction("vcs.log.compareBranches", {
        name: b.name,
        rev: branchRef(b.name, b.remote),
        repositories: common.roots,
      }),
    ),
  });
}

interface SelectedRefPair {
  base: { name: string; rev: string };
  other: { name: string; rev: string };
  /** Repositories both selected branches were picked in. */
  repositories: string[];
}

/** The two distinct selected branches and the repositories both were picked in, for comparison actions. */
function selectedPair(selected: readonly SelectionTarget[], fallbackRepo?: string | null): SelectedRefPair | null {
  if (!selected.length || selected.some((target) => !target.branch)) return null;
  const refs = new Map<string, { name: string; rev: string; repos: Set<string | null> }>();
  for (const { branch, repo } of selected) {
    const rev = branchRef(branch!.name, branch!.remote);
    const entry = refs.get(rev) ?? { name: branch!.name, rev, repos: new Set() };
    entry.repos.add(repo ?? fallbackRepo ?? currentRepoRoot());
    refs.set(rev, entry);
  }
  const [base, other, ...rest] = refs.values();
  if (!base || !other || rest.length) return null;
  const repositories = [...base.repos].filter((repo): repo is string => !!repo && other.repos.has(repo));
  return {
    base: { name: base.name, rev: base.rev },
    other: { name: other.name, rev: other.rev },
    repositories,
  };
}

/**
 * IDEA's Compare Branches: exactly two branches selected in the Branches pane, compared with each other in the
 * repositories both were picked in; the upper one in the pane takes the place of the current branch.
 */
function compareSelectedItems(
  selected: readonly SelectionTarget[],
  run: Run,
  fallbackRepo?: string | null,
): MenuItem[] {
  const pair = selectedPair(selected, fallbackRepo);
  if (!pair) return [];
  const { base, other, repositories } = pair;
  return [
    {
      label: "Compare Branches",
      icon: "diff",
      disabled: !repositories.length,
      hint: repositories.length ? undefined : tx("Select branches from the same repository"),
      run: run(() =>
        executeAction("vcs.log.compareBranches", {
          name: other.name,
          rev: other.rev,
          base: { name: base.name, rev: base.rev },
          repositories,
        }),
      ),
    },
  ];
}

/** IDEA's Show File Differences: the changes between the two selected branches, without the commit comparison. */
function fileDifferencesItems(
  selected: readonly SelectionTarget[],
  run: Run,
  fallbackRepo?: string | null,
): MenuItem[] {
  const pair = selectedPair(selected, fallbackRepo);
  if (!pair) return [];
  const { base, other, repositories } = pair;
  const show = (repo: string) => run(() => showCompareRevisions(other.rev, base.rev, other.name, base.name, repo));
  if (!repositories.length) {
    return [
      {
        label: "Show File Differences",
        icon: "diff",
        disabled: true,
        hint: tx("Select branches from the same repository"),
      },
    ];
  }
  if (repositories.length === 1) return [{ label: "Show File Differences", icon: "diff", run: show(repositories[0]!) }];
  return [
    {
      label: "Show File Differences",
      icon: "diff",
      submenu: repositories.map((repo) => ({ label: repoName(repo), verbatim: true, run: show(repo) })),
    },
  ];
}

/**
 * IDEA's context menu for several selected branches: only actions that act on the whole selection
 * (Compare Branches, Show File Differences, Update Selected, Copy Branch Name, Delete), never a
 * single branch's Checkout / Merge / Rebase / Rename entries. Fork: with Show Diff with Working Tree
 * of each selected branch and Push… of several current ones.
 */
function selectionMenu(
  selected: readonly SelectionTarget[],
  run: Run,
  done: () => void,
  fallbackRepo?: string | null,
): MenuItem[] {
  const local = selected.filter((target) => target.branch && !target.branch.remote);
  const update: MenuItem[] =
    local.length > 1
      ? [
          {
            label: "Update Selected",
            icon: "git-pull",
            disabled: !!useVcs.getState().remoteBusy || !local.some((target) => target.branch?.upstream),
            run: run(() => updateSelection(selected)),
          },
        ]
      : [];
  const push = selectionPushItem(selected, run);
  if (push) update.push(push);
  const worktreeDiff = selectionDiffItem(selected, run);
  const copyNames = selected.flatMap((target) => (target.branch ? [target.branch.name] : []));
  const currentSelected = selected.some((target) => target.branch?.current);
  const deletable = selected.some((target) => target.branch && !target.branch.current);
  return tidySeparators([
    ...compareSelectedItems(selected, run, fallbackRepo),
    ...fileDifferencesItems(selected, run, fallbackRepo),
    ...(worktreeDiff ? [worktreeDiff] : []),
    ...(update.length ? [{ kind: "separator" } as const, ...update] : []),
    ...(copyNames.length ? [{ kind: "separator" } as const, copyBranchNameItem(copyNames[0]!, selected, done)] : []),
    { kind: "separator" },
    {
      label: "Delete",
      danger: true,
      icon: "trash",
      disabled: currentSelected || !deletable,
      run: run(() => deleteBranches(selected)),
    },
  ]);
}

function worktreeMenuItem(branch: Pick<Branch, "name" | "remote" | "current">, run: Run, repo?: string): MenuItem {
  return {
    label: tx`New Worktree from '${branch.name}'…`,
    icon: "folder",
    run: run(() =>
      executeAction("vcs.newWorktree", { repo: repo ?? currentRepo(), source: branchRef(branch.name, branch.remote) }),
    ),
  };
}

/** The Branches pane's context menu: `selected` carries the multi-selection, which Update Selected and Delete act on as a whole. */
export function branchMenu(
  b: Branch,
  current: string | null,
  done: () => void = () => {},
  {
    selected = [],
    existingWorktree,
    branches: repoBranches,
    repo = currentRepoRoot(),
    headCommit = useVcs.getState().branch?.headCommit,
  }: {
    selected?: readonly SelectionTarget[];
    existingWorktree?: string;
    /** The branches of `repo`. */
    branches?: readonly Branch[];
    /** The repository of `b`, whose favorites the menu reads and edits. */
    repo?: string | null;
    headCommit?: string | null;
  } = {},
): MenuItem[] {
  const run = (fn: () => unknown) => () => {
    done();
    void fn();
  };
  const cur = current ?? "HEAD";
  const rebaseBase = current ?? headCommit?.slice(0, 8);
  const branches = repoBranches ?? useVcs.getState().branches;
  const favoriteItem = favoriteMenuItem(b, run, [repo], repoBranches);
  // A Subversion line of development: switch to it; nothing to merge, rebase, rename or push.
  if (vcsKindOf(repo) !== "git") {
    return b.current ? [favoriteItem] : [{ label: "Switch", run: run(() => checkoutBranch(b)) }, favoriteItem];
  }
  // Several branches selected: only actions that act on the whole selection (IDEA).
  if (isMultiSelection(selected)) return selectionMenu(selected, run, done, repo);
  const extensionItems = gitBranchContextActions(b, repo ? [repo] : [], done);
  const newWorktree = worktreeMenuItem(b, run);
  // Update Selected acts on every selected local branch, each in its own repository.
  const updating = !!useVcs.getState().remoteBusy;
  const update: MenuItem =
    selected.filter((t) => t.branch && !t.branch.remote).length > 1
      ? {
          label: "Update Selected",
          icon: "git-pull",
          disabled: updating || !selected.some((target) => !target.branch?.remote && target.branch?.upstream),
          run: run(() => updateSelection(selected)),
        }
      : {
          label: "Update",
          icon: "git-pull",
          disabled: updating || !b.upstream,
          run: run(() => updateSelection([{ repo: currentRepoRoot() ?? undefined, branch: b }])),
        };
  const history = historyMenuItem(b.name, run);
  const worktreeDiff = selectionDiffItem(selected, run) ?? worktreeDiffItem(branchRef(b.name, b.remote), b.name, run);
  const common = commonSelection(selected, b);
  const selectionCompare = selectionCompareItem(b, common, run);
  const compareSelected = compareSelectedItems(selected, run, repo);
  const upstream = !b.remote && b.upstream ? branches.find((ref) => ref.remote && ref.name === b.upstream) : undefined;
  const trackedActions: MenuItem[] = upstream
    ? [
        {
          label: tx`Tracked Branch '${upstream.name}'`,
          submenu: branchMenu(upstream, current, done, { branches: repoBranches, repo }),
        },
      ]
    : [];
  if (b.current) {
    // The selected repository's branch (`inRepo` selects it first): Update and Push act on that repository.
    return [
      { label: tx`New Branch from '${b.name}'…`, icon: "branch", run: run(() => newBranch(b)) },
      newWorktree,
      { kind: "separator" },
      ...(selectionCompare ? [selectionCompare] : []),
      ...compareSelected,
      worktreeDiff,
      { kind: "separator" },
      update,
      selectionPushItem(selected, run) ?? pushBranchItem(b.name, run),
      ...trackedActions,
      { kind: "separator" },
      { label: "Rename…", run: run(() => renameBranch(b)) },
      copyBranchNameItem(b.name, selected, done),
      favoriteItem,
      history,
      ...extensionItems,
    ];
  }
  const items: MenuItem[] = [
    selectionCheckoutItem(b, common, run) ?? { label: "Checkout", run: run(() => checkoutBranch(b)) },
    ...(b.remote
      ? []
      : [
          {
            label: "Checkout and Update",
            disabled: !b.upstream || updating || !!existingWorktree,
            run: run(() => checkoutAndUpdate(b)),
          },
        ]),
    ...(existingWorktree && !b.remote
      ? [{ label: "Open Existing Worktree", icon: "folder", run: run(() => openWorktree(existingWorktree)) }]
      : []),
    { label: tx`New Branch from '${b.name}'…`, icon: "branch", run: run(() => newBranch(b)) },
    newWorktree,
    ...(rebaseBase
      ? [
          {
            label: tx`Checkout and Rebase onto '${rebaseBase}'`,
            disabled: !!existingWorktree && !b.remote,
            run: run(() => executeAction("vcs.checkoutAndRebase", { branch: b, repos: [currentRepo()] })),
          },
        ]
      : []),
    { kind: "separator" },
    selectionCompare ?? {
      label: tx`Compare with '${cur}'`,
      icon: "diff",
      run: run(() => executeAction("vcs.log.compareBranches", { name: b.name, rev: branchRef(b.name, b.remote) })),
    },
    ...compareSelected,
    worktreeDiff,
    history,
    { kind: "separator" },
    {
      label: tx`Rebase '${cur}' onto '${b.name}'`,
      disabled: !!branchRebaseProblem(b, current),
      hint: branchRebaseProblem(b, current) ?? undefined,
      run: run(() => executeAction("vcs.rebaseOntoBranch", { branch: b, repos: [currentRepoRoot()] })),
    },
    {
      label: tx`Merge '${b.name}' into '${cur}'`,
      run: run(() => mergeIntoCurrent(b.name, undefined, branchRef(b.name, b.remote))),
    },
  ];
  if (b.remote) items.push(...pullBranchItems(b.name, rebaseBase ?? null, run));
  if (!b.remote) items.push({ kind: "separator" }, update, pushBranchItem(b.name, run), ...trackedActions);
  items.push(
    { kind: "separator" },
    ...(b.remote ? [] : [{ label: "Rename…", run: run(() => renameBranch(b)) }]),
    copyBranchNameItem(b.name, selected, done),
    favoriteItem,
    {
      label: "Delete",
      danger: true,
      icon: "trash",
      run: run(() =>
        selected.length ? deleteBranches(selected) : b.remote ? deleteRemoteBranch(b.name) : deleteBranch(b.name),
      ),
    },
  );
  return [...items, ...extensionItems];
}

/** Tag entries of the Branches popup. */
export function tagMenu(
  tag: string,
  done: () => void = () => {},
  { repo = currentRepoRoot(), remotes }: { repo?: string | null; remotes?: readonly string[] } = {},
): MenuItem[] {
  const run = (fn: () => unknown) => () => {
    done();
    void fn();
  };
  const ref = `refs/tags/${tag}`;
  const pushItems: MenuItem[] = (remotes ?? []).map((remote) => ({
    label: tx`Push to ${remote}`,
    icon: "git-push",
    run: run(() => executeAction("vcs.pushTag", { tag, remote, repo })),
  }));
  const pushes: MenuItem[] =
    remotes === undefined
      ? [{ label: "Loading…", disabled: true }]
      : pushItems.length >= 6
        ? [{ label: "Push Tag", icon: "git-push", submenu: pushItems }]
        : pushItems;
  return [
    { label: "Checkout", run: run(() => checkoutDetached(ref, tag, repo)) },
    { label: tx`New Branch from '${tag}'…`, icon: "branch", run: run(() => newBranch({ tag }, repo)) },
    {
      label: tx`New Worktree from '${tag}'…`,
      icon: "folder",
      run: run(() => executeAction("vcs.newWorktree", { repo, source: ref })),
    },
    { kind: "separator" },
    {
      label: "Compare with Current",
      icon: "diff",
      run: run(() =>
        executeAction("vcs.log.compareBranches", { name: tag, rev: ref, repositories: repo ? [repo] : undefined }),
      ),
    },
    worktreeDiffItem(ref, tag, run, repo ? [repo] : undefined),
    { label: "Show History", icon: "history", run: run(() => executeAction("vcs.showLog", { branch: tag })) },
    {
      label: tx`Merge '${tag}' into Current`,
      run: run(() => executeAction("vcs.mergeTag", { tag, repo })),
    },
    { kind: "separator" },
    { label: "Delete", danger: true, icon: "trash", run: run(() => executeAction("vcs.deleteTag", { tag, repo })) },
    // Remote items arrive asynchronously. Keep the local actions at stable positions.
    ...(pushes.length ? [{ kind: "separator" } as const, ...pushes] : []),
  ];
}

/** Update only the menu that requested these remotes. */
export function showTagContextMenu(at: { clientX: number; clientY: number }, tag: string, repo: string | null) {
  const items = (remotes?: string[]) => {
    const menu = tagMenu(tag, undefined, { repo, remotes });
    return repo ? inRepo(repo, menu) : menu;
  };
  showContextMenu(at, items());
  const id = useContextMenuStore.getState().menu?.id;
  void configuredRemoteNames(repo).then((remotes) =>
    useContextMenuStore.setState((s) =>
      s.menu && s.menu.id === id ? { menu: { ...s.menu, items: items(remotes) } } : s,
    ),
  );
}

/**
 * Entries for a branch common to all repositories: each acts in every one of `roots`.
 * `current`: the branch they are all on (null when they are on different branches).
 */
export function commonBranchMenu(
  b: CommonBranch,
  all: readonly string[],
  current: string | null = null,
  done: () => void = () => {},
  checkedOutInWorktree = false,
  selected: readonly SelectionTarget[] = [],
): MenuItem[] {
  // A Git branch: a working copy among the roots takes no part.
  const roots = all.filter((root) => vcsKindOf(root) === "git");
  const extensionItems = gitBranchContextActions(b, roots, done);
  const run = (fn: () => unknown) => () => {
    done();
    void fn();
  };
  // Several branches selected: only actions that act on the whole selection (IDEA).
  if (isMultiSelection(selected)) return selectionMenu(selected, run, done);
  const newFrom: MenuItem = {
    label: tx`New Branch from '${b.name}'…`,
    icon: "branch",
    run: run(() => newBranchInRepos(roots, b)),
  };
  const rename: MenuItem = { label: "Rename…", run: run(() => renameInRepos(b.name, roots, b.upstream)) };
  const worktreeDiff = worktreeDiffItem(branchRef(b.name, b.remote), b.name, run, roots);
  const update: MenuItem = {
    label: "Update",
    icon: "git-pull",
    disabled: !b.upstream || !!useVcs.getState().remoteBusy,
    run: run(() => updateSelection(roots.map((repo) => ({ repo, branch: b })))),
  };
  const currentRoot = currentRepo();
  const worktree = worktreeMenuItem(b, run, roots.find((root) => root === currentRoot) ?? roots[0]);
  if (b.current)
    return [
      newFrom,
      worktree,
      { kind: "separator" },
      ...compareSelectedItems(selected, run),
      worktreeDiff,
      { kind: "separator" },
      update,
      pushBranchItem(b.name, run, roots),
      { kind: "separator" },
      rename,
      copyBranchNameItem(b.name, selected, done),
      ...extensionItems,
    ];
  const { heads } = useVcs.getState();
  const selectedHeads = roots.map((root) => heads[root]);
  const rebaseProblem = selectedHeads
    .flatMap((info) => (info ? [branchRebaseProblem(b, info.head)] : []))
    .find(Boolean);
  const bases = selectedHeads.map((info) => info?.head ?? info?.headCommit?.slice(0, 8) ?? current);
  const base = bases[0];
  const items: MenuItem[] = [
    { label: "Checkout", run: run(() => checkoutInRepos(b, roots)) },
    ...(b.remote
      ? []
      : [
          {
            label: "Checkout and Update",
            disabled: !b.upstream || !!useVcs.getState().remoteBusy || checkedOutInWorktree,
            run: run(() => checkoutAndUpdate(b, roots)),
          },
        ]),
    newFrom,
    worktree,
    ...(bases.every(Boolean)
      ? [
          {
            label:
              base && bases.every((name) => name === base)
                ? tx`Checkout and Rebase onto '${base}'`
                : tx("Checkout and Rebase onto Current"),
            disabled: !b.remote && (checkedOutInWorktree || selectedHeads.some((info) => info?.head === b.name)),
            run: run(() => executeAction("vcs.checkoutAndRebase", { branch: b, repos: roots })),
          },
        ]
      : []),
    { kind: "separator" },
    {
      label: base && bases.every((name) => name === base) ? tx`Compare with '${base}'` : "Compare with Current",
      icon: "diff",
      disabled: !b.remote && selectedHeads.some((info) => info?.head === b.name),
      run: run(() =>
        executeAction("vcs.log.compareBranches", {
          name: b.name,
          rev: branchRef(b.name, b.remote),
          repositories: roots,
        }),
      ),
    },
    ...compareSelectedItems(selected, run),
    // Fork: a local branch diffs with every repository's working tree even when they are on different branches.
    ...(current || roots.length === 1 || !b.remote ? [worktreeDiff] : []),
    // Fork: Show History of the common branch (the Branches pane's merged menu adds its own).
    historyMenuItem(b.name, run),
    {
      label: tx`Rebase Current onto '${b.name}'`,
      disabled: !!rebaseProblem,
      hint: rebaseProblem ?? undefined,
      run: run(() => executeAction("vcs.rebaseOntoBranch", { branch: b, repos: roots })),
    },
    {
      label: tx`Merge '${b.name}' into Current`,
      run: run(() => mergeInRepos(b.name, roots, branchRef(b.name, b.remote))),
    },
  ];
  if (!b.remote)
    items.push(
      { kind: "separator" },
      update,
      pushBranchItem(b.name, run, roots),
      { kind: "separator" },
      rename,
      copyBranchNameItem(b.name, selected, done),
      {
        label: "Delete",
        danger: true,
        icon: "trash",
        run: run(() => deleteInRepos(b.name, roots)),
      },
    );
  else
    items.push(
      { kind: "separator" },
      ...pullBranchItems(b.name, current, run, roots),
      { kind: "separator" },
      copyBranchNameItem(b.name, selected, done),
      {
        label: "Delete",
        danger: true,
        icon: "trash",
        run: run(() => deleteBranches(roots.map((repo) => ({ repo, branch: b })))),
      },
    );
  return [...items, ...extensionItems];
}

/** `items` acting on repository `root`: it is selected (with its branches loaded) before each entry runs. */
export function inRepo(root: string, items: MenuItem[]): MenuItem[] {
  const runInRepo = (run: () => unknown) => () =>
    void focusRepo(root).then(() => {
      if (currentRepo() === root) return run();
    });
  return items.map((item): MenuItem => {
    if (item.kind === "separator" || item.kind === "header") return item;
    if (item.kind === "action") {
      if (item.action === "vcs.copySelectedBranchName" || isGitActionArgument(item.arg)) return item;
      return {
        label: item.label ?? item.action,
        icon: item.icon ?? undefined,
        disabled: item.disabled,
        run: runInRepo(() => executeAction(item.action, item.arg)),
      };
    }
    const run = item.run;
    return {
      ...item,
      run: run && runInRepo(run),
      submenu: item.submenu && inRepo(root, item.submenu),
    };
  });
}

/**
 * The Branches pane's menu for branch `b`, which the repositories `roots` all have: its
 * actions act in each of them, like a common branch. `selected` holds one target per
 * repository and selected branch; with several branches selected, the menu acts on the
 * whole selection (IDEA).
 */
export function mergedBranchMenu(
  b: Branch,
  common: CommonBranch,
  roots: readonly string[],
  current: string | null,
  selected: readonly { repo?: string; branch?: Branch }[],
  done: () => void = () => {},
  checkedOutInWorktree = false,
): MenuItem[] {
  const run: Run = (fn) => () => {
    done();
    void fn();
  };
  if (isMultiSelection(selected)) return selectionMenu(selected, run, done);
  return tidySeparators([
    // Fork: commonBranchMenu's own Show History is dropped; this menu adds it after favorites.
    ...commonBranchMenu(common, roots, current, done, checkedOutInWorktree, selected).filter(
      (item) => !("label" in item && item.kind !== "action" && item.label === "Show History"),
    ),
    { kind: "separator" },
    favoriteMenuItem(b, run, roots),
    historyMenuItem(b.name, run),
  ]);
}

/** Drops leading, trailing and repeated separators. */
function tidySeparators(items: MenuItem[]): MenuItem[] {
  const out: MenuItem[] = [];
  for (const item of items) {
    const sep = "kind" in item && item.kind === "separator";
    if (sep && (!out.length || ("kind" in out.at(-1)! && out.at(-1)!.kind === "separator"))) continue;
    out.push(item);
  }
  while (out.length && "kind" in out.at(-1)! && out.at(-1)!.kind === "separator") out.pop();
  return out;
}
