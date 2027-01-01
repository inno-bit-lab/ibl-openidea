import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Location, OutlineItem, RunConfig } from "@/platform/ipc";

/** Open documents: path → text, outline and unsaved edits. */
const files = vi.hoisted(() => new Map<string, { text: string; outline: unknown[]; dirty?: boolean }>());
const docs = vi.hoisted(() => [] as string[]);
const ipc = vi.hoisted(() => ({
  docSnapshot: vi.fn(),
  docOutline: vi.fn(),
  lspReferences: vi.fn(),
  lspServers: vi.fn(async () => []),
  withDocument: vi.fn(),
}));
const unit = vi.hoisted(() => ({
  runUnitTests: vi.fn(async (_ids: readonly string[], _mode: string, _options?: unknown) => {}),
  discover: vi.fn(async () => {}),
  /** Qualified name → node ids. */
  tests: new Map<string, string[]>(),
}));

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  return {
    ...real,
    call: <T>(p: Promise<T>) => p,
    commands: {
      ...real.commands,
      docSnapshot: ipc.docSnapshot,
      docOutline: ipc.docOutline,
      lspReferences: ipc.lspReferences,
      lspServers: ipc.lspServers,
      fsEntryKind: async () => ({ status: "ok" as const, data: "file" as const }),
    },
  };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {},
}));
vi.mock("@/editor/lsp/files", () => ({ withDocument: ipc.withDocument }));
vi.mock("./unitTests", async () => {
  const { create } = await import("zustand");
  return {
    useUnitTests: create(() => ({
      loaded: true,
      discovering: false,
      projects: [{ name: "Shop" }],
      results: { get: () => ({ children: [{}] }), roots: [] },
    })),
    discover: unit.discover,
    runUnitTests: unit.runUnitTests,
    methodIds: (qualified: string) => unit.tests.get(qualified) ?? [],
  };
});

import { _emitEditorEvent, _provideOpenEditorPaths } from "@/editor/api";
import { useProject } from "@/platform/project";
import { useRun } from "./store";
import { useUnitTests } from "./unitTests";
import { setContinuousMode, useContinuousTests, watchContinuousTests } from "./continuousMode";

/** A run that ends with results. */
const ran = async (ids: readonly string[], _mode: string, options?: unknown) =>
  (options as { onOutcome: (project: string, outcome: string, counts: object) => void }).onOutcome("Shop", "ran", {
    asked: ids.length,
    left: [],
  });
const OPTIONS = { unattended: expect.any(Function), onOutcome: expect.any(Function) };

const CODE = "/p/Price.cs";
const TESTS = "/p/PriceTests.cs";
const SUMS = "Shop\u0000PriceTests\u0000SumsPrices";

const range = (line: number) => ({ start: { line, col: 0 }, end: { line, col: 80 } });
const member = (name: string, line: number): OutlineItem => ({
  name,
  detail: null,
  kind: "method",
  range: range(line),
  selection_range: range(line),
  children: [],
});
const klass = (name: string, children: OutlineItem[]): OutlineItem => ({
  name,
  detail: null,
  kind: "class",
  range: { start: { line: 0, col: 0 }, end: { line: 9, col: 1 } },
  selection_range: range(0),
  children,
});
const price = (body: string) => ({
  text: `class Cart {\n  int Price() => ${body};\n}`,
  outline: [klass("Cart", [member("Price", 1)])],
});

const open = (path = CODE) => _emitEditorEvent({ type: "docOpened", doc: 1, path, language: "csharp" });
const save = (path = CODE) => _emitEditorEvent({ type: "docSaved", doc: 1, path });
const wait = (ms = 3000) => vi.advanceTimersByTimeAsync(ms);
const edit = (body: string) => {
  files.set(CODE, price(body));
  save();
};
const session = (status: "running" | "finished") =>
  useRun.setState({
    sessions: [{ id: "run1", status, config: { kind: "dotnet-test" } as RunConfig }] as never,
  });
const project = (trusted: boolean, root = "/p") => useProject.setState({ project: { root, trusted } as never });
const reads = () =>
  [ipc.withDocument, ipc.docSnapshot, ipc.docOutline, ipc.lspReferences, ipc.lspServers].reduce(
    (n, f) => n + f.mock.calls.length,
    0,
  );
const last = () => useContinuousTests.getState().last;

let off: () => void;

