/**
 * MSBuild binary log viewer, opened for `.binlog` files: how the build went, the project → target
 * → task tree with each node's place on the build's timeline, search over every name and message,
 * and the details of the selected node (files, durations, command lines, its messages).
 *
 * A log is a file anyone can send: its texts show as text only, and a path in it opens only when
 * the user asks for it.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import type { Binlog, BinlogProject, BinlogSeverity, BinlogTarget, BinlogTask } from "@/bindings";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import {
  Button,
  Checkbox,
  EmptyState,
  Icon,
  IconButton,
  List,
  ProgressBar,
  SearchField,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  Tree,
  listNavigate,
  selectableText,
  type IconName,
  type TreeHandle,
} from "@/ui";
import { copySelectionOnKeyDown } from "@/ui/selectableText";
import { maybeEditorService, type EditorInput } from "@/workbench/contributions";
import { formatDuration } from "../model";
import {
  ancestorKeys,
  buildStatus,
  carryOver,
  childNodes,
  findBinlogNode,
  hasChildren,
  indexLog,
  initialExpansion,
  logNotices,
  messageFile,
  messagesOf,
  missingResult,
  nodeLabel,
  openablePath,
  projectContext,
  rootNodes,
  searchInSlices,
  skipText,
  slowestTargets,
  timelineBar,
  underSkippedTarget,
  withSkipped,
  type BinlogIndex,
  type BinlogMessageNode,
  type BinlogNode,
  type BuildStatus,
  type SearchHit,
  type SearchResult,
} from "./model";
import { useBinlog, type BinlogState } from "./useBinlog";
import styles from "./Binlog.module.css";

/** Messages the details list at most; the tree has them all. */
const DETAIL_MESSAGES = 200;

const SEVERITY_ICON: Record<BinlogSeverity, IconName> = {
  error: "error",
  warning: "warning",
  high: "info",
  normal: "info",
  low: "info",
};

const STATUS_ICON: Record<BuildStatus, IconName> = {
  succeeded: "success",
  failed: "error",
  cancelled: "warning",
  unfinished: "warning",
};

function statusText(status: BuildStatus): string {
  switch (status) {
    case "succeeded":
      return tx`Build succeeded`;
    case "failed":
      return tx`Build failed`;
    case "cancelled":
      return tx`Build cancelled`;
    case "unfinished":
      return tx`Build not finished`;
  }
}

function openAt(path: string, line = 0, col = 0) {
  void maybeEditorService()
    ?.openFile(path, {
      selection: line > 0 ? { line: line - 1, col: Math.max(0, col - 1) } : undefined,
      focus: true,
    })
    .catch(() => undefined);
}

/** The path a node opens; null when it has none. */
function nodeFile(ix: BinlogIndex, n: BinlogNode, trusted: readonly string[]): string | null {
  switch (n.kind) {
    case "project":
      return openablePath(n.project.file, { base: null, trusted });
    case "target":
      return openablePath(n.target.file, { base: n.project.file, trusted });
    case "message":
      return messageFile(ix, n, trusted);
    default:
      return null;
  }
}

type Run = BinlogProject | BinlogTarget | BinlogTask;

/** The project, target or task that ran; null for the other nodes. */
function runOf(n: BinlogNode): Run | null {
  if (n.kind === "project") return n.project;
  if (n.kind === "task") return n.task;
  return n.kind === "target" && !n.target.skipped ? n.target : null;
}

/** What went wrong with a node, in words: colour alone does not say it. */
function troubleText(log: Binlog, n: BinlogNode): string | null {
  const run = runOf(n);
  if (!run || run.succeeded) return null;
  return missingText(log, run) ?? tx`Failed`;
}

function missingText(log: Binlog, run: Run): string | null {
  const missing = missingResult(log, run);
  return missing && (missing === "unknown" ? tx`result unknown` : tx`not finished`);
}

