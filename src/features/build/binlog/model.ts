/**
 * The binary log viewer's tree: errors and warnings first, then the projects the build started at
 * the top (a solution, or the project built), each with its targets, the tasks they ran and the
 * projects it built in turn. Pure, so the viewer and the tests share it.
 *
 * A log is a file anyone can send: its ids, parents, texts and paths are not to be relied on.
 */
import type {
  Binlog,
  BinlogMessage,
  BinlogProject,
  BinlogSeverity,
  BinlogSkip,
  BinlogTarget,
  BinlogTask,
} from "@/bindings";
import { tx } from "@/platform/i18n";
import { joinPath } from "@/platform/outputLinks";
import { ipcPath, isAbsolutePath, onOtherShare } from "@/platform/paths";

export type BinlogNode =
  | { kind: "diagnostics"; key: string; items: BinlogMessage[] }
  | { kind: "messages"; key: string; items: BinlogMessage[] }
  | { kind: "project"; key: string; project: BinlogProject }
  | { kind: "target"; key: string; target: BinlogTarget; project: BinlogProject }
  | { kind: "task"; key: string; task: BinlogTask; target: BinlogTarget; project: BinlogProject }
  | { kind: "message"; key: string; message: BinlogMessage; project: BinlogProject | null };

export type BinlogMessageNode = Extract<BinlogNode, { kind: "message" }>;

const DIAGNOSTICS_KEY = "diagnostics";
const MESSAGES_KEY = "messages";

/** Projects nested deeper start a new root: the tree walks its rows by recursion. */
const MAX_DEPTH = 100;
/** Characters of a message a row shows. */
const LABEL_CHARS = 300;

interface ProjectEntry {
  key: string;
  project: BinlogProject;
  parent: ProjectEntry | null;
  children: ProjectEntry[];
  depth: number;
}

export interface BinlogIndex {
  log: Binlog;
  /** Show the targets that did not run. */
  showSkipped: boolean;
  projects: ReadonlyMap<string, ProjectEntry>;
  roots: readonly BinlogNode[];
  /** Children by key, filled as nodes open: the tree asks for them on every change. */
  nodes: Map<string, BinlogNode[]>;
}

const projectNode = (e: ProjectEntry): BinlogNode => ({ kind: "project", key: e.key, project: e.project });

export function indexLog(log: Binlog, showSkipped = false): BinlogIndex {
  const projects = new Map<string, ProjectEntry>();
  const roots: BinlogNode[] = [];
  if (log.diagnostics.length) roots.push({ kind: "diagnostics", key: DIAGNOSTICS_KEY, items: log.diagnostics });
  // The projects started so far by id. A parent starts before what it builds, so one that does
  // not is no parent, which also leaves no way to nest in a ring.
  const started = new Map<number, ProjectEntry>();
  log.projects.forEach((project, i) => {
    const above = project.parent == null ? undefined : started.get(project.parent);
    const parent = above && above.depth < MAX_DEPTH ? above : null;
    const key = started.has(project.id) ? `p${project.id}.${i}` : `p${project.id}`;
    const entry: ProjectEntry = { key, project, parent, children: [], depth: parent ? parent.depth + 1 : 0 };
    if (parent) parent.children.push(entry);
    else roots.push(projectNode(entry));
    projects.set(key, entry);
    started.set(project.id, entry);
  });
  if (log.messages.length) roots.push({ kind: "messages", key: MESSAGES_KEY, items: log.messages });
  return { log, showSkipped, projects, roots, nodes: new Map() };
}

export function withSkipped(ix: BinlogIndex, showSkipped: boolean): BinlogIndex {
  return ix.showSkipped === showSkipped ? ix : { ...ix, showSkipped, nodes: new Map() };
}

export const rootNodes = (ix: BinlogIndex): readonly BinlogNode[] => ix.roots;

const targetNode = (key: string, project: BinlogProject, i: number): BinlogNode => ({
  kind: "target",
  key: `${key}/t${i}`,
  target: project.targets[i]!,
  project,
});