/** `continuousTests.ts` loads once (`continuousMode.test.ts`): the tests below start it at once. */
beforeAll(async () => {
  project(true);
  off = watchContinuousTests();
  setContinuousMode("save");
  await import("./continuousTests");
  await vi.dynamicImportSettled();
  off();
});
beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  files.clear();
  docs.length = 0;
  files.set(CODE, price("1"));
  files.set(TESTS, {
    text: "class PriceTests {\n  void SumsPrices() {}\n}",
    outline: [klass("PriceTests", [member("SumsPrices", 1)])],
  });
  unit.tests.clear();
  unit.tests.set("PriceTests.SumsPrices", [SUMS]);
  unit.runUnitTests.mockImplementation(ran);
  unit.discover.mockImplementation(async () => {});
  useUnitTests.setState({
    loaded: true,
    discovering: false,
    projects: [{ name: "Shop", project: "T/Shop.csproj" }] as never,
  });
  ipc.withDocument.mockImplementation(async (path: string, fn: (doc: number) => Promise<unknown>) => {
    docs.push(path);
    return fn(docs.length - 1);
  });
  ipc.docSnapshot.mockImplementation(async (doc: number) => {
    const file = files.get(docs[doc]!)!;
    return { text: file.text, dirty: !!file.dirty };
  });
  ipc.docOutline.mockImplementation(async (doc: number) => files.get(docs[doc]!)!.outline);
  ipc.lspReferences.mockImplementation(async () => ({
    locations: [{ path: TESTS, range: range(1) } as Location],
    incomplete: null,
  }));
  project(true);
  useRun.setState({ sessions: [] });
  _provideOpenEditorPaths(() => [CODE]);
  off = watchContinuousTests();
  setContinuousMode("save");
  await wait(10);
});
afterEach(() => {
  off();
  vi.useRealTimers();
});

