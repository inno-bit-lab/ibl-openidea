/* oxlint-disable no-await-in-loop -- one step after the other */
/** Fork: `continuousTests.ts` and its search load when continuous testing is first on, and miss no save meanwhile. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OutlineItem } from "@/platform/ipc";

const CODE = "/p/Price.cs";
const TESTS = "/p/PriceTests.cs";
const SUMS = "Shop\u0000PriceTests\u0000SumsPrices";

const mocks = vi.hoisted(() => ({
  files: new Map<string, string[]>(),
  docs: [] as string[],
  runUnitTests: vi.fn(),
}));

const line = (n: number) => ({ start: { line: n, col: 0 }, end: { line: n, col: 80 } });
/** `class <name> {` and one method a line. */
const outline = ([name, ...methods]: string[]): OutlineItem[] => {
  const item = (n: string, kind: OutlineItem["kind"], at: number, children: OutlineItem[] = []) => ({
    name: n,
    detail: null,
    kind,
    range: children.length ? { ...line(at), end: { line: at + children.length + 1, col: 1 } } : line(at),
    selection_range: line(at),
    children,
  });
  return [
    item(
      name!,
      "class",
      0,
      methods.map((m, i) => item(/(\w+)\(/.exec(m)![1]!, "method", i + 1)),
    ),
  ];
};
const text = ([name, ...methods]: string[]) => [`class ${name} {`, ...methods.map((m) => `  ${m}`), "}"].join("\n");

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = async <T>(data: T) => ({ status: "ok" as const, data });
  const file = (doc: number) => mocks.files.get(mocks.docs[doc]!)!;
  return {
    ...real,
    commands: {
      ...real.commands,
      docSnapshot: (doc: number) => ok({ text: text(file(doc)), dirty: false }),
      docOutline: (doc: number) => ok(outline(file(doc))),
      fsEntryKind: () => ok("file"),
      syntaxErrors: () => ok({ errors: [] }),
      lspReferences: () => ok({ locations: [{ path: TESTS, range: line(1) }], incomplete: null }),
    },
  };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/editor/lsp/files", () => ({
  withDocument: async <T>(path: string, fn: (doc: number) => Promise<T>) => fn(mocks.docs.push(path) - 1),
}));
vi.mock("./unitTests", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./unitTests")>()),
  runUnitTests: mocks.runUnitTests,
  methodIds: (qualified: string) => (qualified === "PriceTests.SumsPrices" ? [SUMS] : []),
}));

/** What was loaded, in order; and what holds or fails the load. */
let loaded: string[];
let gate: Promise<void>;
let missing: boolean;

let mode: typeof import("./continuousMode");
let emit: typeof import("@/editor/api")._emitEditorEvent;
let useProject: typeof import("@/platform/project").useProject;
let dispose = () => {};

const open = (trusted = true, root = "/p") => useProject.setState({ project: { root, trusted } as never });
const save = (...methods: string[]) => {
  mocks.files.set(CODE, ["Cart", ...methods]);
  emit({ type: "docSaved", doc: 1, path: CODE });
};
const wait = (ms = 3000) => vi.advanceTimersByTimeAsync(ms);
/** Until what is loading has loaded, with the modules it imports. */
const settle = async () => {
  for (let i = 0; i < 20; i++) {
    await vi.dynamicImportSettled();
    await wait(1);
  }
};
/** The real module, loaded afresh. */
const provide = () =>
  vi.doMock("./continuousTests", async (importOriginal) => {
    loaded.push("continuousTests");
    await gate;
    if (missing) throw new Error("not there");
    return importOriginal();
  });
/** Holds the load until the returned function is called. */
function hold() {
  let release = () => {};
  gate = new Promise((resolve) => (release = resolve));
  return release;
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  localStorage.clear();
  loaded = [];
  gate = Promise.resolve();
  missing = false;
  provide();
  vi.doMock("./affectedTests", (importOriginal) => {
    loaded.push("affectedTests");
    return importOriginal();
  });
  mocks.docs.length = 0;
  mocks.files.clear();
  mocks.files.set(CODE, ["Cart", "int Price() => 1;"]);
  mocks.files.set(TESTS, ["PriceTests", "void SumsPrices() {}"]);
  mocks.runUnitTests.mockImplementation(async (ids: string[], _mode: string, options) =>
    options.onOutcome("Shop", "ran", { asked: ids.length, left: [] }),
  );
  const api = await import("@/editor/api");
  emit = api._emitEditorEvent;
  api._provideOpenEditorPaths(() => [CODE]);
  ({ useProject } = await import("@/platform/project"));
  const { useUnitTests } = await import("./unitTests");
  useUnitTests.setState({
    loaded: true,
    projects: [{ name: "Shop", project: "T/Shop.csproj" }] as never,
    results: { get: () => ({ children: [{}] }), roots: [] } as never,
  });
  mode = await import("./continuousMode");
  vi.useFakeTimers();
});
afterEach(() => {
  dispose();
  dispose = () => {};
  vi.useRealTimers();
});

