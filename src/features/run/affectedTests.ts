/**
 * The .NET tests a code change reaches: a changed member that is a test, or one whose callers
 * (find references, a few calls deep) are. VSTest discovery reports no file or line, so tests
 * are matched by qualified name. An empty, complete answer means no test reaches the change: what
 * cannot be followed makes it `incomplete`.
 * Ported from skuirrels/bayonet (Apache-2.0).
 */
import { Channel } from "@tauri-apps/api/core";
import { withDocument } from "@/editor/lsp/files";
import { isUnavailable } from "@/editor/lsp/lsp";
import { call, commands, nextRequestId, type OutlineItem, type Pos, type Range, type ServerInfo } from "@/platform/ipc";
import { csharpTargets } from "./csharpTargets";
import { type TestNode } from "./testing";
import { methodIds, selection, useUnitTests } from "./unitTests";

const DOTNET_SOURCE = /\.(?:cs|vb|fs)$/i;
/** Their test methods are not marked in the source scan, and their names may differ from discovery's. */
const UNSCANNED = /\.(?:vb|fs)$/i;
/** What a test framework calls by name. */
const LIFECYCLE = /^(?:Dispose|DisposeAsync|InitializeAsync|Finalize)$/;
const attribute = (names: string) => new RegExp(String.raw`[[<,]\s*(?:[\w.]+\.)?(?:${names})(?:Attribute)?\b`);
const SETUP = attribute(
  "SetUp|TearDown|OneTimeSetUp|OneTimeTearDown|TestInitialize|TestCleanup|ClassInitialize|ClassCleanup|UnitySetUp|UnityTearDown",
);
/** Runs around tests of any class. */
const ASSEMBLY_HOOK = attribute("AssemblyInitialize|AssemblyCleanup|ModuleInitializer");
const DATA_KINDS = new Set<OutlineItem["kind"]>(["field", "property", "constant", "variable", "event"]);
const TYPES = new Set<OutlineItem["kind"]>(["class", "interface", "struct", "enum", "trait", "module"]);
/** Comments, keeping the literals that may look like them. */
const COMMENT_RE =
  /("""[\s\S]*?"""|@"(?:""|[^"])*"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
/** Calls followed from a changed member towards the tests that reach it. */
const MAX_DEPTH = 3;
/** Reference searches per call. */
const MAX_SEARCHES = 40;
/** Files read per call: a member used all over a large solution leads to more than one can wait for. */
const MAX_FILES = 200;

/** A member of a source file: a method, property, constructor, field, … */
export interface Member {
  /** Container names, name and signature: stable across edits elsewhere in the file. */
  key: string;
  /** `Namespace.Class.Member`, nested classes with dots. */
  qualified: string;
  name: string;
  range: Range;
  /** Where the name is: what find references starts from. */
  at: Pos;
  text: string;
  /** Stands for the code outside every member: attributes, base lists, record parameters, … */
  outside?: boolean;
  traits?: {
    /** The source scan knows it as a test method. */
    test: boolean;
    kind: OutlineItem["kind"];
    attributed: boolean;
    setup: boolean;
    constructs: boolean;
    assemblyHook: boolean;
    inAbstractClass: boolean;
    /** The test methods the source declares in its class. */
    declared: string[];
  };
}

const CONTAINERS = new Set<OutlineItem["kind"]>([
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "interface",
  "struct",
  "enum",
  "trait",
]);

