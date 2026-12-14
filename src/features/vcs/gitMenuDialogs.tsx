/** Git menu dialogs: Pull…, Merge…, Rebase…, Manage Remotes… and Worktrees. */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { Branch, BranchInfo, MergeOptions, Remote, Worktree } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { notifications } from "@/workbench/contributions";
import {
  Checkbox,
  Dialog,
  HighlightedText,
  Icon,
  IconButton,
  Input,
  Select,
  T,
  Tree,
  useSanitizedField,
  type SelectOption,
  type SelectProps,
} from "@/ui";
import { sortLocal, sortRemote } from "./branches";
import { conflictActions, openConflictsInstead, validateBranchName } from "./branchOps";
import { cleanUpBranchNameOnTyping } from "@/platform/gitRefName";
import { confirmDialog, openDialog } from "./dialogs";
import { errorMessage, runOp, runRemote, saveAll } from "./ops";
import { currentRepo, loadBranches, refreshNow, repoName, selectRepo, useVcs } from "./store";
import {
  groupWorktrees,
  isCurrentWorktree,
  worktreeContainsProject,
  worktreeMoveTarget,
  type RepoWorktrees,
} from "./worktrees";
import styles from "./common.module.css";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";

// --- shared -----------------------------------------------------------------

export type MergeFlag = "noFf" | "ffOnly" | "squash" | "noCommit";

/** Flags git refuses together with `flag`. */
const EXCLUSIVE: Record<MergeFlag, MergeFlag[]> = {
  noFf: ["ffOnly", "squash"],
  ffOnly: ["noFf", "squash", "noCommit"],
  squash: ["noFf", "ffOnly"],
  noCommit: ["ffOnly"],
};

/** Merge flags that cannot be turned on next to the `on` ones (and with `--rebase`). */
export function disabledMergeFlags(on: ReadonlySet<MergeFlag>, rebase = false): Set<MergeFlag> {
  if (rebase) return new Set<MergeFlag>(["noFf", "ffOnly", "squash", "noCommit"]);
  const out = new Set<MergeFlag>();
  for (const f of on) for (const x of EXCLUSIVE[f]) out.add(x);
  return out;
}

export function mergeOptionsOf(on: ReadonlySet<MergeFlag>, message: string | null = null): MergeOptions {
  return {
    noFf: on.has("noFf"),
    ffOnly: on.has("ffOnly"),
    squash: on.has("squash"),
    noCommit: on.has("noCommit"),
    message: message?.trim() || null,
  };
}

const FLAG_LABELS: Array<[MergeFlag, string]> = [
  ["noFf", "--no-ff"],
  ["ffOnly", "--ff-only"],
  ["squash", "--squash"],
  ["noCommit", "--no-commit"],
];

function MergeFlags({
  on,
  setOn,
  rebase = false,
}: {
  on: Set<MergeFlag>;
  setOn: (next: Set<MergeFlag>) => void;
  rebase?: boolean;
}) {
  const disabled = disabledMergeFlags(on, rebase);
  return (
    <div className={styles.optionGrid} role="group" aria-label={tx("Merge options")}>
      {FLAG_LABELS.map(([flag, label]) => (
        <Checkbox
          key={flag}
          label={label}
          checked={on.has(flag)}
          disabled={disabled.has(flag) && !on.has(flag)}
          onChange={(v) => {
            const next = new Set(on);
            if (v) next.add(flag);
            else next.delete(flag);
            setOn(next);
          }}
        />
      ))}
    </div>
  );
}

/** The repository a Git dialog acts on: `initial` when it is one of the project's, else the selected one. */
export function useDialogRepo(initial?: string | null) {
  const roots = useVcs((s) => s.roots);
  const [repo, setRepo] = useState<string | null>(() =>
    initial && useVcs.getState().roots.includes(initial) ? initial : currentRepo(),
  );
  return { repo, roots, setRepo };
}

/**
 * A Git dialog's repository picker; nothing in a single-repository project. Options show the
 * repository name as is (`verbatim`, never translated) with its path beside it.
 */
export function RepoSelect({
  roots,
  value,
  onChange,
}: {
  roots: readonly string[];
  value: string | null;
  onChange: (repo: string) => void;
}) {
  if (roots.length < 2) return null;
  return (
    <>
      <div className={styles.fieldLabel}>
        <T>Repository:</T>
      </div>
      <Select
        aria-label="Repository"
        value={value ?? roots[0] ?? null}
        options={roots.map((r) => ({ value: r, label: repoName(r), verbatim: true, detail: r, icon: "folder" }))}
        onChange={onChange}
      />
    </>
  );
}