function ariaLabel(log: Binlog, n: BinlogNode): string {
  const run = runOf(n);
  const parts = [
    n.kind === "message" ? n.message.code : null,
    nodeLabel(n),
    n.kind === "project" ? projectContext(n.project) : null,
    n.kind === "target" && n.target.skipped ? skipText(n.target.skipped) : null,
    n.kind === "diagnostics" || n.kind === "messages" ? n.items.length.toLocaleString() : null,
    troubleText(log, n),
    run && !missingResult(log, run) ? formatDuration(run.durationMs) : null,
  ];
  return parts.filter((p) => !!p).join(", ");
}

const PROJECT_ICONS: Array<[RegExp, IconName]> = [
  [/\.slnx?$/i, "project-solution"],
  [/\.csproj$/i, "project-csharp"],
  [/\.fsproj$/i, "project-fsharp"],
  [/\.vbproj$/i, "project-vb"],
];

/** Not `fileIconName`: it looks the name up as it is, and a log names its projects as it likes. */
const projectIcon = (name: string): IconName => PROJECT_ICONS.find(([re]) => re.test(name))?.[1] ?? "project-dotnet";

function nodeIcon(n: BinlogNode, failed: boolean): IconName {
  if (n.kind === "message") return SEVERITY_ICON[n.message.severity];
  if (failed) return "error";
  switch (n.kind) {
    case "diagnostics":
      return n.items.some((m) => m.severity === "error") ? "error" : "warning";
    case "messages":
      return "info";
    case "project":
      return projectIcon(n.project.name);
    case "target":
      return "build-task-group";
    case "task":
      return "build-task";
  }
}