describe("rerun affected tests on save", () => {
  it("runs only the tests reached by the saved change", async () => {
    edit("2");
    await wait();
    expect(unit.runUnitTests.mock.calls).toEqual([[[SUMS], "run", OPTIONS]]);
    expect(last()).toBe("Reran 1 test affected by Price");
  });

  it.each([false, true])(
    "does not take a saved text for the one before it while the open files are read (reopened: %s)",
    async (reopened) => {
      let read = () => {};
      ipc.docOutline.mockImplementationOnce(
        (doc: number) => new Promise((r) => (read = () => r(files.get(docs[doc]!)!.outline as OutlineItem[]))),
      );
      // Reads the open files again: the first one takes its time.
      _provideOpenEditorPaths(() => [TESTS, CODE]);
      setContinuousMode("save");
      await wait(10);
      edit("2");
      if (reopened) {
        _emitEditorEvent({ type: "docClosed", doc: 1, path: CODE });
        open();
      }
      read();
      await wait();
      expect(unit.runUnitTests.mock.calls).toEqual([[[SUMS], "run", OPTIONS]]);
      // Opened again later, it is compared with what it is then.
      _emitEditorEvent({ type: "docClosed", doc: 1, path: CODE });
      files.set(CODE, price("3"));
      open();
      await wait(10);
      save();
      await wait();
      expect(unit.runUnitTests).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps what a save left when the opened file is read only after it", async () => {
    let read = () => {};
    ipc.docOutline.mockImplementationOnce(() => new Promise((r) => (read = () => r(price("1").outline))));
    setContinuousMode("save");
    await wait(10);
    edit("2");
    await wait();
    read();
    await wait(10);
    save();
    await wait();
    expect(unit.runUnitTests).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "misses no saved member when lines are typed above it before the outline comes (known: %s)",
    async (known) => {
      const TAXES = "Shop\u0000PriceTests\u0000SumsTaxes";
      const cart = (tax: string[], price: string) => {
        const lines = ["class Cart {"];
        const items = Object.entries({ Tax: tax, Price: [`    return ${price};`], Total: [] }).map(([name, body]) => {
          const at = lines.push(`  int ${name}() {`, ...body, "  }") - body.length - 2;
          return { ...member(name, at), range: { start: range(at).start, end: range(lines.length - 1).end } };
        });
        return { text: [...lines, "}"].join("\n"), outline: [klass("Cart", items)] };
      };
      files.set(TESTS, {
        text: "class PriceTests {\n  void SumsPrices() {}\n  void SumsTaxes() {}\n}",
        outline: [klass("PriceTests", [member("SumsPrices", 1), member("SumsTaxes", 2)])],
      });
      unit.tests.set("PriceTests.SumsTaxes", [TAXES]);
      ipc.lspReferences.mockImplementation(async (_request: number, doc: number, pos: { line: number }) => {
        const line = files.get(docs[doc]!)!.text.split("\n")[pos.line]!;
        return { locations: [{ path: TESTS, range: range(line.includes("Price") ? 1 : 2) }], incomplete: null };
      });
      files.set(CODE, cart([], "1"));
      // As a server that starts: the text at once, the outline ten seconds later and as it is then.
      const starting = () =>
        ipc.docOutline.mockImplementation(async (doc: number) => {
          await new Promise((r) => setTimeout(r, 10_000));
          return files.get(docs[doc]!)!.outline;
        });
      if (!known) starting();
      setContinuousMode("save");
      await wait(10);
      starting();
      files.set(CODE, cart([], "2"));
      save();
      await wait(1000);
      files.set(CODE, { ...cart(["    Log();", "    Log();"], "2"), dirty: true });
      await wait(60_000);
      expect(unit.runUnitTests.mock.calls.map(([ids]) => ids.toSorted())).toEqual([[SUMS, TAXES]]);
    },
  );

  it("counts a test moved to the next class of the file as changed", async () => {
    const MOVED = "Shop\u0000TaxTests\u0000Moves";
    unit.tests.set("TaxTests.Moves", [MOVED]);
    const at = (line: number) => (name: string, i: number) => member(name, line + i);
    const test = (name: string) => `  [Fact] public void ${name}() {}`;
    const tests = (first: string[], second: string[]) => ({
      text: ["class PriceTests {", ...first.map(test), "}", "class TaxTests {", ...second.map(test), "}"].join("\n"),
      outline: [klass("PriceTests", first.map(at(1))), klass("TaxTests", second.map(at(3 + first.length)))],
    });
    files.set(TESTS, tests(["SumsPrices", "Moves"], ["SumsTaxes"]));
    open(TESTS);
    await wait(10);
    files.set(TESTS, tests(["SumsPrices"], ["Moves", "SumsTaxes"]));
    save(TESTS);
    await wait();
    expect(unit.runUnitTests.mock.calls.map(([ids]) => ids)).toEqual([[MOVED]]);
  });

  it.each([false, true])(
    "misses no change when the file is opened again while it is read (saved before: %s)",
    async (twice) => {
      const reads: Array<() => void> = [];
      const hold = () =>
        ipc.docOutline.mockImplementationOnce(
          (doc: number) => new Promise((r) => reads.push(() => r(files.get(docs[doc]!)!.outline))),
        );
      if (twice) {
        hold();
        save();
        await wait(10);
      }
      hold();
      edit("2");
      if (twice) reads.shift()!();
      await wait(10);
      _emitEditorEvent({ type: "docClosed", doc: 1, path: CODE });
      open();
      await wait(10);
      reads.shift()!();
      await wait();
      expect(unit.runUnitTests.mock.calls).toEqual([[[SUMS], "run", OPTIONS]]);
    },
  );

  it("joins saves that follow each other within the delay", async () => {
    edit("2");
    await wait(2000);
    edit("3");
    await wait(2999);
    expect(unit.runUnitTests).not.toHaveBeenCalled();
    await wait(1);
    await wait(20_000);
    expect(unit.runUnitTests).toHaveBeenCalledTimes(1);
  });

  it("waits for a running test session and then runs once", async () => {
    session("running");
    edit("2");
    await wait();
    edit("3");
    await wait();
    expect(unit.runUnitTests).not.toHaveBeenCalled();
    session("finished");
    await wait(10);
    await wait(20_000);
    expect(unit.runUnitTests).toHaveBeenCalledTimes(1);
  });

  it("does not start a run while its own is still launching", async () => {
    let end = () => {};
    unit.runUnitTests.mockImplementation(
      (ids, mode, options) => new Promise<void>((r) => (end = () => void ran(ids, mode, options).then(r))),
    );
    edit("2");
    await wait();
    edit("3");
    await wait();
    expect(unit.runUnitTests).toHaveBeenCalledTimes(1);
    end();
    await wait(10);
    expect(unit.runUnitTests).toHaveBeenCalledTimes(2);
  });

  it("does nothing while off, and forgets pending changes when switched off", async () => {
    edit("2");
    setContinuousMode("off");
    await wait();
    ipc.withDocument.mockClear();
    ipc.docSnapshot.mockClear();
    ipc.docOutline.mockClear();
    ipc.lspReferences.mockClear();
    open();
    edit("3");
    await wait();
    expect(reads()).toBe(0);
    setContinuousMode("save");
    await wait();
    expect(unit.runUnitTests).not.toHaveBeenCalled();
  });

  it("reads nothing and runs nothing in an untrusted project", async () => {
    project(false);
    await wait(10);
    vi.clearAllMocks();
    open();
    edit("2");
    setContinuousMode("save");
    await wait();
    expect(reads()).toBe(0);
    expect(unit.discover).not.toHaveBeenCalled();
    expect(unit.runUnitTests).not.toHaveBeenCalled();
  });

  it("is off by default, per project", async () => {
    project(true, "/q");
    expect(useContinuousTests.getState().mode).toBe("off");
    project(true);
    expect(useContinuousTests.getState().mode).toBe("save");
    expect(localStorage.getItem("openidea.dotnet.continuousTests:/p")).toBe("save");
  });

  it("says so when no test reaches the change", async () => {
    unit.tests.clear();
    ipc.lspReferences.mockResolvedValue({ locations: [], incomplete: null });
    edit("2");
    await wait();
    expect(last()).toBe("No tests reach Price");
    expect(unit.runUnitTests).not.toHaveBeenCalled();
  });

  it("warns that the search was incomplete", async () => {
    ipc.lspReferences.mockResolvedValue({ locations: [], incomplete: "indexing" });
    edit("2");
    await wait();
    expect(last()).toMatch(/some callers were not searched$/);
    expect(unit.runUnitTests).not.toHaveBeenCalled();
  });

  it("discovers the tests first when they never were, and never runs all of them", async () => {
    useUnitTests.setState({ loaded: false });
    unit.tests.clear();
    unit.discover.mockImplementation(async () => {
      useUnitTests.setState({ loaded: true });
    });
    edit("2");
    await wait();
    expect(unit.discover).toHaveBeenCalledTimes(1);
    expect(unit.runUnitTests).not.toHaveBeenCalled();
  });

  it("runs the tests reached once discovery has listed them", async () => {
    useUnitTests.setState({ loaded: false });
    unit.tests.clear();
    unit.discover.mockImplementation(async () => {
      useUnitTests.setState({ loaded: true });
      unit.tests.set("PriceTests.SumsPrices", [SUMS]);
    });
    edit("2");
    await wait();
    expect(unit.runUnitTests.mock.calls).toEqual([[[SUMS], "run", OPTIONS]]);
  });

  it("keeps the change when a save is read with newer unsaved edits", async () => {
    files.set(CODE, { ...price("2"), dirty: true });
    save();
    await wait();
    files.set(CODE, price("2"));
    save();
    await wait();
    expect(unit.runUnitTests).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["switched off", () => setContinuousMode("off")],
    ["the project is closed", () => useProject.setState({ project: null })],
  ])("opens no more of the files that could not be read once %s", async (_, end) => {
    ipc.withDocument.mockImplementation(() => Promise.reject(new Error("locked")));
    save(CODE);
    save("/p/Other.cs");
    await wait(10);
    let fail = (_: Error) => {};
    ipc.withDocument.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    ipc.withDocument.mockClear();
    await wait();
    end();
    fail(new Error("locked"));
    await wait();
    expect(ipc.withDocument.mock.calls.map(([path]) => path)).toEqual([CODE]);
  });

  it("does not read in the next project a file that could not be read in the one before", async () => {
    const readable = ipc.withDocument.getMockImplementation()!;
    let fail = (_: Error) => {};
    ipc.withDocument.mockImplementation(() => new Promise((_, reject) => (fail = reject)));
    edit("2");
    await wait(10);
    project(true, "/q");
    setContinuousMode("save");
    fail(new Error("locked"));
    await wait(10);
    ipc.withDocument.mockImplementation(readable);
    ipc.withDocument.mockClear();
    files.set("/q/Price.cs", price("1"));
    save("/q/Price.cs");
    await wait();
    const opened = ipc.withDocument.mock.calls.map(([path]) => path);
    expect(opened).toContain("/q/Price.cs");
    expect(opened).not.toContain(CODE);
  });

  it.each([
    ["switched off", () => setContinuousMode("off")],
    ["the project is closed", () => useProject.setState({ project: null })],
  ])("drops a search under way, and asks for nothing more, once %s", async (_, end) => {
    let answer = (_: unknown) => {};
    ipc.lspReferences.mockImplementation(() => new Promise((r) => (answer = r)));
    edit("2");
    await wait();
    expect(useContinuousTests.getState().analysing).toBe(true);
    end();
    const asked = reads();
    answer({ locations: [{ path: TESTS, range: range(1) }], incomplete: null });
    await wait();
    expect(reads()).toBe(asked);
    expect(unit.runUnitTests).not.toHaveBeenCalled();
    expect(useContinuousTests.getState()).toMatchObject({ analysing: false, last: null });
  });
});
