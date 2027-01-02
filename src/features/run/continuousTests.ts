/**
 * Continuous testing: after a save, rerun the .NET tests the change reaches, through Unit Tests.
 * A source file's members are compared with their text when it was opened or last saved. Each
 * change is searched once; the tests it reaches are owed by their project until they have a result.
 * Nothing is read while off, or in a project that isn't trusted.
 * Ported from skuirrels/bayonet (Apache-2.0).
 */
import { onEditorEvent, openEditorPaths } from "@/editor/api";
import { withDocument } from "@/editor/lsp/files";
import { getContext, useContextKeys } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { call, commands, type OutlineItem, type ServerInfo } from "@/platform/ipc";
import { isAbsolutePath, isSameOrInside } from "@/platform/paths";
import { dirname, useProject } from "@/platform/project";
import { useDebugRunSessions } from "@/workbench/contributions";
import {
  affectedTests,
  changedMembers,
  isLoading,
  loadingServer,
  membersOf,
  type Member,
  type Unsearched,
} from "./affectedTests";
import { autoTestDelay } from "./autoRerun";
import { isActive, useContinuousTests, type ContinuousMode } from "./continuousMode";
import { isLive, isTabLaunching, useRun } from "./store";
import type { TestNode } from "./testing";
import { discover, runUnitTests, stopDiscovery, useUnitTests, type RunCounts, type RunOutcome } from "./unitTests";

const DOTNET_SOURCE = /\.(?:cs|vb|fs)$/i;
/** A type declaration: an empty outline of such a file is a failed read. */
const DECLARES_TYPE =
  /^\s*(?:\[[^\]\n]*\]\s*)*(?:(?:public|internal|private|protected|friend|static|sealed|abstract|partial|readonly|ref|unsafe|file)\s+)*(?:class|struct|interface|record|enum|module|type)\s+@?\p{L}/mu;
/** Only VB ignores case: `Type t = typeof(X);` declares no type in C#. */
const DECLARES_VB_TYPE = new RegExp(DECLARES_TYPE, "imu");
/** Runs in a row that finished no test before a project is skipped. */
const MAX_FAILURES = 3;
/** How long a run waits for a language server that starts or loads the project, in milliseconds. */
const SERVER_WAIT = 60_000;

/** Members of each source file as last opened or saved. */
const baselines = new Map<string, Map<string, Member>>();
/** How often each file was saved: a text read after a save is not the one before it. */
const saves = new Map<string, number>();
/** Saved files that are still to be compared with their baseline. */
const pending = new Set<string>();
interface Change {
  path: string;
  member: Member;
}
/** Saved and not searched yet, by `<path>#<key>`: they wait while busy, for a server or for a file to parse. */
const changed = new Map<string, Change>();
/** What each project has still to run, and the changed names it is owed for. */
const owed = new Map<string, { ids: Set<string>; names: Set<string> }>();
/** Files saved since they were last seen to parse. */
const touched = new Set<string>();
/** Unlisted tests the tests were already listed again for. */
const relisted = new Set<string>();
/** Saved files that could not be read. */
const unread = new Set<string>();
/** Runs in a row that finished no test, by project. */
const failures = new Map<string, number>();
/** A file of a project that could not be listed was saved. */
let relist = false;
/** Bumped when the mode, project or trust changes: work started before is dropped. */
let generation = 0;
/** Saved files being read, one after the other: a save is compared with what the one before it left. */
let reading: Promise<unknown> = Promise.resolve();
/** Opened files, likewise. No run waits for them: each may wait for a server that starts. */
let opening: Promise<unknown> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
/** The delay after the last save has passed. */
let due = false;
/** The language server the run waits for, as last seen: since when, and whether it was only starting. */
let awaited: { since: number; starting: boolean } | null = null;
/** The line that says so. */
let waitingLine: string | null = null;
/** The generation the running worker belongs to. */
let worker: number | null = null;
/** Our own run is being launched: it may not have a session yet. */
let launching = false;