/** `load(repo)` once per repository the dialog shows; `undefined` until it settles. */
function useRepoValue<T>(repo: string | null, load: (repo: string | null) => Promise<T>): T | undefined {
  const [value, setValue] = useState<{ repo: string | null; value: T }>();
  useEffect(() => {
    let live = true;
    void load(repo)
      .then((v) => live && setValue({ repo, value: v }))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [repo]);
  return value && value.repo === repo ? value.value : undefined;
}

const NO_BRANCHES: Branch[] = [];

function useBranches(repo: string | null): Branch[] {
  return useRepoValue(repo, (r) => call(commands.vcsBranches(r))) ?? NO_BRANCHES;
}

/** `repo`'s current branch and upstream (the selected repository's at once, the others' once read). */
export function useBranchInfo(repo: string | null): BranchInfo | null {
  const [selected] = useState(() => ({ repo: currentRepo(), info: useVcs.getState().branch }));
  const read = useRepoValue(repo, (r) => call(commands.vcsBranchInfo(r)));
  return read ?? (repo === selected.repo ? selected.info : null);
}

const branchOptions = (list: readonly Branch[]): SelectOption[] =>
  list.filter((b) => !b.name.endsWith("/HEAD")).map((b) => ({ value: b.name, label: b.name, icon: "branch" }));

/** Every branch choice in these dialogs: repositories hold hundreds of branches, so type to filter, Enter picks. */
function BranchSelect(props: Omit<SelectProps, "searchable">) {
  return <Select {...props} searchable />;
}

/** Remote branches of `remote` without the remote prefix (`origin/main` → `main`). */
export function remoteBranchesOf(branches: readonly Branch[], remote: string): string[] {
  const prefix = `${remote}/`;
  return sortRemote(branches)
    .filter((b) => b.name.startsWith(prefix) && b.name !== `${prefix}HEAD`)
    .map((b) => b.name.slice(prefix.length));
}

// --- Pull -------------------------------------------------------------------

/** `repo`: the repository it starts on (the context's), else the selected one. */
export function showPullDialog(repo?: string | null) {
  openDialog((close) => <PullDialog initialRepo={repo} onClose={close} />);
}

/**
 * IDEA's Git Root choice: shown only when the project holds several repositories (the Tag
 * and Reset dialogs, the stash dialogs). The Pull, Merge, Rebase, Remotes and Worktree
 * dialogs use the labelled `RepoSelect` instead.
 */
export function RepoPicker({ repo, onChange }: { repo: string | null; onChange: (root: string) => void }) {
  const [roots] = useState(() => useVcs.getState().roots);
  if (roots.length < 2) return null;
  return (
    <Select
      aria-label="Repository"
      value={repo ?? roots[0] ?? null}
      options={roots.map((root) => ({ value: root, label: repoName(root), verbatim: true }))}
      onChange={onChange}
    />
  );
}

function PullDialog({ initialRepo, onClose }: { initialRepo?: string | null; onClose: () => void }) {
  const { repo, roots, setRepo } = useDialogRepo(initialRepo);
  const info = useBranchInfo(repo);
  const branches = useBranches(repo);
  const [remotes, setRemotes] = useState<Remote[] | null>(null);
  const [remote, setRemote] = useState<string | null>(null);
  const [chosenBranch, setBranch] = useState<string | null>(null);
  const [rebase, setRebase] = useState(false);
  const [flags, setFlags] = useState<Set<MergeFlag>>(() => new Set());

  const chooseRepo = (root: string) => {
    if (root === repo) return;
    setRepo(root);
    setRemotes(null);
    setRemote(null);
    setBranch(null);
  };

  useEffect(() => {
    let alive = true;
    call(commands.vcsRemotes(repo))
      .then((list) => {
        if (!alive) return;
        setRemotes(list);
        const upstreamRemote = info?.upstream?.split("/")[0];
        setRemote(list.find((r) => r.name === upstreamRemote)?.name ?? list[0]?.name ?? null);
      })
      .catch(() => alive && setRemotes([]));
    return () => {
      alive = false;
    };
  }, [repo, info?.upstream]);

  const remoteBranches = useMemo(() => (remote ? remoteBranchesOf(branches, remote) : []), [branches, remote]);
  // Default: the upstream's branch, else the same name as the current branch.
  const upstream = remote && info?.upstream?.startsWith(`${remote}/`) ? info.upstream.slice(remote.length + 1) : null;
  const preferred = upstream ?? info?.head ?? null;
  const branch =
    chosenBranch && remoteBranches.includes(chosenBranch)
      ? chosenBranch
      : preferred && remoteBranches.includes(preferred)
        ? preferred
        : (remoteBranches[0] ?? null);

  const run = async () => {
    if (!remote) return;
    onClose();
    await saveAll();
    await runRemote(
      {
        op: "pullFrom",
        remote,
        branches: branch ? [branch] : [],
        rebase,
        options: mergeOptionsOf(rebase ? new Set() : flags),
      },
      `${info?.head ?? "HEAD"} ← ${remote}${branch ? `/${branch}` : ""}`,
      [repo],
    );
  };

  return (
    <Dialog
      open
      title={tx`Pull to ${info?.head ?? "HEAD"}`}
      onClose={onClose}
      width={460}
      buttons={[
        { label: "Pull", role: "default", disabled: !remote, onClick: () => void run() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <RepoSelect roots={roots} value={repo} onChange={chooseRepo} />
        {remotes && !remotes.length ? (
          <>
            <div className={styles.hint}>
              <T>No remotes are configured. Add one with Git › Manage Remotes….</T>
            </div>
          </>
        ) : (
          <div className={styles.fieldRow}>
            <Select
              aria-label="Remote"
              value={remote}
              options={(remotes ?? []).map((r) => ({ value: r.name, label: r.name, detail: r.url }))}
              onChange={setRemote}
            />
            <BranchSelect
              aria-label="Remote branch"
              className={styles.grow}
              value={branch}
              placeholder="Branch"
              options={remoteBranches.map((b) => ({ value: b, label: b, icon: "branch" }))}
              onChange={setBranch}
            />
          </div>
        )}
        <div className={styles.fieldLabel}>
          <T>Options:</T>
        </div>
        <Checkbox label="--rebase" checked={rebase} onChange={setRebase} />
        <MergeFlags on={flags} setOn={setFlags} rebase={rebase} />
        <div className={styles.hint}>
          <T>Uncommitted changes are stashed before the pull and restored afterwards.</T>
        </div>
      </div>
    </Dialog>
  );
}

// --- Merge ------------------------------------------------------------------

/** `repo`: the repository it starts on (the context's), else the selected one. */
export function showMergeDialog(repo?: string | null) {
  openDialog((close) => <MergeDialog initialRepo={repo} onClose={close} />);
}

function MergeDialog({ initialRepo, onClose }: { initialRepo?: string | null; onClose: () => void }) {
  const { repo, roots, setRepo } = useDialogRepo(initialRepo);
  const head = useBranchInfo(repo)?.head ?? null;
  const branches = useBranches(repo);
  const [branch, setBranch] = useState<string | null>(null);
  const [flags, setFlags] = useState<Set<MergeFlag>>(() => new Set());
  const [withMessage, setWithMessage] = useState(false);
  const [message, setMessage] = useState("");
  const options = useMemo(
    () => [...branchOptions(sortLocal(branches).filter((b) => !b.current)), ...branchOptions(sortRemote(branches))],
    [branches],
  );

  const chooseRepo = (root: string) => {
    if (root === repo) return;
    setRepo(root);
    setBranch(null);
  };

  const run = async () => {
    if (!branch) return;
    onClose();
    await saveAll();
    const target = head ?? "HEAD";
    await runOp(
      tx`Merge ${branch} into ${target}`,
      () => call(commands.vcsMergeWith(repo, [branch], mergeOptionsOf(flags, withMessage ? message : null))),
      { success: tx`Merged ${branch} into ${target}`, errorActions: conflictActions, onError: openConflictsInstead },
    );
    await refreshNow();
  };

  return (
    <Dialog
      open
      title={tx`Merge into ${head ?? "HEAD"}`}
      onClose={onClose}
      width={460}
      buttons={[
        { label: "Merge", role: "default", disabled: !branch, onClick: () => void run() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <RepoSelect roots={roots} value={repo} onChange={chooseRepo} />
        <div className={styles.fieldLabel}>
          <T>Branch to merge:</T>
        </div>
        <BranchSelect
          aria-label="Branch to merge"
          value={branch}
          placeholder="Select branch"
          options={options}
          onChange={setBranch}
        />
        <div className={styles.fieldLabel}>
          <T>Options:</T>
        </div>
        <MergeFlags on={flags} setOn={setFlags} />
        <Checkbox label="-m (commit message)" checked={withMessage} onChange={setWithMessage} />
        {withMessage && (
          <Input
            aria-label="Commit message"
            value={message}
            placeholder={branch ? tx`Merge branch '${branch}' into ${head ?? "HEAD"}` : ""}
            onChange={(e) => setMessage(e.target.value)}
          />
        )}
      </div>
    </Dialog>
  );
}

// --- Rebase -----------------------------------------------------------------

/** `repo`: the repository it starts on (the context's), else the selected one. */
export function showRebaseDialog(repo?: string | null) {
  openDialog((close) => <RebaseDialog initialRepo={repo} onClose={close} />);
}

function RebaseDialog({ initialRepo, onClose }: { initialRepo?: string | null; onClose: () => void }) {
  const { repo, roots, setRepo } = useDialogRepo(initialRepo);
  const head = useBranchInfo(repo)?.head ?? null;
  const branches = useBranches(repo);
  const [upstream, setUpstream] = useState<string | null>(null);
  const [useOnto, setUseOnto] = useState(false);
  const [onto, setOnto] = useState<string | null>(null);
  const [rebaseMerges, setRebaseMerges] = useState(false);
  const [keepEmpty, setKeepEmpty] = useState(false);
  const options = useMemo(
    () => [...branchOptions(sortLocal(branches).filter((b) => !b.current)), ...branchOptions(sortRemote(branches))],
    [branches],
  );
  const ready = !!upstream && (!useOnto || !!onto);

  const chooseRepo = (root: string) => {
    if (root === repo) return;
    setRepo(root);
    setUpstream(null);
    setOnto(null);
  };

  const run = async () => {
    if (!upstream) return;
    onClose();
    await saveAll();
    const target = useOnto && onto ? onto : upstream;
    const current = head ?? "HEAD";
    await runOp(
      tx`Rebase ${current} onto ${target}`,
      () =>
        call(
          commands.vcsRebaseWith(repo, upstream, {
            onto: useOnto ? onto : null,
            rebaseMerges,
            keepEmpty,
          }),
        ),
      { success: tx`Rebased ${current} onto ${target}`, errorActions: conflictActions, onError: openConflictsInstead },
    );
    await refreshNow();
  };

  return (
    <Dialog
      open
      title="Rebase"
      onClose={onClose}
      width={460}
      buttons={[
        { label: "Rebase", role: "default", disabled: !ready, onClick: () => void run() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <RepoSelect roots={roots} value={repo} onChange={chooseRepo} />
        <div className={styles.fieldLabel}>
          {useOnto ? tx`Rebase commits of ${head ?? "HEAD"} not on:` : `Rebase ${head ?? "HEAD"} onto:`}
        </div>
        <BranchSelect
          aria-label="Upstream"
          value={upstream}
          placeholder="Select branch"
          options={options}
          onChange={setUpstream}
        />
        <Checkbox label="--onto" checked={useOnto} onChange={setUseOnto} />
        {useOnto && (
          <BranchSelect
            aria-label="New base"
            value={onto}
            placeholder="New base"
            options={options}
            onChange={setOnto}
          />
        )}
        <Checkbox label="--rebase-merges" checked={rebaseMerges} onChange={setRebaseMerges} />
        <Checkbox label="--keep-empty" checked={keepEmpty} onChange={setKeepEmpty} />
        <div className={styles.hint}>
          <T>Uncommitted changes are stashed before the rebase and restored afterwards.</T>
        </div>
      </div>
    </Dialog>
  );
}

// --- Manage Remotes ---------------------------------------------------------

/** Error for a remote name, or null (`existing`: the other remotes' names). */
export function validateRemoteName(name: string, existing: readonly string[]): string | null {
  const n = name.trim();
  if (!n) return "Enter a remote name";
  if (/\s/.test(n) || n.startsWith("-") || /[~^:?*[\\]/.test(n) || n.includes("..")) return "Invalid remote name";
  if (existing.includes(n)) return `Remote '${n}' already exists`;
  return null;
}

export function showManageRemotes(repo?: string | null) {
  openDialog((close) => <RemotesDialog initialRepo={repo} onClose={close} />);
}

/** A remote of one of the dialog's repositories. */
interface RemoteRef {
  repo: string | null;
  name: string;
}

function RemotesDialog({ initialRepo, onClose }: { initialRepo?: string | null; onClose: () => void }) {
  const { repo: initial, roots } = useDialogRepo(initialRepo);
  // Several repositories: each one's remotes under its name.
  const [repos] = useState<Array<string | null>>(() => (roots.length > 1 ? [...roots] : [initial]));
  const grouped = repos.length > 1;
  const [byRepo, setByRepo] = useState<ReadonlyMap<string | null, Remote[]>>(() => new Map());
  const [selected, setSelected] = useState<RemoteRef | null>(null);
  // The repository Add Remote… defaults to: the one shown first, then the last clicked.
  const [active, setActive] = useState<string | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const remotesOf = (repo: string | null) => byRepo.get(repo) ?? [];
  // A repository whose remotes cannot be read shows none and reports the error.
  const reload = () =>
    Promise.all(
      repos.map((r) =>
        call(commands.vcsRemotes(r)).then(
          (list) => [r, list] as const,
          (e: unknown) => {
            setError(errorMessage(e));
            return [r, [] as Remote[]] as const;
          },
        ),
      ),
    ).then((entries) => {
      const next = new Map(entries);
      setByRepo(next);
      setSelected((s) => {
        if (s && next.get(s.repo)?.some((r) => r.name === s.name)) return s;
        const repo = s ? s.repo : active;
        const first = next.get(repo)?.[0];
        return first ? { repo, name: first.name } : null;
      });
    });
  useEffect(() => {
    void reload();
  }, []);

  const apply = async (repo: string | null, edit: Parameters<typeof commands.vcsEditRemote>[1]) => {
    try {
      await call(commands.vcsEditRemote(repo, edit));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
    setActive(repo);
    if (edit.op !== "remove") setSelected({ repo, name: edit.op === "add" ? edit.name : edit.new_name });
    await reload();
    void loadBranches().catch(() => undefined);
  };
  const edit = (target?: RemoteRef & { remote: Remote }) =>
    openDialog((close) => (
      <RemoteEditDialog
        remote={target?.remote}
        roots={target || !grouped ? [] : (repos as string[])}
        initialRepo={target?.repo ?? active}
        existing={(repo) =>
          remotesOf(repo)
            .map((r) => r.name)
            .filter((n) => n !== target?.name)
        }
        onDone={(r) => {
          close();
          if (!r) return;
          void apply(
            target ? target.repo : r.repo,
            target
              ? { op: "edit", name: target.name, new_name: r.name, url: r.url }
              : { op: "add", name: r.name, url: r.url },
          );
        }}
      />
    ));
  const remove = async () => {
    if (!selected) return;
    const ok = await confirmDialog({
      title: "Remove Remote",
      message: tx`Remove remote '${selected.name}'? Its remote-tracking branches are deleted.`,
      okLabel: "Remove",
      danger: true,
    });
    if (ok) await apply(selected.repo, { op: "remove", name: selected.name });
  };
  const current = selected && remotesOf(selected.repo).find((r) => r.name === selected.name);
  const remoteRow = (repo: string | null, r: Remote) => {
    const isSelected = selected?.repo === repo && selected.name === r.name;
    return (
      <button
        key={r.name}
        type="button"
        role="option"
        aria-selected={isSelected}
        className={clsx(styles.manageRow, isSelected && styles.manageRowSelected)}
        onClick={() => {
          setActive(repo);
          setSelected({ repo, name: r.name });
        }}
        onDoubleClick={() => edit({ repo, name: r.name, remote: r })}
      >
        <span className={clsx(styles.fileName, grouped && styles.remoteNested)}>{r.name}</span>
        <span className={clsx(styles.fileDir, styles.mono)}>{r.url}</span>
      </button>
    );
  };

  return (
    <Dialog
      open
      title="Git Remotes"
      onClose={onClose}
      width={560}
      buttons={[{ label: "OK", role: "default", autoFocus: true, onClick: onClose }]}
    >
      <div className={styles.form}>
        <div className={styles.manageBar} role="toolbar" aria-label={tx("Remotes")}>
          <IconButton icon="plus" title="Add Remote…" size="small" onClick={() => edit()} />
          <IconButton
            icon="minus"
            title="Remove Remote"
            size="small"
            disabled={!current}
            onClick={() => void remove()}
          />
          <IconButton
            icon="edit"
            title="Edit Remote…"
            size="small"
            disabled={!current}
            onClick={() => selected && current && edit({ ...selected, remote: current })}
          />
        </div>
        <div className={styles.choiceList} role="listbox" aria-label={tx("Remotes")}>
          {grouped
            ? repos.map((repo) => (
                <div key={repo ?? ""} role="group" aria-label={repo ? repoName(repo) : undefined}>
                  <button
                    type="button"
                    className={clsx(
                      styles.remoteRepoHeader,
                      repo === active && !selected && styles.remoteRepoHeaderActive,
                    )}
                    onClick={() => {
                      setActive(repo);
                      setSelected(null);
                    }}
                  >
                    {repo ? repoName(repo) : ""}
                  </button>
                  {remotesOf(repo).map((r) => remoteRow(repo, r))}
                </div>
              ))
            : remotesOf(repos[0] ?? null).map((r) => remoteRow(repos[0] ?? null, r))}
          {!grouped && !remotesOf(repos[0] ?? null).length && (
            <div className={styles.empty}>
              <T>No remotes</T>
            </div>
          )}
        </div>
        {error && <div className={styles.error}>{error}</div>}
      </div>
    </Dialog>
  );
}

function RemoteEditDialog({
  remote,
  roots,
  initialRepo,
  existing: existingIn,
  onDone,
}: {
  remote?: Remote;
  /** Repositories a new remote can go to (a picker for several). */
  roots: readonly string[];
  initialRepo: string | null;
  /** The other remotes' names in a repository. */
  existing: (repo: string | null) => readonly string[];
  onDone: (r: { repo: string | null; name: string; url: string } | null) => void;
}) {
  const [repo, setRepo] = useState(initialRepo);
  const existing = existingIn(repo);
  const [name, setName] = useState(remote?.name ?? (existing.includes("origin") ? "" : "origin"));
  const [url, setUrl] = useState(remote?.url ?? "");
  const error = validateRemoteName(name, existing) ?? (url.trim() ? null : "Enter the remote URL");
  const submit = () => {
    if (!error) onDone({ repo, name: name.trim(), url: url.trim() });
  };
  return (
    <Dialog
      open
      title={remote ? "Edit Remote" : "Define Remote"}
      onClose={() => onDone(null)}
      width={460}
      buttons={[
        { label: "OK", role: "default", disabled: !!error, onClick: submit },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <RepoSelect roots={roots} value={repo} onChange={setRepo} />
        <label className={styles.fieldLabel}>
          <T>Name:</T>
        </label>
        <Input data-autofocus aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} />
        <label className={styles.fieldLabel}>
          <T>URL:</T>
        </label>
        <Input aria-label="URL" mono value={url} onChange={(e) => setUrl(e.target.value)} />
        {error && (name || url) && <div className={styles.error}>{error}</div>}
      </form>
    </Dialog>
  );
}

// --- Worktrees --------------------------------------------------------------

/** Default folder of a new worktree: next to the repository, `<repo>-<branch>`. */
export function defaultWorktreePath(repoRoot: string, branch: string): string {
  const sep = repoRoot.includes("\\") && !repoRoot.includes("/") ? "\\" : "/";
  const trimmed = repoRoot.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const parent = cut > 0 ? trimmed.slice(0, cut) : trimmed;
  const name = trimmed.slice(cut + 1);
  const suffix = branch.replace(/[\\/]/g, "-");
  return `${parent}${sep}${name}-${suffix || "worktree"}`;
}

/** Worktrees…; `repo` (a project repository) is selected first, the panel's picker switches it. */
export function showWorktrees(repo?: string | null) {
  if (repo && useVcs.getState().roots.includes(repo)) void selectRepo(repo);
  openDialog((close) => <WorktreesDialog onClose={close} />);
}

export function showNewWorktree(onCreated?: () => void, repo?: string | null) {
  openDialog((close) => (
    <NewWorktreeDialog
      initialRepo={repo}
      onClose={(created) => {
        close();
        if (created) onCreated?.();
      }}
    />
  ));
}

function WorktreesDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog
      open
      title="Worktrees"
      onClose={onClose}
      width={620}
      buttons={[{ label: "Close", role: "default", autoFocus: true, onClick: onClose }]}
    >
      <WorktreesPanel className={styles.form} />
    </Dialog>
  );
}

/** A repository section of the Worktrees tree; its children are the repository's worktrees. */
interface WorktreeNode {
  key: string;
  label: string;
  worktree?: Worktree;
  children?: WorktreeNode[];
}

/** The Worktrees picker's choice of every repository at once. */
const ALL_REPOS = "\u0000all";

/**
 * The worktrees of the project's repositories as a tree, styled like the Log's Branches
 * pane, with New / Remove / Move / Open: the Worktrees dialog's content and the Git tool
 * window's Worktrees tab. With several repositories a picker chooses the one shown and
 * acted upon (the selected repository first, as the other Git dialogs), or All of them.
 * `listClassName` replaces the dialog's default height.
 */
export function WorktreesPanel({ className, listClassName }: { className?: string; listClassName?: string }) {
  const projectRoot = useProject((s) => s.project?.root);
  const repo = useVcs((s) => s.repo);
  const repos = useVcs((s) => s.roots);
  /** "All" in the picker: every repository's worktrees, the picked one otherwise. */
  const [showAll, setShowAll] = useState(false);
  const picked = repo && repos.includes(repo) ? repo : (repos[0] ?? null);
  const scoped = !showAll && repos.length > 1 && !!picked;
  const [loaded, setLoaded] = useState<RepoWorktrees[]>([]);
  /** The selected tree row (`r:` repository, `w:` worktree). */
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The last reload wins: a scan of the roots may change them while it runs. */
  const run = useRef(0);
  const reload = () => {
    const id = ++run.current;
    return Promise.all(
      repos.map((root) =>
        call(commands.vcsWorktrees(root)).then(
          (worktrees): RepoWorktrees => ({ root, worktrees }),
          (e): RepoWorktrees => ({ root, worktrees: [], error: errorMessage(e) }),
        ),
      ),
    ).then((lists) => {
      if (id !== run.current) return;
      setLoaded(groupWorktrees(lists));
      setError(null);
    });
  };
  useEffect(() => {
    void reload();
  }, [repos]);
  // The picked repository's group: a linked worktree opened as a root of its own is
  // grouped under its main repository, so the group is found by any of its worktrees.
  const groups = useMemo(
    () =>
      scoped && picked
        ? loaded.filter(
            (g) => isCurrentWorktree(g.root, picked) || g.worktrees.some((w) => isCurrentWorktree(w.path, picked)),
          )
        : loaded,
    [loaded, scoped, picked],
  );
  const tree = useMemo(
    () =>
      groups.map((group): WorktreeNode => ({
        // The main worktree names a repository across reloads (its linked roots come and go).
        key: `r:${group.worktrees.find((w) => w.main)?.path ?? group.root}`,
        label: repoName(group.root),
        children: group.worktrees.map((w): WorktreeNode => ({
          key: `w:${w.path}`,
          label: w.branch ?? (w.head ? w.head.slice(0, 8) : tx("(bare)")),
          worktree: w,
        })),
      })),
    [groups],
  );
  const currentGroup = selected?.startsWith("w:")
    ? groups.find((g) => g.worktrees.some((w) => `w:${w.path}` === selected))
    : undefined;
  const current = currentGroup?.worktrees.find((w) => `w:${w.path}` === selected);
  const containsProject = !!current && worktreeContainsProject(current.path, projectRoot);
  const selectedKeys = useMemo(() => new Set(selected ? [selected] : []), [selected]);
  const isCurrent = (path: string) => repos.some((root) => isCurrentWorktree(path, root));
  const icon = (node: WorktreeNode) =>
    node.worktree ? (isCurrent(node.worktree.path) ? "current-branch" : "branch") : "folder";
  const detail = (node: WorktreeNode) => {
    const w = node.worktree;
    if (!w) return "";
    const current = isCurrent(w.path);
    // "main" only when the main worktree is not the one this window works in.
    const flags = [
      current ? tx("current") : w.main ? "main" : w.locked ? tx("locked") : w.prunable ? tx("prunable") : "",
    ].filter(Boolean);
    return [...flags, w.path].join("  ");
  };

  const remove = async () => {
    if (!current || !currentGroup || current.main || containsProject) return;
    const ok = await confirmDialog({
      title: "Remove Worktree",
      message: tx`Remove the worktree at ${current.path}? Its folder is deleted.`,
      okLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    try {
      await call(commands.vcsRemoveWorktree(currentGroup.root, current.path, false));
    } catch (e) {
      const force = await confirmDialog({
        title: "Remove Worktree",
        message: tx`${errorMessage(e)}\n\nRemove it anyway, discarding its changes?`,
        okLabel: "Force Remove",
        danger: true,
      });
      if (force)
        await call(commands.vcsRemoveWorktree(currentGroup.root, current.path, true)).catch((x) =>
          setError(errorMessage(x)),
        );
    }
    setSelected(null);
    await reload();
  };

  const move = async () => {
    if (!current || !currentGroup || current.main || containsProject) return;
    const { open } = await import("@/platform/dialog");
    const picked = await open({
      directory: true,
      multiple: false,
      title: tx("Move Worktree"),
      defaultPath: current.path.replace(/[\\/][^\\/]+[\\/]?$/, "") || undefined,
    });
    const folder = Array.isArray(picked) ? picked[0] : picked;
    if (!folder) return;
    const to = worktreeMoveTarget(current.path, folder);
    if (isCurrentWorktree(to, current.path)) return;
    const ok = await confirmDialog({
      title: "Move Worktree",
      message: tx`Move the worktree at ${current.path} to ${to}?`,
      okLabel: "Move",
    });
    if (!ok) return;
    try {
      await call(commands.vcsMoveWorktree(currentGroup.root, current.path, to));
      setSelected(`w:${to}`);
    } catch (e) {
      setError(errorMessage(e));
    }
    await reload();
  };

  return (
    <div className={className}>
      <div className={styles.manageBar} role="toolbar" aria-label={tx("Worktrees")}>
        {repos.length > 1 && (
          <Select
            aria-label="Repository"
            value={showAll ? ALL_REPOS : picked}
            options={[
              { value: ALL_REPOS, label: "All" },
              ...repos.map((r) => ({ value: r, label: repoName(r), verbatim: true, icon: "folder" as const })),
            ]}
            onChange={(r) => {
              setSelected(null);
              setShowAll(r === ALL_REPOS);
              if (r !== ALL_REPOS) void selectRepo(r);
            }}
          />
        )}
        <IconButton icon="refresh" title="Refresh" size="small" onClick={() => void reload()} />
        <IconButton
          icon="plus"
          title="New Worktree…"
          size="small"
          onClick={() =>
            showNewWorktree(() => void reload(), scoped ? picked : (currentGroup?.root ?? repo ?? repos[0]))
          }
        />
        <IconButton
          icon="minus"
          title={containsProject ? "Cannot remove a worktree containing the open project." : "Remove Worktree"}
          aria-label="Remove Worktree"
          size="small"
          disabled={!current || current.main || containsProject}
          onClick={() => void remove()}
        />
        <IconButton
          icon="export"
          title={containsProject ? "Cannot move a worktree containing the open project." : "Move Worktree…"}
          aria-label="Move Worktree…"
          size="small"
          disabled={!current || current.main || containsProject}
          onClick={() => void move()}
        />
        <IconButton
          icon="folder"
          title="Open in New Window"
          size="small"
          disabled={!current}
          onClick={() => current && void executeAction("file.openProjectPath", current.path)}
        />
      </div>
      <Tree<WorktreeNode>
        // A new set of repositories starts with every section expanded.
        key={tree.map((n) => n.key).join("|")}
        roots={tree}
        getKey={(n) => n.key}
        getLabel={(n) => n.label}
        getChildren={(n) => n.children}
        isExpandable={(n) => !!n.children}
        renderNode={(node, state) => (
          <>
            <Icon name={icon(node)} size={16} className={styles.worktreeIcon} />
            <HighlightedText className={styles.worktreeLabel} text={node.label} indices={state.matches} tone="accent" />
            {node.worktree && <span className={styles.worktreeDetail}>{detail(node)}</span>}
          </>
        )}
        defaultExpanded={tree.map((n) => n.key)}
        selected={selectedKeys}
        multiSelect={false}
        onSelectionChange={(selection) => setSelected([...selection][0] ?? null)}
        onActivate={(n) => n.worktree && void executeAction("file.openProjectPath", n.worktree.path)}
        className={listClassName ?? styles.worktreeListDialog}
        aria-label="Worktrees"
      />
      {groups.map(
        (group) =>
          group.error && (
            <div key={group.root} className={styles.error}>
              {group.error}
            </div>
          ),
      )}
      {error && <div className={styles.error}>{error}</div>}
    </div>
  );
}

function NewWorktreeDialog({
  initialRepo,
  onClose,
}: {
  initialRepo?: string | null;
  onClose: (created: boolean) => void;
}) {
  const { repo, roots, setRepo } = useDialogRepo(initialRepo);
  const [projectRoot] = useState(() => useVcs.getState().root ?? "");
  const root = repo ?? projectRoot;
  const branches = useBranches(repo);
  const [source, setSource] = useState<string | null>(null);
  const [createBranch, setCreateBranch] = useState(true);
  const [newBranch, setNewBranch] = useState("");
  const { ref: branchRef, clean: cleanBranch } = useSanitizedField(cleanUpBranchNameOnTyping);
  const [path, setPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const options = useMemo(
    () => [...branchOptions(sortLocal(branches)), ...branchOptions(sortRemote(branches))],
    [branches],
  );
  const sourceRemote = branches.find((b) => b.name === source)?.remote ?? false;
  // A remote branch `origin/x` suggests the local name `x`.
  const shortSource = source && sourceRemote ? source.slice(source.indexOf("/") + 1) : (source ?? "");
  const suggestedBranch = source ? (sourceRemote ? shortSource : `${shortSource}-wt`) : "";
  const branchName = newBranch.trim() || suggestedBranch;
  const target = path ?? (source ? defaultWorktreePath(root, createBranch ? branchName : shortSource) : "");
  const invalid = !source
    ? "Choose what to check out"
    : createBranch
      ? validateBranchName(branchName)
      : !target.trim()
        ? "Enter a folder"
        : null;

  const create = async () => {
    if (invalid || !source) return;
    try {
      await call(commands.vcsAddWorktree(repo, target.trim(), source, createBranch ? branchName : null));
      notifications().notify({ group: "vcs", level: "info", title: `Created worktree at ${target.trim()}` });
      void loadBranches().catch(() => undefined);
      onClose(true);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Dialog
      open
      title="New Worktree"
      onClose={() => onClose(false)}
      width={520}
      buttons={[
        { label: "Create", role: "default", disabled: !!invalid, onClick: () => void create() },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.form}>
        <RepoSelect
          roots={roots}
          value={repo}
          onChange={(r) => {
            setRepo(r);
            setSource(null);
          }}
        />
        <div className={styles.fieldLabel}>
          <T>Check out:</T>
        </div>
        <BranchSelect
          aria-label="Check out"
          value={source}
          placeholder="Select branch"
          options={options}
          onChange={setSource}
        />
        <Checkbox label="Create a new branch" checked={createBranch} onChange={setCreateBranch} />
        {createBranch && (
          <Input
            ref={branchRef}
            aria-label="New branch name"
            mono
            value={newBranch}
            placeholder={suggestedBranch}
            onChange={(e) => setNewBranch(cleanBranch(e))}
          />
        )}
        <div className={styles.fieldLabel}>
          <T>Folder:</T>
        </div>
        <Input aria-label="Folder" mono value={target} onChange={(e) => setPath(e.target.value)} />
        {(error ?? (source && invalid)) && <div className={styles.error}>{error ?? invalid}</div>}
      </div>
    </Dialog>
  );
}