const taskNode = (key: string, project: BinlogProject, target: BinlogTarget, i: number): BinlogNode => ({
  kind: "task",
  key: `${key}/k${i}`,
  task: target.tasks[i]!,
  target,
  project,
});

const messageNode = (key: string, project: BinlogProject | null, items: BinlogMessage[], i: number): BinlogNode => ({
  kind: "message",
  key: `${key}/m${i}`,
  message: items[i]!,
  project,
});

/** The messages logged by a node itself, and the project they belong to. */
function ownMessages(n: BinlogNode): [BinlogMessage[], BinlogProject | null] {
  switch (n.kind) {
    case "diagnostics":
    case "messages":
      return [n.items, null];
    case "project":
      return [n.project.messages, n.project];
    case "target":
      return [n.target.messages, n.project];
    case "task":
      return [n.task.messages, n.project];
    case "message":
      return [[], null];
  }
}

function listChildren(ix: BinlogIndex, n: BinlogNode): BinlogNode[] {
  const out: BinlogNode[] = [];
  if (n.kind === "project") {
    n.project.targets.forEach((target, i) => {
      if (ix.showSkipped || !target.skipped) out.push(targetNode(n.key, n.project, i));
    });
    for (const child of ix.projects.get(n.key)?.children ?? []) out.push(projectNode(child));
  } else if (n.kind === "target") n.target.tasks.forEach((_, i) => out.push(taskNode(n.key, n.project, n.target, i)));
  const [messages, project] = ownMessages(n);
  messages.forEach((_, i) => out.push(messageNode(n.key, project, messages, i)));
  return out;
}

export function childNodes(ix: BinlogIndex, n: BinlogNode): BinlogNode[] | undefined {
  if (n.kind === "message") return undefined;
  let nodes = ix.nodes.get(n.key);
  if (!nodes) ix.nodes.set(n.key, (nodes = listChildren(ix, n)));
  return nodes;
}

/** The messages of a node, for its details; those of a message are itself. */
export function messagesOf(ix: BinlogIndex, n: BinlogNode): BinlogMessageNode[] {
  if (n.kind === "message") return [n];
  return (childNodes(ix, n) ?? []).filter((c) => c.kind === "message");
}

export function hasChildren(ix: BinlogIndex, n: BinlogNode): boolean {
  if (n.kind === "message") return false;
  if (ownMessages(n)[0].length > 0) return true;
  if (n.kind === "target") return n.target.tasks.length > 0;
  if (n.kind !== "project") return false;
  return (
    (ix.projects.get(n.key)?.children.length ?? 0) > 0 || n.project.targets.some((t) => ix.showSkipped || !t.skipped)
  );
}

/** Keys of the nodes above `key`, outermost first (to expand before revealing it). */
export function ancestorKeys(ix: BinlogIndex, key: string): string[] {
  const parts = key.split("/");
  const out: string[] = [];
  for (let p = ix.projects.get(parts[0]!)?.parent; p; p = p.parent) out.unshift(p.key);
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}

/** The node with `key`, also below a skipped target that is not shown. */
export function findBinlogNode(ix: BinlogIndex, key: string): BinlogNode | undefined {
  const [head, ...rest] = key.split("/");
  const entry = ix.projects.get(head!);
  let node = entry ? projectNode(entry) : ix.roots.find((n) => n.key === head);
  for (const part of rest) {
    if (!node) return undefined;
    const i = Number(part.slice(1));
    if (part[0] === "t" && node.kind === "project" && node.project.targets[i])
      node = targetNode(node.key, node.project, i);
    else if (part[0] === "k" && node.kind === "target" && node.target.tasks[i])
      node = taskNode(node.key, node.project, node.target, i);
    else {
      const [messages, project] = ownMessages(node);
      node = part[0] === "m" && messages[i] ? messageNode(node.key, project, messages, i) : undefined;
    }
  }
  return node;
}