function inProject(path: string): boolean {
  const project = useProject.getState().project;
  if (!project || !DOTNET_SOURCE.test(path)) return false;
  return (project.workspace?.projects ?? [project.root]).some((root) => isSameOrInside(path, root));
}

const after = (before: Promise<unknown>, job: () => Promise<void>) => before.then(job).catch(() => {});

async function snapshot(path: string) {
  return withDocument(path, async (doc) => {
    const [info, outline] = await Promise.all([call(commands.docSnapshot(doc)), call(commands.docOutline(doc))]);
    const declaresType = /\.vb$/i.test(path) ? DECLARES_VB_TYPE : DECLARES_TYPE;
    const readable = outline.length > 0 || !declaresType.test(info.text);
    const members = membersOf(info.text, outline);
    if (readable && !outline.length) {
      // Top-level statements have no outline: they count as code outside every member, unless there are none.
      const code = membersOf(info.text, [wholeFile(path)]).get("");
      if (code?.text) members.set("", code);
    }
    return { members, dirty: info.dirty, readable };
  });
}

function wholeFile(path: string): OutlineItem {
  const start = { line: 0, col: 0 };
  const range = { start, end: start };
  return { name: fileName(path), detail: null, kind: "file", range, selection_range: range, children: [] };
}

/** The file as it is now: null once it is gone, undefined when it cannot be read or the work is dropped. */
async function read(at: number, path: string) {
  // Only "not found" means deleted.
  const gone = await commands.fsEntryKind(path).then(
    (r) => r.status === "error" && r.error.kind === "notFound",
    () => false,
  );
  if (at !== generation) return;
  const found = gone ? null : await snapshot(path).catch(() => undefined);
  // `unread` belongs to the next project by now.
  if (at !== generation) return;
  if (found === null || found?.readable) unread.delete(path);
  else unread.add(path);
  return found === null || found?.readable ? found : undefined;
}

function remember(path: string) {
  const at = generation;
  const before = saves.get(path);
  opening = after(opening, async () => {
    if (at !== generation || baselines.has(path)) return;
    const { members, dirty } = await snapshot(path);
    // Unsaved edits, or no outline at all, are no baseline. Nor is the text of a save still pending or made meanwhile.
    if (at !== generation || dirty || !members.size || pending.has(path) || saves.get(path) !== before) return;
    baselines.set(path, members);
  });
}

/** Queues what changed in the file since its baseline. */
async function take(at: number, path: string) {
  const now = await read(at, path);
  // Unreadable: the baseline stays, so a later read finds the change.
  if (at !== generation || !now) return;
  touched.add(path);
  // Without a baseline every member counts as changed: more tests rather than none.
  for (const member of changedMembers(baselines.get(path) ?? new Map(), now.members))
    changed.set(`${path}#${member.key}`, { path, member });
  // Edits made since the save stay a change for the next one.
  if (!now.dirty) baselines.set(path, now.members);
}

/** A save in a project's folder is a reason to try it again. */
function retry(path: string) {
  const root = useProject.getState().project?.root;
  for (const p of useUnitTests.getState().projects) {
    // Absolute in an attached workspace folder.
    const file = isAbsolutePath(p.project) ? p.project : `${root}/${p.project}`;
    if (!isSameOrInside(path, dirname(file))) continue;
    failures.delete(p.name);
    if (p.error) relist = true;
  }
}

/** A test run or debug session, a discovery or a build is under way (they write the same outputs). */
const busy = () =>
  launching ||
  !!getContext()["build.running"] ||
  useUnitTests.getState().discovering ||
  useRun.getState().sessions.some((s) => s.config.kind === "dotnet-test" && (isLive(s) || isTabLaunching(s.id))) ||
  useDebugRunSessions
    .getState()
    .serviceSessions.some((s) => s.config.kind === "dotnet-test" && s.status !== "terminated");