function NodeRow({ log, n }: { log: Binlog; n: BinlogNode }) {
  const run = runOf(n);
  const missing = run && missingText(log, run);
  const failed = !!run && !run.succeeded && !missing;
  const bar = run && timelineBar(run.startMs, run.durationMs, log.durationMs);
  return (
    <span className={clsx(styles.row, n.kind === "target" && n.target.skipped && styles.low)}>
      <Icon
        name={nodeIcon(n, failed)}
        size={16}
        className={n.kind === "message" ? styles[`sev-${n.message.severity}`] : failed ? styles.failed : undefined}
      />
      {n.kind === "message" && n.message.code && <span className={styles.code}>{n.message.code}</span>}
      <span
        className={clsx(
          styles.name,
          failed && styles.failed,
          n.kind === "message" && n.message.severity === "low" && styles.low,
        )}
      >
        {nodeLabel(n)}
      </span>
      {(n.kind === "diagnostics" || n.kind === "messages") && (
        <span className={styles.muted}>{n.items.length.toLocaleString()}</span>
      )}
      {n.kind === "project" && (
        <span className={styles.context}>
          {[projectContext(n.project), n.project.entryTargets].filter((s) => !!s).join(" · ")}
        </span>
      )}
      {n.kind === "target" && n.target.skipped && <span className={styles.context}>{skipText(n.target.skipped)}</span>}
      {missing && <span className={styles.duration}>{missing}</span>}
      {run && !missing && <span className={styles.duration}>{formatDuration(run.durationMs)}</span>}
      {bar && !missing && (
        <span className={styles.track}>
          <span
            className={clsx(styles.bar, failed && styles.barFailed)}
            style={{ left: `${bar.left * 100}%`, width: `${bar.width * 100}%` }}
          />
        </span>
      )}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Details

function Prop({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt className={styles.propName}>{name}</dt>
      <dd className={styles.propValue}>{children}</dd>
    </>
  );
}

/** A file as the log names it: a link when it opens. */
function FileName({
  file,
  path,
  line = 0,
  col = 0,
}: {
  file: string;
  path: string | null;
  line?: number;
  col?: number;
}) {
  const text = `${file}${line > 0 ? `:${line}${col > 0 ? `:${col}` : ""}` : ""}`;
  if (!path) return <span className={styles.file}>{text}</span>;
  return (
    <button
      type="button"
      className={clsx(styles.file, styles.link)}
      title={path}
      onClick={() => openAt(path, line, col)}
    >
      {text}
    </button>
  );
}

function Outcome({ log, run }: { log: Binlog; run: Run }) {
  const missing = missingResult(log, run);
  if (missing) return missing === "unknown" ? tx`Unknown` : tx`Not finished`;
  return (
    <span className={run.succeeded ? styles.ok : styles.failed}>{run.succeeded ? tx`Succeeded` : tx`Failed`}</span>
  );
}

interface DetailProps {
  ix: BinlogIndex;
  trusted: readonly string[];
}

function MessageList({ ix, trusted, items }: DetailProps & { items: readonly BinlogMessageNode[] }) {
  if (!items.length) return null;
  const n = (items.length - DETAIL_MESSAGES).toLocaleString();
  return (
    <ul className={styles.messages}>
      {items.slice(0, DETAIL_MESSAGES).map((node) => {
        const m = node.message;
        return (
          <li key={node.key} className={styles.message}>
            <Icon name={SEVERITY_ICON[m.severity]} size={14} className={styles[`sev-${m.severity}`]} />
            <div className={styles.messageBody}>
              <div className={styles.messageText}>
                {m.code && <span className={styles.code}>{m.code} </span>}
                {m.text}
              </div>
              {m.file && <FileName file={m.file} path={messageFile(ix, node, trusted)} line={m.line} col={m.col} />}
            </div>
          </li>
        );
      })}
      {items.length > DETAIL_MESSAGES && <li className={styles.muted}>{tx`and ${n} more`}</li>}
    </ul>
  );
}

function Summary({ ix }: { ix: BinlogIndex }) {
  const { log } = ix;
  const slow = useMemo(() => slowestTargets(ix), [ix]);
  const heading = useId();
  const top = slow[0]?.target.durationMs ?? 0;
  return (
    <>
      <dl className={styles.props}>
        <Prop name={tx`Duration`}>{formatDuration(log.durationMs)}</Prop>
        <Prop name={tx`Project builds`}>{log.projects.length.toLocaleString()}</Prop>
        <Prop name={tx`Errors`}>{log.errors.toLocaleString()}</Prop>
        <Prop name={tx`Warnings`}>{log.warnings.toLocaleString()}</Prop>
        <Prop name={tx`Format`}>{String(log.formatVersion)}</Prop>
      </dl>
      {top > 0 && (
        <>
          <h3 id={heading} className={styles.heading}>
            <T>Slowest targets</T>
          </h3>
          <ul className={styles.chart} aria-labelledby={heading}>
            {slow.map(({ key, project, target }) => (
              <li key={key} className={styles.chartRow}>
                <span className={styles.name}>
                  {target.name} <span className={styles.muted}>{project}</span>
                </span>
                <span className={styles.chartTrack}>
                  <span className={styles.bar} style={{ left: 0, width: `${(target.durationMs / top) * 100}%` }} />
                </span>
                <span className={styles.duration}>{formatDuration(target.durationMs)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

function Detail({ ix, trusted, node }: DetailProps & { node: BinlogNode }) {
  const { log } = ix;
  const items = useMemo(() => messagesOf(ix, node), [ix, node]);
  const run = runOf(node);
  const path = nodeFile(ix, node, trusted);
  return (
    <>
      {run || node.kind === "target" ? (
        <dl className={styles.props}>
          {node.kind === "project" && (
            <>
              <Prop name={tx`Project`}>
                <FileName file={node.project.file} path={path} />
              </Prop>
              {node.project.targetFramework && <Prop name={tx`Target framework`}>{node.project.targetFramework}</Prop>}
              {node.project.configuration && <Prop name={tx`Configuration`}>{node.project.configuration}</Prop>}
              <Prop name={tx`Targets`}>{node.project.entryTargets || tx`(default)`}</Prop>
              <Prop name={tx`Errors`}>{node.project.errors.toLocaleString()}</Prop>
              <Prop name={tx`Warnings`}>{node.project.warnings.toLocaleString()}</Prop>
            </>
          )}
          {node.kind === "task" && <Prop name={tx`Task`}>{node.task.name}</Prop>}
          {(node.kind === "target" || node.kind === "task") && (
            <>
              <Prop name={tx`Target`}>{node.target.name}</Prop>
              <Prop name={tx`Project`}>{node.project.name}</Prop>
            </>
          )}
          {node.kind === "target" && (
            <>
              {node.target.file && (
                <Prop name={tx`Defined in`}>
                  <FileName file={node.target.file} path={path} />
                </Prop>
              )}
              {node.target.parent && <Prop name={tx`Run for`}>{node.target.parent}</Prop>}
              {node.target.skipped && <Prop name={tx`Skipped`}>{skipText(node.target.skipped)}</Prop>}
            </>
          )}
          {run && (
            <>
              <Prop name={tx`Result`}>
                <Outcome log={log} run={run} />
              </Prop>
              <Prop name={tx`Started`}>{formatDuration(run.startMs)}</Prop>
              {!missingResult(log, run) && <Prop name={tx`Duration`}>{formatDuration(run.durationMs)}</Prop>}
            </>
          )}
        </dl>
      ) : null}
      {node.kind === "task" && node.task.commandLine && (
        <>
          <h3 className={styles.heading}>
            <T>Command line</T>
          </h3>
          <pre className={styles.command}>{node.task.commandLine}</pre>
        </>
      )}
      <MessageList ix={ix} trusted={trusted} items={items} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Search

function Results({
  result,
  active,
  onActive,
  onPick,
}: {
  result: SearchResult;
  active: number;
  onActive: (index: number) => void;
  onPick: (hit: SearchHit) => void;
}) {
  const n = String(result.hits.length);
  return (
    <>
      {result.more && <p className={styles.notices}>{tx`Showing the first ${n} results.`}</p>}
      <List<SearchHit>
        aria-label={tx`Search results`}
        items={result.hits}
        getKey={(h) => h.key}
        activeIndex={active}
        onActiveChange={onActive}
        onActivate={onPick}
        empty={<EmptyState title={tx`Nothing found`} />}
        renderItem={(h) => (
          <span className={styles.row}>
            <Icon name={hitIcon(h)} size={16} className={h.severity ? styles[`sev-${h.severity}`] : undefined} />
            <span className={styles.name}>{h.text}</span>
            <span className={styles.location}>{h.location}</span>
          </span>
        )}
      />
    </>
  );
}

function hitIcon({ kind, severity, location }: SearchHit): IconName {
  if (severity) return SEVERITY_ICON[severity];
  // A project's location is its name.
  if (kind === "project") return projectIcon(location);
  return kind === "task" ? "build-task" : "build-task-group";
}

// ---------------------------------------------------------------------------

interface LogViewProps extends Pick<BinlogState, "error" | "reading"> {
  log: Binlog;
  path: string;
  reload: () => void;
}

function LogView({ log, path, error, reading, reload }: LogViewProps) {
  const index = useMemo(() => indexLog(log), [log]);
  const [showSkipped, setShowSkipped] = useState(false);
  const ix = useMemo(() => withSkipped(index, showSkipped), [index, showSkipped]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => initialExpansion(index));
  const [selected, setSelected] = useState<string | null>(null);
  const selection = useMemo(() => new Set(selected ? [selected] : []), [selected]);
  const node = useMemo(() => (selected ? findBinlogNode(index, selected) : undefined), [index, selected]);
  const notices = useMemo(() => logNotices(log), [log]);
  const status = buildStatus(log);
  const root = useProject((s) => s.project?.root);
  const trusted = useMemo(() => (root ? [path, root] : [path]), [path, root]);

  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ query: string; result: SearchResult } | null>(null);
  const [hit, setHit] = useState(0);
  const text = query.trim();
  const changeQuery = (next: string) => {
    setQuery(next);
    if (!next.trim()) setFound(null);
  };
  useEffect(() => {
    if (!text) return;
    return searchInSlices(index, text, (result) => {
      setFound({ query: text, result });
      setHit(0);
    });
  }, [index, text]);

  const tree = useRef<TreeHandle>(null);
  const [reveal, setReveal] = useState<{ key: string | null; focus: boolean } | null>(null);
  // Once the rows above it are open and the tree is back.
  useEffect(() => {
    if (!reveal) return;
    if (reveal.key) tree.current?.reveal(reveal.key);
    if (reveal.focus) tree.current?.focus();
    else if (!reveal.key) tree.current?.clearSelection();
  }, [reveal]);

  const [shown, setShown] = useState(index);
  if (shown !== index) {
    // The log was read again: its nodes have other keys, and the results are of the earlier one.
    const kept = carryOver(shown, ix, expanded, selected);
    setShown(index);
    setExpanded(kept.expanded);
    setSelected(kept.selected);
    setFound(null);
    // Also with nothing selected: after Summary the tree still has its keyboard position.
    if (!kept.selected || kept.selected !== selected) setReveal({ key: kept.selected, focus: false });
  }
  const goTo = (key: string) => {
    if (underSkippedTarget(index, key)) setShowSkipped(true);
    setExpanded((open) => new Set([...open, ...ancestorKeys(index, key)]));
    setSelected(key);
    changeQuery("");
    setReveal({ key, focus: true });
  };

  // The results move and open from the field, as in the IDE's other searches.
  const onSearchKeyDown = (e: KeyboardEvent) => {
    if (!text) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      changeQuery("");
      setReveal({ key: null, focus: true });
      return;
    }
    // Results of an earlier text are still shown while the new one is searched.
    const hits = found?.query === text ? found.result.hits : [];
    if (e.key === "Enter") {
      e.preventDefault();
      if (hits[hit]) goTo(hits[hit].key);
      return;
    }
    if (e.key === "Home" || e.key === "End") return;
    const next = listNavigate(e.key, { items: hits, active: hit });
    if (next === null) return;
    e.preventDefault();
    setHit(next);
  };

  // Children of open nodes only: closing one looks below it for others to close.
  const getChildren = useCallback(
    (n: BinlogNode) => (expanded.has(n.key) ? childNodes(ix, n) : undefined),
    [ix, expanded],
  );
  const isExpandable = useCallback((n: BinlogNode) => hasChildren(ix, n), [ix]);
  const jump = (n: BinlogNode) => {
    const file = nodeFile(index, n, trusted);
    if (!file) return;
    if (n.kind === "message") openAt(file, n.message.line, n.message.col);
    else openAt(file);
  };

  return (
    <>
      <div className={styles.toolbar}>
        <span className={clsx(styles.status, styles[`status-${status}`])}>
          <Icon name={STATUS_ICON[status]} size={16} />
          <span>{statusText(status)}</span>
        </span>
        <span className={styles.muted}>{formatDuration(log.durationMs)}</span>
        <SearchField
          className={styles.search}
          value={query}
          onChange={changeQuery}
          onKeyDown={onSearchKeyDown}
          placeholder={tx`Search projects, targets, tasks and messages`}
          aria-label={tx`Search the binary log`}
        />
        <Checkbox
          className={styles.skipped}
          checked={showSkipped}
          onChange={setShowSkipped}
          label={tx`Show skipped targets`}
        />
        <IconButton icon="info" title={tx`Summary`} pressed={!node} onClick={() => setSelected(null)} />
        <IconButton icon="refresh" title={tx`Reload`} onClick={reload} />
        {reading && <ProgressBar className={styles.reading} aria-label={tx`Reading the binary log`} />}
      </div>
      {(notices.length > 0 || error) && (
        <ul className={styles.notices}>
          {error && (
            <li className={styles.notice}>
              <Icon name="warning" size={14} className={styles["sev-warning"]} />
              {tx`The log shown is an earlier one: the file could not be read again. ${error}`}
            </li>
          )}
          {notices.map((notice) => (
            <li key={notice} className={styles.notice}>
              <Icon name="warning" size={14} className={styles["sev-warning"]} />
              {notice}
            </li>
          ))}
        </ul>
      )}
      <SplitGroup orientation="horizontal" className={styles.split} storageKey="openidea.binlog.split">
        <SplitPanel id="tree" defaultSize="55%" minSize="200px" className={styles.pane}>
          {text &&
            (found ? (
              <Results result={found.result} active={hit} onActive={setHit} onPick={(h) => goTo(h.key)} />
            ) : (
              <EmptyState title={tx`Searching…`} />
            ))}
          <div className={styles.treeHost} aria-hidden={!!text}>
            <Tree<BinlogNode>
              handleRef={tree}
              aria-label={tx`Binary log`}
              roots={rootNodes(ix)}
              getKey={nodeKey}
              getLabel={nodeLabel}
              getAriaLabel={(n) => ariaLabel(log, n)}
              getTooltip={nodeTooltip}
              getChildren={getChildren}
              isExpandable={isExpandable}
              expanded={expanded}
              onExpandedChange={setExpanded}
              renderNode={(n) => <NodeRow log={log} n={n} />}
              selected={selection}
              onSelectionChange={(_, lead) => setSelected(lead?.key ?? null)}
              onActivate={jump}
              onJumpToSource={jump}
              multiSelect={false}
              maxRowInset="40%"
              empty={<T>The binary log has no projects</T>}
            />
          </div>
        </SplitPanel>
        <SplitHandle />
        <SplitPanel id="details" minSize="200px" className={styles.pane}>
          <div
            // Another node starts at its top.
            key={selected}
            role="region"
            aria-label={tx`Details`}
            tabIndex={0}
            className={clsx(styles.detail, selectableText)}
            onKeyDown={copySelectionOnKeyDown}
          >
            {node ? <Detail ix={index} trusted={trusted} node={node} /> : <Summary ix={index} />}
          </div>
        </SplitPanel>
      </SplitGroup>
    </>
  );
}

const nodeKey = (n: BinlogNode) => n.key;

const nodeTooltip = (n: BinlogNode): string | undefined =>
  n.kind === "message" ? nodeLabel(n) : n.kind === "project" ? n.project.file : undefined;

/** What a failed read means, by the error's kind; the host's own words are in English. */
function readError(kind: BinlogState["errorKind"]): string | null {
  if (kind === "invalidInput") return tx`The file is damaged, or it is not a binary log this viewer can read.`;
  return kind === "notFound" ? tx`File not found` : null;
}

export function BinlogViewer({ input }: { input: EditorInput }) {
  const path = input.path ?? "";
  const { log, error: hostError, errorKind, reading, reload, check } = useBinlog(path);
  // Of the host's words the catalogs have those about Restricted Mode.
  const error = hostError && tx(hostError);
  const reason = readError(errorKind);
  const status = log ? "ready" : reading ? "loading" : "error";
  const root = useRef<HTMLDivElement>(null);

  // The editor area focuses the tab's host element: hand focus on, also once the log arrives
  // while the host still has it.
  useEffect(() => {
    const el = root.current;
    const host = el?.closest<HTMLElement>("[data-editor-focus]");
    if (!el || !host) return;
    const forward = () => {
      const target = ["[role=listbox]", "[role=tree]", "button"].map((s) => el.querySelector<HTMLElement>(s));
      target.find((t) => !!t)?.focus({ preventScroll: true });
    };
    const onFocus = (e: FocusEvent) => e.target === host && forward();
    host.addEventListener("focus", onFocus);
    if (document.activeElement === host) forward();
    return () => host.removeEventListener("focus", onFocus);
  }, [status]);

  return (
    <div
      ref={root}
      className={styles.view}
      // From the terminal, say, where a build may have written the log again.
      onFocus={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) check();
      }}
    >
      {status === "loading" && (
        <>
          <ProgressBar aria-label={tx`Reading the binary log`} />
          <EmptyState title={tx`Reading the binary log…`} />
        </>
      )}
      {status === "error" && (
        <EmptyState
          className={styles.unreadable}
          title={tx`Cannot read the binary log`}
          actions={
            <Button onClick={reload}>
              <T>Reload</T>
            </Button>
          }
        >
          {reason && <p>{reason}</p>}
          <p>{error}</p>
        </EmptyState>
      )}
      {log && <LogView log={log} path={path} error={error} reading={reading} reload={reload} />}
    </div>
  );
}