/** Whether `key` is a skipped target or something below one. */
export function underSkippedTarget(ix: BinlogIndex, key: string): boolean {
  const n = findBinlogNode(ix, key.split("/").slice(0, 2).join("/"));
  return n?.kind === "target" && !!n.target.skipped;
}

/** What is open at first: the errors and the top projects, as far as `rows` rows go. */
export function initialExpansion(ix: BinlogIndex, rows = 5_000): Set<string> {
  const open = new Set<string>();
  let left = rows;
  for (const n of ix.roots) {
    if (left <= 0) break;
    if (n.kind === "messages") continue;
    const size = childNodes(ix, n)?.length ?? 0;
    if (!size || size > left) continue;
    open.add(n.key);
    left -= size;
  }
  return open;
}

/**
 * The line of `text` with the character `at` (without one, the first that is not blank), shortened to
 * what a row shows, `at` near its start.
 */
function excerpt(text: string, at = Math.max(0, text.search(/\S/))): string {
  const from = text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at);
  const line = text.slice(from, end < 0 ? undefined : end).trimEnd();
  const start = at - from > 60 ? at - from - 40 : 0;
  const cut = line.slice(start, start + LABEL_CHARS);
  return `${start ? "…" : ""}${cut}${start + LABEL_CHARS < line.length ? "…" : ""}`;
}

export function nodeLabel(n: BinlogNode): string {
  switch (n.kind) {
    case "diagnostics":
      return tx`Errors and Warnings`;
    case "messages":
      return tx`Build Messages`;
    case "project":
      return n.project.name;
    case "target":
      return n.target.name;
    case "task":
      return n.task.name;
    case "message":
      return excerpt(n.message.text);
  }
}

/** The target framework and configuration of a project build, or `""`. */
export const projectContext = (p: BinlogProject): string =>
  [p.targetFramework, p.configuration].filter((s) => !!s).join(", ");

/** Start and length of a node's bar on the build's timeline, as fractions 0..1. */
export function timelineBar(startMs: number, durationMs: number, totalMs: number): { left: number; width: number } {
  if (totalMs <= 0) return { left: 0, width: 0 };
  const left = Math.min(1, Math.max(0, startMs / totalMs));
  return { left, width: Math.min(1 - left, Math.max(0, durationMs / totalMs)) };
}

export interface SlowTarget {
  key: string;
  project: string;
  target: BinlogTarget;
}

/** The slowest targets of the build, for the summary (skipped ones excluded). */
export function slowestTargets(ix: BinlogIndex, count = 10): SlowTarget[] {
  const out: SlowTarget[] = [];
  for (const [project, { project: p }] of ix.projects)
    for (const [i, target] of p.targets.entries()) {
      if (target.skipped || (out.length === count && target.durationMs <= out.at(-1)!.target.durationMs)) continue;
      const at = out.findIndex((s) => s.target.durationMs < target.durationMs);
      out.splice(at < 0 ? out.length : at, 0, { key: `${project}/t${i}`, project: p.name, target });
      if (out.length > count) out.pop();
    }
  return out;
}

export type BuildStatus = "succeeded" | "failed" | "cancelled" | "unfinished";

export function buildStatus(log: Binlog): BuildStatus {
  if (log.cancelled) return "cancelled";
  if (log.succeeded) return "succeeded";
  return log.incomplete ? "unfinished" : "failed";
}

const hasError = (messages: readonly BinlogMessage[]) => messages.some((m) => m.severity === "error");

/** Whether an error was logged in a project or in one it built: a parent starts before what it builds. */
function hasErrorWithin(log: Binlog, project: BinlogProject): boolean {
  const within = new Set([project.id]);
  const inside = (p: BinlogProject) => {
    if (p.parent != null && within.has(p.parent)) within.add(p.id);
    return within.has(p.id) && p.errors > 0;
  };
  return project.errors > 0 || log.projects.some(inside);
}