/** Resolves once nothing is busy, or once work of generation `at` is to be dropped. */
function idle(at: number): Promise<void> {
  return new Promise((resolve) => {
    const offs: Array<() => void> = [];
    let done = false;
    const check = () => {
      if (done || (at === generation && busy())) return;
      done = true;
      offs.forEach((off) => off());
      resolve();
    };
    for (const store of [useRun, useDebugRunSessions, useUnitTests, useContextKeys, useContinuousTests])
      offs.push(store.subscribe(check));
    check();
  });
}

const fileName = (path: string) => path.split(/[\\/]/).at(-1)!;

/** The first of the saved files that does not parse. */
async function brokenFile(at: number, paths: Iterable<string>): Promise<string | undefined> {
  const errorsIn = async (doc: number) => (await call(commands.syntaxErrors(doc, null))).errors;
  for (const path of paths) {
    if (at !== generation) return;
    // No parser for the language, or the file cannot be opened: not broken.
    // oxlint-disable-next-line no-await-in-loop -- stops at the first
    if ((await withDocument(path, errorsIn).catch(() => [])).length) return path;
  }
}

/**
 * For the short wait before the search: the key holds the outline's names and signatures, which
 * differ between servers and the syntax tree, and change with the signature. Else the members of
 * that name in the type, else in the file.
 */
function sameMember(members: ReadonlyMap<string, Member>, { key, name, qualified }: Member): Member[] {
  const exact = members.get(key);
  if (exact) return [exact];
  const named = [...members.values()].filter((m) => !m.outside && m.name === name);
  const inType = named.filter((m) => m.qualified === qualified);
  return inType.length ? inType : named;
}

/** The changed members as their files have them now: the search starts from where they stand. */
async function current(at: number) {
  const files = new Map<string, Awaited<ReturnType<typeof read>>>();
  const found: Array<{ id: string; change: Change; now: Change[] }> = [];
  // A copy: a save meanwhile adds changes that these reads may not have, and that wait for their own rerun.
  for (const [id, change] of [...changed]) {
    const { path } = change;
    // oxlint-disable-next-line no-await-in-loop -- one document at a time
    if (!files.has(path)) files.set(path, await read(at, path));
    if (at !== generation) break;
    const file = files.get(path);
    if (file === undefined) continue;
    const now = file ? sameMember(file.members, change.member) : [];
    if (now.length) found.push({ id, change, now: now.map((member) => ({ path, member })) });
    // The file, or every member of that name, was deleted or renamed.
    else if (changed.get(id) === change) changed.delete(id);
  }
  return found;
}