/** The name without the signature, type or type arguments a server may append. */
const bare = (name: string) => name.replace(/[(<:][\s\S]*$/, "").trim();

/** `range` of `lines` (0-based lines, UTF-16 columns). */
function slice(lines: readonly string[], { start, end }: Range): string {
  if (start.line === end.line) return (lines[start.line] ?? "").slice(start.col, end.col);
  const first = (lines[start.line] ?? "").slice(start.col);
  return [first, ...lines.slice(start.line + 1, end.line), (lines[end.line] ?? "").slice(0, end.col)].join("\n");
}

const uncomment = (code: string) => code.replace(COMMENT_RE, (_, literal: string | undefined) => literal ?? " ");

/** What is left of `lines` without the members, comments, imports and layout. */
function outsideText(lines: readonly string[], members: Iterable<Member>): string {
  const code = lines.join("\n");
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1)! + line.length + 1);
  const offset = ({ line, col }: Pos) => (starts[line] ?? code.length) + col;
  let rest = "";
  let from = 0;
  for (const { range } of [...members].sort((a, b) => offset(a.range.start) - offset(b.range.start))) {
    rest += `${code.slice(from, offset(range.start))} `;
    from = Math.max(from, offset(range.end));
  }
  rest = uncomment(rest + code.slice(from));
  if (/^\s*End (?:Class|Module|Namespace|Structure)\b/im.test(rest)) rest = rest.replace(/'[^\n]*/g, "");
  return rest
    .replace(/^[ \t]*(?:global[ \t]+)?using[ \t]+(?:static[ \t]+)?[\w.]+(?:[ \t]*=[^;\n]+)?;/gm, "")
    .replace(/^[ \t]*(?:(?:Imports|open)[ \t]|#(?:region|endregion|nullable|pragma)\b).*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

function typeName(items: readonly OutlineItem[]): string | undefined {
  for (const item of items) {
    const found = TYPES.has(item.kind) ? bare(item.name) : typeName(item.children);
    if (found) return found;
  }
}

/** The members of a file, by key; overloads with the same signature get an index. */
export function membersOf(text: string, outline: readonly OutlineItem[]): Map<string, Member> {
  const lines = text.split(/\r?\n/);
  // Servers do not nest types under a file-scoped namespace, so test methods take their name from the source.
  const testNames = new Map<string, string>();
  const declared = new Map<string, string[]>();
  // Classes that declare tests, by the line and name of their declaration.
  const suites = new Map<string, string>();
  for (const t of csharpTargets(text)) {
    if (t.kind === "suite") suites.set(`${t.line}:${t.name}`, t.path[0]!.replaceAll("+", "."));
    if (t.kind !== "test") continue;
    const [cls, method] = [t.path[0]!.replaceAll("+", "."), t.path[1]!];
    testNames.set(`${t.line}:${t.name}`, `${cls}.${method}`);
    declared.set(cls, [...(declared.get(cls) ?? []), method]);
  }
  const abstract = new Set(
    Array.from(
      text.matchAll(/\b(?:abstract\s+(?:partial\s+)?(?:record\s+)?class|MustInherit\s+Class)\s+(\w+)/g),
      (m) => m[1]!,
    ),
  );
  // With several namespaces and none in the outline, which one holds a type is not known.
  const namespaces = Array.from(text.matchAll(/^[ \t]*namespace\s+([\w.]+)/gm), (m) => m[1]!);
  const fileNamespace = namespaces.length === 1 ? namespaces[0] : undefined;
  const out = new Map<string, Member>();
  const walk = (items: readonly OutlineItem[], path: string, names: string[], namespaced: boolean, suite?: string) => {
    for (const item of items) {
      const here = `${path}${item.name}`;
      const name = bare(item.name);
      if (CONTAINERS.has(item.kind)) {
        const own = suites.get(`${item.selection_range.start.line}:${name}`);
        walk(item.children, `${here}.`, [...names, name], namespaced || item.kind === "namespace", own);
        continue;
      }
      let key = `${here}(${item.detail ?? ""})`;
      for (let i = 2; out.has(key); i++) key = `${here}(${item.detail ?? ""})#${i}`;
      const at = item.selection_range.start;
      const outlined = [...(namespaced || !fileNamespace ? [] : [fileNamespace]), ...names, name].join(".");
      const test = testNames.get(`${at.line}:${name}`);
      const qualified = test ?? (suite ? `${suite}.${name}` : outlined);
      const owner = qualified.slice(0, qualified.lastIndexOf("."));
      // A range may start below the attributes.
      let from = item.range.start;
      while (from.line > 0 && /^[ \t]*(?:\[.*\]|<.*>[ \t]*_?|\/\/.*)?[ \t]*$/.test(lines[from.line - 1]!))
        from = { line: from.line - 1, col: 0 };
      const head = uncomment(slice(lines, { start: from, end: at })).trimStart();
      out.set(key, {
        key,
        qualified,
        traits: {
          test: test !== undefined,
          kind: item.kind,
          attributed: /^\s*[[<]/.test(head),
          setup: SETUP.test(head),
          // A server may call a constructor a method: only it is written with the class's name.
          constructs:
            item.kind === "constructor" ||
            (name === owner.slice(owner.lastIndexOf(".") + 1) && (lines[at.line] ?? "").slice(at.col).startsWith(name)),
          assemblyHook: ASSEMBLY_HOOK.test(head),
          inAbstractClass: abstract.has(owner.slice(owner.lastIndexOf(".") + 1)),
          declared: declared.get(owner) ?? [],
        },
        name,
        range: item.range,
        at,
        text: slice(lines, item.range).replace(/[ \t]+$/gm, ""),
      });
    }
  };
  walk(outline, "", [], false);
  // No outline is no members at all: the server may not be ready.
  if (outline.length) {
    const name = typeName(outline) ?? bare(outline[0]!.name);
    const nowhere = { line: -1, col: 0 };
    out.set("", {
      key: "",
      qualified: name,
      name,
      range: { start: nowhere, end: nowhere },
      at: nowhere,
      text: outsideText(lines, out.values()),
      outside: true,
    });
  }
  return out;
}

/** Members added or edited between two versions of a file (removed ones have no tests left to run). */
export function changedMembers(before: ReadonlyMap<string, Member>, after: ReadonlyMap<string, Member>): Member[] {
  return [...after.values()].filter((m) => before.get(m.key)?.text !== m.text);
}

/** The innermost member containing 0-based `line`. */
function memberAt(members: Iterable<Member>, line: number): Member | undefined {
  let best: Member | undefined;
  for (const m of members)
    if (m.range.start.line <= line && line <= m.range.end.line)
      if (!best || m.range.start.line >= best.range.start.line) best = m;
  return best;
}

interface Discovered {
  cls: string;
  method: string;
  id: string;
}

/** `Ns.Fixture<Int32>` and ``Ns.Fixture`1`` as the source names them. */
function sourceName(name: string): string {
  let out = name.replace(/`\d+|\([^()]*\)/g, "");
  for (let all = ""; all !== out;) [all, out] = [out, out.replace(/<[^<>]*>/g, "")];
  return out;
}

/** Every discovered test method, from the Unit Tests tree (project › namespace › class › method › case). */
function discoveredTests(): Discovered[] {
  const out: Discovered[] = [];
  for (const project of useUnitTests.getState().results?.roots ?? [])
    for (const top of project.children) {
      // The method nodes of a subtree in one pass: `methodIds` scans every test on each call.
      const names = new Set<string>();
      for (const found of selection([top.id]).values())
        for (const name of found ?? []) names.add(name.replaceAll("+", "."));
      const walk = (node: TestNode) => {
        const qualified = node.path.slice(1).join(".");
        if (!names.has(qualified.replaceAll("+", "."))) return node.children.forEach(walk);
        const name = sourceName(qualified);
        const dot = name.lastIndexOf(".");
        out.push({ cls: name.slice(0, dot), method: name.slice(dot + 1), id: node.id });
      };
      walk(top);
    }
  return out;
}

const classCount = (tests: readonly Discovered[]) => new Set(tests.map((t) => t.cls)).size;

/** The tests of class `owner`; VB prefixes a root namespace, so there also of the one class ending so. */
function testsOfClass(all: readonly Discovered[], owner: string, rooted: boolean): Discovered[] {
  const exact = all.filter((t) => t.cls === owner);
  if (exact.length || !owner || !rooted) return exact;
  const ending = all.filter((t) => t.cls.endsWith(`.${owner}`));
  return classCount(ending) === 1 ? ending : [];
}

/**
 * The tests of the classes that have all of `methods`, as classes derived from `owner` do. A guess by
 * name: discovery does not say what derives from what. A namesake in another namespace is left alone.
 */
function testsOfDerived(all: readonly Discovered[], methods: ReadonlySet<string>, owner: string): Discovered[] {
  if (!methods.size) return [];
  const simple = (cls: string) => cls.slice(cls.lastIndexOf(".") + 1);
  const byClass = new Map<string, { tests: Discovered[]; names: Set<string> }>();
  for (const t of all) {
    if (simple(t.cls) === simple(owner)) continue;
    let found = byClass.get(t.cls);
    if (!found) byClass.set(t.cls, (found = { tests: [], names: new Set() }));
    found.tests.push(t);
    found.names.add(t.method);
  }
  const wanted = [...methods];
  return [...byClass.values()].filter(({ names }) => wanted.every((m) => names.has(m))).flatMap(({ tests }) => tests);
}

interface Change {
  path: string;
  member: Member;
}

/** Starting, or loading the project: it will answer soon. */
export const isLoading = ({ status }: ServerInfo) => status === "starting" || status === "busy";

/** The first language server of these files that is loading, looked for while `wanted`. */
export async function loadingServer(
  paths: Iterable<string>,
  wanted: () => boolean = () => true,
): Promise<ServerInfo | undefined> {
  const loading = (await call(commands.lspServers()).catch(() => [])).filter(isLoading);
  if (!loading.length) return;
  for (const path of paths) {
    if (!wanted()) return;
    // oxlint-disable-next-line no-await-in-loop -- stops at the first
    const own = await withDocument(path, (doc) => call(commands.lspDocumentServers(doc))).catch(
      (): ServerInfo["id"][] => [],
    );
    const server = loading.find(({ id }) => own.includes(id));
    if (server) return server;
  }
}

/** What keeps the servers of a document from answering: one of them, null if it has none, undefined if all are ready. */
async function silentServer(doc: number): Promise<ServerInfo | null | undefined> {
  const [own, servers] = await Promise.all([call(commands.lspDocumentServers(doc)), call(commands.lspServers())]);
  const all = own.flatMap((id) => servers.find((s) => s.id === id) ?? []);
  return all.length ? (all.find(isLoading) ?? all.find(({ status }) => status !== "ready")) : null;
}

/** A member whose callers no language server could look for. */
export interface Unsearched extends Change {
  /** The one to install, start or wait for; null if the file has none. */
  server: ServerInfo | null;
}

/**
 * The tests that run `changes`, directly or through calls, as Unit Tests node ids.
 * `incomplete`: usages may have been missed (indexing, a failed request, or a search limit).
 * Nothing more is requested once the answer is not `wanted`.
 */
export async function affectedTests(
  changes: readonly Change[],
  wanted: () => boolean = () => true,
): Promise<{ ids: string[]; incomplete: boolean; unsearched?: Unsearched[] }> {
  const ids = new Set<string>();
  const unsearched: Unsearched[] = [];
  const outlines = new Map<string, Promise<Map<string, Member>>>();
  /** The members visited, with how many calls away they were. */
  const seen = new Map<string, number>();
  let searches = 0;
  let incomplete = false;

  const opened = new Set<string>();
  /** Undefined when the search is no longer wanted, or the file is one too many. */
  const withFile = async <T>(path: string, read: (doc: number) => Promise<T>): Promise<T | undefined> => {
    if (!wanted() || (opened.size >= MAX_FILES && !opened.has(path))) {
      incomplete = true;
      return;
    }
    opened.add(path);
    return withDocument(path, async (doc) => (wanted() ? read(doc) : undefined));
  };

  const membersIn = (path: string) => {
    let members = outlines.get(path);
    if (!members) {
      members = withFile(path, async (doc) => {
        const [info, outline] = await Promise.all([call(commands.docSnapshot(doc)), call(commands.docOutline(doc))]);
        return membersOf(info.text, outline);
      })
        .catch(() => void (incomplete = true))
        .then((found) => found ?? new Map<string, Member>());
      outlines.set(path, members);
    }
    return members;
  };

  const tests = discoveredTests();

  /** `alone`: what to conclude when nothing refers to the member. */
  const callers = async ({ path, member }: Change, alone: boolean): Promise<Change[]> => {
    const refs = await withFile(path, (doc) =>
      call(commands.lspReferences(nextRequestId(), doc, member.at, false, true, false, new Channel())).catch(
        async (e: unknown) => {
          const server = isUnavailable(e) && wanted() ? await silentServer(doc) : undefined;
          if (server === undefined) throw e;
          unsearched.push({ path, member, server });
        },
      ),
    ).catch(() => null);
    if (refs === undefined) return [];
    if (!refs || refs.incomplete || (alone && !refs.locations.length)) incomplete = true;
    const found = (refs?.locations ?? []).map(async (location) => {
      const caller = DOTNET_SOURCE.test(location.path)
        ? memberAt((await membersIn(location.path)).values(), location.range.start.line)
        : undefined;
      // Markup, a top-level statement or a base list: what runs it cannot be followed.
      if (!caller) incomplete = true;
      return caller && { path: location.path, member: caller };
    });
    return (await Promise.all(found)).filter((c) => c !== undefined);
  };

  const add = (found: ReadonlyArray<{ id: string } | string>) => {
    for (const test of found) ids.add(typeof test === "string" ? test : test.id);
  };

  /** Takes the tests `change` is or is run by; returns whether, and how, to search its callers. */
  const reach = ({ path, member }: Change): { alone: boolean } | null => {
    const { qualified, name, traits } = member;
    if (member.outside || !traits) {
      incomplete = true;
      return null;
    }
    if (traits.assemblyHook) incomplete = true;
    const owner = qualified.slice(0, qualified.lastIndexOf("."));
    const own = testsOfClass(tests, owner, UNSCANNED.test(path));
    const direct = [...methodIds(qualified), ...own.filter((t) => t.method === name)];
    // A test that inherits its attribute, or a helper: then the tests that call it run as well.
    const overload = !traits.test && traits.declared.includes(name);
    if (direct.length) {
      add(direct);
      if (!overload) return null;
    }
    // VB prefixes the project's root namespace.
    const rooted = UNSCANNED.test(path) ? tests.filter((t) => `.${t.cls}.${t.method}`.endsWith(`.${qualified}`)) : [];
    if (rooted.length) {
      if (classCount(rooted) === 1) add(rooted);
      else incomplete = true;
      return null;
    }
    if (traits.test) {
      // A test inherited from an abstract class is listed under the derived ones, which are only guessed.
      if (traits.inAbstractClass)
        add(testsOfDerived(tests, new Set(traits.declared), owner).filter((t) => t.method === name));
      incomplete = true;
      return null;
    }

    const data = DATA_KINDS.has(traits.kind);
    const called =
      traits.constructs || LIFECYCLE.test(name) || traits.setup || (UNSCANNED.test(path) && name === "New");
    const testClass = own.length > 0 || traits.declared.length > 0;
    let covered = direct.length > 0;
    if (testClass && (called || data)) {
      let derived: Discovered[] = [];
      if (traits.inAbstractClass) {
        const methods = new Set(own.length ? own.map((t) => t.method) : traits.declared);
        derived = testsOfDerived(tests, methods, owner);
      }
      add([...own, ...derived]);
      covered = own.length + derived.length > 0;
      // Not complete: a guess, no test of its own, or one of them not discovered yet.
      const listed = new Set(own.map((t) => t.method));
      if (!own.length || traits.inAbstractClass || traits.declared.some((m) => !listed.has(m))) incomplete = true;
      // Data may also be read from other classes.
      if (!data) return null;
    } else if (traits.inAbstractClass && called) incomplete = true;
    const alone = called || traits.attributed || traits.inAbstractClass || testClass || UNSCANNED.test(path);
    return { alone: alone && !covered };
  };

  // Level by level: a member several chains reach is followed from the shortest one.
  const follow = async (level: readonly Change[], depth: number): Promise<void> => {
    const searched: Array<Promise<Change[]>> = [];
    for (const change of level) {
      const id = `${change.path}#${change.member.key}`;
      if (depth >= (seen.get(id) ?? Infinity)) continue;
      seen.set(id, depth);
      const search = reach(change);
      if (!search) continue;
      if (depth >= MAX_DEPTH || searches >= MAX_SEARCHES) incomplete = true;
      else {
        searches++;
        searched.push(callers(change, search.alone));
      }
    }
    const found = await Promise.all(searched);
    const next = found.flat();
    if (searches + next.length <= MAX_SEARCHES) return next.length ? follow(next, depth + 1) : undefined;
    // Maybe too many: one that many call must not use up the searches of the others.
    // oxlint-disable-next-line no-await-in-loop -- they share the searches left
    for (const group of found.sort((a, b) => a.length - b.length)) await follow(group, depth + 1);
  };
  await follow(changes, 0);
  return { ids: [...ids], incomplete, ...(unsearched.length && { unsearched }) };
}