/**
 * Why the log has no result for a project, target or task, or null when it has one: it still ran when
 * the log ended, or the record of its end may be among the skipped ones. One that failed in no time
 * looks the same, but for the error it logged.
 */
export function missingResult(
  log: Binlog,
  n: BinlogProject | BinlogTarget | BinlogTask,
): "unfinished" | "unknown" | null {
  if (n.succeeded || n.durationMs > 0 || hasError(n.messages)) return null;
  if ("tasks" in n && n.tasks.some((k) => !k.succeeded && hasError(k.messages))) return null;
  if (log.incomplete || log.cancelled) return "unfinished";
  return log.skipped > 0 && !("targets" in n && hasErrorWithin(log, n)) ? "unknown" : null;
}

export function skipText({ reason, condition }: BinlogSkip): string {
  switch (reason) {
    case "previouslySucceeded":
      return tx`previously built successfully`;
    case "previouslyFailed":
      return tx`previously built unsuccessfully`;
    case "outputsUpToDate":
      return tx`outputs up to date`;
    case "conditionFalse":
      return condition ? tx`condition false: ${condition}` : tx`condition false`;
    case "other":
      return tx`skipped`;
  }
}

/** What the log leaves out, a sentence each. */
export function logNotices(log: Binlog): string[] {
  const out: string[] = [];
  if (log.incomplete) out.push(tx`The log is incomplete: its build was stopped or is still running.`);
  const n = String(log.skipped);
  if (log.skipped === 1) out.push(tx`One record could not be read and was skipped.`);
  else if (log.skipped > 1) out.push(tx`${n} records could not be read and were skipped.`);
  if (log.truncated) out.push(tx`Some messages or items were left out.`);
  const errors = log.diagnostics.filter((d) => d.severity === "error").length;
  const warnings = log.diagnostics.length - errors;
  if (log.errors > errors) {
    const [shown, total] = [String(errors), String(log.errors)];
    out.push(tx`Showing ${shown} of ${total} errors.`);
  }
  if (log.warnings > warnings) {
    const [shown, total] = [String(warnings), String(log.warnings)];
    out.push(tx`Showing ${shown} of ${total} warnings.`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Files

/**
 * The path a file named in the log opens, or null when the name is no file (tools write their own
 * name there), is an address, or leads to a network share none of `trusted` is on: opening one
 * signs in to its server. `base` is the project file a relative path is read from.
 */
export function openablePath(
  file: string | null,
  { base, trusted }: { base: string | null; trusted: readonly string[] },
): string | null {
  const name = file?.trim() ?? "";
  if (!/[./\\]/.test(name) || /^[a-z][a-z0-9+.-]+:/i.test(name)) return null;
  let path = ipcPath(name);
  if (!isAbsolutePath(path)) {
    const project = ipcPath(base ?? "");
    if (!isAbsolutePath(project)) return null;
    path = joinPath(project.replace(/[^/\\]*$/, ""), path);
  }
  if (onOtherShare(path, "") && trusted.every((t) => onOtherShare(path, ipcPath(t)))) return null;
  // Its own share is where `..` stops.
  return joinPath(path, path);
}

const signature = (m: BinlogMessage) => [m.severity, m.code, m.file, m.line, m.col, m.text].join("\u0000");

function* messagesWithin(p: BinlogProject): Generator<BinlogMessage> {
  yield* p.messages;
  for (const t of p.targets) {
    yield* t.messages;
    for (const k of t.tasks) yield* k.messages;
  }
}

/** Project files by the errors and warnings they logged; null when several logged the same one. */
const loggers = new WeakMap<Binlog, Map<string, string | null>>();

function loggerOf(log: Binlog, m: BinlogMessage): string | null {
  let map = loggers.get(log);
  if (!map) {
    loggers.set(log, (map = new Map()));
    for (const p of log.projects)
      for (const logged of messagesWithin(p)) {
        if (logged.severity !== "error" && logged.severity !== "warning") continue;
        const key = signature(logged);
        const other = map.get(key);
        map.set(key, other === undefined || other === p.file ? p.file : null);
      }
  }
  return map.get(signature(m)) ?? null;
}

/** The path the file of a message opens; null when it names none. */
export function messageFile(ix: BinlogIndex, n: BinlogMessageNode, trusted: readonly string[]): string | null {
  const { file } = n.message;
  if (!file) return null;
  const base = n.project?.file ?? (isAbsolutePath(ipcPath(file)) ? null : loggerOf(ix.log, n.message));
  return openablePath(file, { base, trusted });
}

// ---------------------------------------------------------------------------
// The same log, written again

/** What a node is called among those of its kind: each build numbers and orders them anew. */
function identity(n: BinlogNode): string {
  switch (n.kind) {
    case "project": {
      const { file, targetFramework, configuration, entryTargets } = n.project;
      return [file, targetFramework, configuration, entryTargets].join("\u0000");
    }
    case "target":
      return `t${n.target.name}`;
    case "task":
      return `k${n.task.name}`;
    case "message":
      return `m${signature(n.message)}`;
    default:
      return n.key;
  }
}

/** Adds to `same` the keys of the nodes that are in both lists; of several alike, the first is the first. */
function pairNodes(before: readonly BinlogNode[], after: readonly BinlogNode[], same: Map<string, string>) {
  const keyed = (nodes: readonly BinlogNode[]) => {
    const seen = new Map<string, number>();
    return nodes.map((n): [string, string] => {
      const id = identity(n);
      const count = seen.get(id) ?? 0;
      seen.set(id, count + 1);
      return [`${count} ${id}`, n.key];
    });
  };
  const there = new Map(keyed(after));
  for (const [id, key] of keyed(before)) {
    const to = there.get(id);
    if (to !== undefined) same.set(key, to);
  }
}

/** The open and the selected nodes of `from` in `to`, where they are still there; what is new opens as at first. */
export function carryOver(
  from: BinlogIndex,
  to: BinlogIndex,
  open: ReadonlySet<string>,
  selected: string | null,
): { expanded: Set<string>; selected: string | null } {
  const same = new Map<string, string>();
  // Projects by themselves: which one builds a shared project first is a matter of luck.
  const heads = (ix: BinlogIndex) => [
    ...ix.roots.filter((n) => n.kind !== "project"),
    ...[...ix.projects.values()].map(projectNode),
  ];
  pairNodes(heads(from), heads(to), same);
  const known = new Set(same.values());
  const [old, now] = [withSkipped(from, true), withSkipped(to, true)];
  const below = (ix: BinlogIndex, key: string | undefined) => {
    const n = key === undefined ? undefined : findBinlogNode(ix, key);
    return (n && childNodes(ix, n)?.filter((c) => c.kind !== "project")) ?? [];
  };
  const paired = new Set<string>();
  const find = (key: string): string | undefined => {
    for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1)) {
      const owner = key.slice(0, i);
      if (paired.has(owner)) continue;
      paired.add(owner);
      pairNodes(below(old, owner), below(now, same.get(owner)), same);
    }
    return same.get(key);
  };

  const expanded = new Set<string>();
  for (const key of open) {
    const there = find(key);
    if (there !== undefined) expanded.add(there);
  }
  for (const key of initialExpansion(to)) if (!known.has(key)) expanded.add(key);
  const there = selected === null ? undefined : find(selected);
  if (there === undefined || (!to.showSkipped && underSkippedTarget(to, there))) return { expanded, selected: null };
  for (const key of ancestorKeys(to, there)) expanded.add(key);
  return { expanded, selected: there };
}

// ---------------------------------------------------------------------------
// Search

export interface SearchHit {
  key: string;
  /** `Fixture.Api.csproj › CoreCompile › Csc`. */
  location: string;
  text: string;
  kind: BinlogNode["kind"];
  severity: BinlogSeverity | null;
}

export interface SearchResult {
  hits: SearchHit[];
  /** There are more than the limit. */
  more: boolean;
}

const SEARCH_LIMIT = 500;
/** Characters looked at before a search lets go of the thread. */
const STEP_CHARS = 200_000;
const SLICE_MS = 8;
const SEARCH_DELAY_MS = 150;

/** The search of `searchLog`, stopping now and then so that a caller can go on later. */
function* searchSteps(ix: BinlogIndex, query: string, limit: number): Generator<void, SearchResult> {
  const { log } = ix;
  const q = query.trim().toLowerCase();
  const result: SearchResult = { hits: [], more: false };
  if (!q) return result;
  let work = 0;
  /** Errors and warnings found in the tree, which the diagnostics repeat. */
  const found = new Set<string>();
  const find = (s: string | null) => {
    work += (s?.length ?? 0) + 1;
    return s ? s.toLowerCase().indexOf(q) : -1;
  };
  const pause = () => {
    if (work < STEP_CHARS) return false;
    work = 0;
    return true;
  };
  const add = (key: string, kind: BinlogNode["kind"], path: string[], text: string, m: BinlogMessage | null = null) => {
    if (result.hits.length < limit)
      result.hits.push({ key, kind, location: path.join(" › "), text, severity: m?.severity ?? null });
    else result.more = true;
  };
  function* messages(owner: string, path: string[], items: readonly BinlogMessage[], repeated = false) {
    for (const [i, m] of items.entries()) {
      if (pause()) yield;
      const at = find(m.text);
      if (at < 0 && find(m.code) < 0 && find(m.file) < 0) continue;
      const key = signature(m);
      if (repeated && found.has(key)) continue;
      found.add(key);
      add(`${owner}/m${i}`, "message", path, excerpt(m.text, at < 0 ? undefined : at), m);
      if (result.more) return;
    }
  }
  for (const [key, { project: p }] of ix.projects) {
    if (find(p.name) >= 0 || find(p.file) >= 0) add(key, "project", [p.name], p.file);
    yield* messages(key, [p.name], p.messages);
    for (const [i, t] of p.targets.entries()) {
      if (result.more) return result;
      if (pause()) yield;
      const target = `${key}/t${i}`;
      if (find(t.name) >= 0) add(target, "target", [p.name], t.name);
      yield* messages(target, [p.name, t.name], t.messages);
      for (const [j, k] of t.tasks.entries()) {
        if (pause()) yield;
        const task = `${target}/k${j}`;
        const path = [p.name, t.name, k.name];
        const command = k.commandLine ?? "";
        const at = find(command);
        if (find(k.name) >= 0) add(task, "task", [p.name, t.name], k.name);
        else if (at >= 0) add(task, "task", path, excerpt(command, at));
        yield* messages(task, path, k.messages);
      }
    }
    if (result.more) return result;
  }
  yield* messages(MESSAGES_KEY, [tx`Build Messages`], log.messages);
  // Those whose project was left out, or that belong to none.
  if (!result.more) yield* messages(DIAGNOSTICS_KEY, [tx`Errors and Warnings`], log.diagnostics, true);
  return result;
}

/** Projects, targets, tasks and messages whose name or text contains `query` (case-insensitive). */
export function searchLog(ix: BinlogIndex, query: string, limit = SEARCH_LIMIT): SearchResult {
  const steps = searchSteps(ix, query, limit);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** `searchLog` a few milliseconds at a time, once the typing pauses; returns what cancels it. */
export function searchInSlices(ix: BinlogIndex, query: string, done: (result: SearchResult) => void): () => void {
  const steps = searchSteps(ix, query, SEARCH_LIMIT);
  const run = () => {
    const end = performance.now() + SLICE_MS;
    do {
      const step = steps.next();
      if (step.done) return done(step.value);
    } while (performance.now() < end);
    timer = setTimeout(run);
  };
  let timer = setTimeout(run, SEARCH_DELAY_MS);
  return () => clearTimeout(timer);
}