/** A test by the source that no discovered test stands for. */
function unlisted({ now }: { now: Change[] }): boolean {
  const tests = now.filter(({ member }) => member.traits?.test && !member.traits.inAbstractClass);
  if (!tests.length) return false;
  // As the source names them: no generic or fixture arguments, nested classes with dots.
  const listed = new Set<string>();
  const walk = (node: TestNode) => {
    const name = node.path.slice(1).join(".");
    listed.add(name.replace(/`\d+|\([^()]*\)|<[^<>]*>/g, "").replaceAll("+", "."));
    node.children.forEach(walk);
  };
  useUnitTests.getState().results.roots.forEach(walk);
  return tests.some(({ member }) => !listed.has(member.qualified));
}

async function list(at: number, build = false) {
  await idle(at);
  if (at !== generation) return;
  relist = false;
  await discover(build, true);
  await idle(at);
}

/** Names, a few of them. */
function namesOf(names: Iterable<string>): string {
  const all = [...new Set(names)];
  const shown = all.slice(0, 3).join(", ");
  const more = all.length - 3;
  return more > 0 ? tx`${shown} and ${more} more` : shown;
}

/** Puts the run off while a language server of the saved files starts or loads the project, for a minute at most. */
async function putOff(at: number): Promise<boolean> {
  const paths = new Set([...pending, ...[...changed.values()].map((c) => c.path)]);
  const server = await loadingServer(paths, () => at === generation);
  if (at !== generation) return true;
  const since = awaited?.since ?? Date.now();
  const inTime = Date.now() - since < SERVER_WAIT;
  // One that has just started may not have begun to load the project: it gets another delay.
  const again = inTime && !!(server || awaited?.starting);
  // Past the minute it is not waited for again until a run finds it ready.
  if (server || again) awaited = { since, starting: server?.status === "starting" };
  else if (inTime || paths.size) awaited = null;
  if (!again) return false;
  if (server) {
    waitingLine = tx`Waiting for the language server ${nameOf(server)} to be ready`;
    useContinuousTests.setState({ last: waitingLine });
  }
  schedule();
  return true;
}

async function rerun(at: number) {
  // Before the saved files are read: their outlines wait for a server that starts.
  if (await putOff(at)) return;
  await reading;
  await idle(at);
  if (at !== generation || (await putOff(at))) return;
  if (relist) await list(at);
  // Saved files that could not be read are tried again.
  for (const path of [...unread]) {
    if (at !== generation) return;
    // oxlint-disable-next-line no-await-in-loop -- one document at a time
    await take(at, path);
  }
  if (at !== generation) return;
  if (!changed.size && !owed.size && !unread.size) {
    if (useContinuousTests.getState().last === waitingLine) useContinuousTests.setState({ last: null });
    return;
  }
  const broken = await brokenFile(at, new Set([...touched, ...[...changed.values()].map((c) => c.path)]));
  if (at !== generation) return;
  if (broken) {
    const file = fileName(broken);
    return useContinuousTests.setState({ last: tx`Not run: ${file} has syntax errors` });
  }
  touched.clear();
  useContinuousTests.setState({ analysing: true });
  if (!useUnitTests.getState().loaded) await list(at);
  if (at !== generation) return;
  const { projects, error } = useUnitTests.getState();
  if (!projects.length)
    return useContinuousTests.setState({ analysing: false, last: error ?? tx("No .NET test projects") });

  let found = await current(at);
  if (at !== generation) return;
  const fresh = found.filter((f) => !relisted.has(f.id) && unlisted(f));
  if (fresh.length) {
    for (const f of fresh) relisted.add(f.id);
    // Only a build lists a test just written.
    await list(at, true);
    if (at !== generation) return;
    // The files may have changed during the build.
    found = await current(at);
    if (at !== generation) return;
  }
  const missing = found.some(unlisted);
  const members = found.flatMap((f) => f.now);
  const names = members.map((c) => (!c.member.outside && c.member.name) || fileName(c.path));
  // One search, with one request limit, for the whole save.
  const {
    ids,
    incomplete,
    unsearched = [],
  } = members.length ? await affectedTests(members, () => at === generation) : { ids: [], incomplete: false };
  if (at !== generation) return;
  // One that still loads the project may answer, without the usages it does not know yet.
  const loading =
    ids.length || unsearched.length
      ? undefined
      : await loadingServer(
          members.map((c) => c.path),
          () => at === generation,
        );
  if (at !== generation) return;
  if (loading) unsearched.push(...members.map((c) => ({ ...c, server: loading })));
  // Settled, whatever the search found. Saved again meanwhile: the new change stays.
  for (const f of found) if (changed.get(f.id) === f.change) changed.delete(f.id);
  for (const id of ids) {
    // Node ids start with their project's name.
    const project = id.split("\u0000")[0]!;
    let entry = owed.get(project);
    if (!entry) owed.set(project, (entry = { ids: new Set(), names: new Set() }));
    entry.ids.add(id);
    for (const name of names) entry.names.add(name);
  }

  const tree = useUnitTests.getState().results;
  for (const [project, { ids }] of owed) {
    for (const id of ids) if (!tree.get(id)) ids.delete(id);
    // `runUnitTests` runs every test when given none.
    if (!ids.size) owed.delete(project);
  }
  const skipped = (project: string) => (failures.get(project) ?? 0) >= MAX_FAILURES;
  const toRun = [...owed].filter(([project]) => !skipped(project)).sort(([a], [b]) => a.localeCompare(b));
  const reached = [...toRun.flatMap(([, o]) => [...o.names]), ...names];
  const all = namesOf(reached);
  // With what the skipped projects are owed for.
  const waiting = namesOf([...reached, ...[...owed.values()].flatMap((o) => [...o.names])]);
  const count = toRun.reduce((n, [, o]) => n + o.ids.size, 0);
  if (count)
    useContinuousTests.setState({
      analysing: false,
      last: count === 1 ? tx`Rerunning 1 test affected by ${all}` : tx`Rerunning ${count} tests affected by ${all}`,
    });
  let done = 0;
  const outcomes = new Map<string, { outcome: RunOutcome; counts: RunCounts }>();
  // One run at a time, so their builds don't collide.
  for (const [project, entry] of toRun) {
    // oxlint-disable-next-line no-await-in-loop -- one run at a time
    await idle(at);
    if (at !== generation) return;
    const sent = [...entry.ids];
    let outcome = "notStarted" as RunOutcome;
    let counts: RunCounts = { asked: sent.length, left: sent };
    launching = true;
    try {
      // oxlint-disable-next-line no-await-in-loop -- see above
      await runUnitTests(sent, "run", {
        unattended: () => at === generation,
        onOutcome: (_, ...result) => ([outcome, counts] = result),
      });
    } finally {
      launching = false;
      // Wakes a later generation's worker waiting for this run.
      useContinuousTests.setState({});
    }
    if (at !== generation) return;
    for (const id of sent) if (!counts.left.includes(id)) entry.ids.delete(id);
    if (!entry.ids.size) owed.delete(project);
    done += counts.asked - counts.left.length;
    // A theory case that crashes each time leaves its test without a result.
    const progress = outcome === "ran" || (outcome === "partial" && counts.left.length < counts.asked);
    if (progress) failures.delete(project);
    else if (outcome !== "stopped") failures.set(project, (failures.get(project) ?? 0) + 1);
    outcomes.set(project, { outcome, counts });
  }

  const notes: string[] = [];
  const why: Partial<Record<RunOutcome, string>> = {
    stopped: tx("the run was stopped"),
    noResults: tx("the run ended without results"),
    notStarted: tx("the run could not be started"),
  };
  for (const { name, error: failure } of useUnitTests.getState().projects) {
    const run = outcomes.get(name);
    let reason = run ? why[run.outcome] : failure && tx`it could not be listed: ${failure.split("\n")[0]}`;
    if (owed.has(name) && skipped(name)) reason = tx("it needs a build or a refresh");
    if (reason) notes.push(tx`${name} was not run: ${reason}`);
    else if (run?.outcome === "partial") {
      const { asked, left } = run.counts;
      notes.push(
        left.length
          ? tx`${name} did not complete: ${asked - left.length} of ${asked} tests finished`
          : tx`${name} did not complete: the run failed, but none of its tests did`,
      );
    }
  }
  for (const name of new Set(unsearched.map(({ server }) => server?.name)))
    notes.push(serverNote(unsearched.filter(({ server }) => server?.name === name)));
  const file = [...unread].map(fileName)[0];
  // Nothing changed and nothing owed, or nothing to tell about it.
  if (!waiting || (!members.length && !done && !notes.length))
    return useContinuousTests.setState({
      analysing: false,
      last: file ? tx`Not run: ${file} could not be read` : null,
    });
  const head = done
    ? done === 1
      ? tx`Reran 1 test affected by ${all}`
      : tx`Reran ${done} tests affected by ${all}`
    : notes.length
      ? tx`The tests affected by ${waiting} were not run`
      : tx`No tests reach ${all}`;
  if (incomplete && !loading) notes.push(tx("some callers were not searched"));
  if (missing) notes.push(tx("refresh Unit Tests to run new tests"));
  if (file) notes.push(tx`${file} could not be read`);
  useContinuousTests.setState({ analysing: false, last: notes.reduce((line, note) => tx`${line}; ${note}`, head) });
}

const nameOf = (server: ServerInfo) => server.label ?? server.name;

/** That the callers of members were not searched, and what their language server needs. */
function serverNote(members: readonly Unsearched[]): string {
  const { path, server } = members[0]!;
  const names = namesOf(members.map(({ member }) => member.name));
  if (!server) {
    const file = fileName(path);
    return tx`the callers of ${names} were not searched: no language server is turned on for ${file}`;
  }
  const name = nameOf(server);
  if (isLoading(server))
    return tx`the callers of ${names} were not searched: the language server ${name} is still loading the project`;
  return server.status === "missing"
    ? tx`the callers of ${names} were not searched: install the language server ${name}`
    : tx`the callers of ${names} were not searched: start the language server ${name}`;
}

/** Runs after the delay, which starts again with each call. */
function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    due = true;
    void work();
  }, autoTestDelay() * 1000);
}

async function work() {
  const at = generation;
  if (worker === at) return;
  worker = at;
  try {
    while (due && at === generation) {
      due = false;
      // oxlint-disable-next-line no-await-in-loop -- one run at a time
      await rerun(at);
    }
  } catch (e) {
    if (at === generation) useContinuousTests.setState({ last: String(e) });
  } finally {
    if (at === generation) {
      worker = null;
      useContinuousTests.setState({ analysing: false });
    }
  }
}

/** Drops pending work and applies `mode`, taking baselines of the open files when it is on. */
export function restart(mode: ContinuousMode) {
  generation++;
  if (useUnitTests.getState().automatic) stopDiscovery();
  clearTimeout(timer);
  due = false;
  awaited = null;
  for (const kept of [baselines, saves, pending, changed, owed, touched, relisted, unread, failures]) kept.clear();
  relist = false;
  useContinuousTests.setState({ mode, analysing: false, last: null });
  if (isActive()) for (const path of openEditorPaths()) if (inProject(path)) remember(path);
}

function onSaved(path: string) {
  if (!isActive()) return;
  retry(path);
  if (!inProject(path)) return;
  const count = (saves.get(path) ?? 0) + 1;
  saves.set(path, count);
  pending.add(path);
  const at = generation;
  reading = after(reading, async () => {
    // Saved again: the next reading is enough.
    if (at !== generation || saves.get(path) !== count) return;
    await take(at, path);
    if (at === generation && saves.get(path) === count) pending.delete(path);
  });
  due = false;
  schedule();
}

/** The .NET applications that run or are debugged. */
function applications(): Set<string> {
  const runs = useRun.getState().sessions.filter((s) => s.config.kind === "dotnet" && isLive(s));
  const debugged = useDebugRunSessions
    .getState()
    .serviceSessions.filter((s) => s.config.kind === "dotnet" && s.status !== "terminated");
  return new Set([...runs.map((s) => `run:${s.id}`), ...debugged.map((s) => `debug:${s.id}`)]);
}

/** `saved`: files saved while this module was loading. */
export function startContinuousTests(saved: Iterable<string>): () => void {
  restart(useContinuousTests.getState().mode);
  const offEditor = onEditorEvent((e) => {
    if (e.type === "docClosed") baselines.delete(e.path);
    else if (e.type === "docSaved") onSaved(e.path);
    else if (e.type === "docOpened" && isActive() && inProject(e.path)) remember(e.path);
  });
  // A build lists the tests again, as Refresh does: what was skipped is worth another try.
  const offTests = useUnitTests.subscribe((s, prev) => {
    if (!s.discovering || prev.discovering || s.automatic) return;
    failures.clear();
    relisted.clear();
  });
  // So is the end of an application: on Windows it holds the files that the build of a run replaces.
  let running = applications();
  const onSessions = () => {
    const now = applications();
    if ([...running].some((id) => !now.has(id))) failures.clear();
    running = now;
  };
  const offSessions = [useRun.subscribe(onSessions), useDebugRunSessions.subscribe(onSessions)];
  for (const path of saved) onSaved(path);
  return () => {
    offEditor();
    offTests();
    offSessions.forEach((off) => off());
    restart("off");
    launching = false;
    reading = opening = Promise.resolve();
  };
}