const stored = (value = "save", root = "/p") => localStorage.setItem(`openidea.dotnet.continuousTests:${root}`, value);
const last = () => mode.useContinuousTests.getState().last;

it("is not loaded by the start, a project or a save while it is off", async () => {
  dispose = (await import("./index")).activate();
  open();
  emit({ type: "docOpened", doc: 1, path: CODE, language: "csharp" });
  save("int Price() => 2;");
  await settle();
  expect(loaded).toEqual([]);
  // Nor in a project that is not trusted yet.
  stored("save", "/q");
  open(false, "/q");
  save("int Price() => 3;");
  await settle();
  expect(mode.useContinuousTests.getState().mode).toBe("save");
  expect(loaded).toEqual([]);
  open(true, "/q");
  await settle();
  expect(loaded).toEqual(["continuousTests", "affectedTests"]);
}, 30_000);

it("reruns the tests of a file saved while it was loading", async () => {
  const release = hold();
  stored();
  dispose = mode.watchContinuousTests();
  open();
  save("int Price() => 2;");
  // By now the open file has the text of after the save: compared with that, nothing changed.
  release();
  await settle();
  await wait();
  expect(mocks.runUnitTests.mock.calls.map(([ids]) => ids)).toEqual([[SUMS]]);
  // What it was before the save is not known: all of it counts as changed.
  expect(last()).toBe("Reran 1 test affected by Price, Price.cs; some callers were not searched");
  // From there on a save is compared with the one before it.
  save("int Price() => 2;");
  await wait();
  expect(mocks.runUnitTests).toHaveBeenCalledTimes(1);
  save("int Price() => 3;");
  await wait();
  expect(mocks.runUnitTests).toHaveBeenCalledTimes(2);
});

it("starts from the open files when nothing was saved meanwhile", async () => {
  dispose = mode.watchContinuousTests();
  open();
  mode.setContinuousMode("save");
  expect(mode.useContinuousTests.getState().mode).toBe("save");
  await settle();
  save("int Price() => 1;");
  await wait();
  expect(mocks.runUnitTests).not.toHaveBeenCalled();
  save("int Price() => 1;", "int Tax() => 1;");
  await wait();
  expect(last()).toBe("Reran 1 test affected by Tax");
});

it("drops what was saved when it is switched off, or the project changes, before it has loaded", async () => {
  const release = hold();
  dispose = mode.watchContinuousTests();
  open();
  mode.setContinuousMode("save");
  save("int Price() => 2;");
  mode.setContinuousMode("off");
  stored("save", "/q");
  open(true, "/q");
  open();
  release();
  await settle();
  await wait();
  expect(mocks.docs).toEqual([]);
  mode.setContinuousMode("save");
  await wait();
  expect(mocks.runUnitTests).not.toHaveBeenCalled();
  save("int Price() => 3;");
  await wait();
  expect(mocks.runUnitTests).toHaveBeenCalledTimes(1);
});

it("starts nothing when the feature is switched off while it loads, and works when it is on again", async () => {
  const release = hold();
  stored();
  open();
  mode.watchContinuousTests()();
  const first = mode.watchContinuousTests();
  save("int Price() => 2;");
  first();
  release();
  await settle();
  save("int Price() => 3;");
  await wait();
  expect(mode.useContinuousTests.getState()).toEqual({ mode: "off", analysing: false, last: null });
  expect(mocks.docs).toEqual([]);
  dispose = mode.watchContinuousTests();
  await settle();
  save("int Price() => 4;");
  await wait();
  expect(mocks.runUnitTests).toHaveBeenCalledTimes(1);
});

it("says so when it cannot be loaded, and tries again with the next save", async () => {
  missing = true;
  stored();
  dispose = mode.watchContinuousTests();
  open();
  save("int Price() => 2;");
  await settle();
  expect(last()).toMatch(/^Error: /);
  missing = false;
  provide();
  // Another file: the first one is still to be searched.
  emit({ type: "docSaved", doc: 2, path: TESTS });
  await settle();
  expect(last()).toBeNull();
  await wait();
  expect(mocks.runUnitTests.mock.calls.map(([ids]) => ids)).toEqual([[SUMS]]);
  expect(last()).toContain("Price");
});
