/* oxlint-disable no-await-in-loop -- saves and runs follow one another */
/** The automatic run end to end: the real Unit Tests and Run stores over a fake backend. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutlineItem, RunConfig, ServerInfo } from "@/platform/ipc";

interface FakeFile {
  cls: string;
  /** Method name and body. */
  methods: Array<[string, string]>;
  /** `using` lines above the class. */
  pad?: number;
  dirty?: boolean;
  broken?: boolean;
  unreadable?: boolean;
  /** The method written with `[Fact]`. */
  attribute?: string;
  /** What follows the class name, outside every member. */
  base?: string;
  /** The server appends the parameters to the names; the syntax tree does not. */
  signatures?: boolean;
  /** The one of `methods` that is a field. */
  field?: string;
  noOutline?: boolean;
  gone?: boolean;
  /** Instead of the class. */
  text?: string;
  /** Runs before each read. */
  onRead?: () => Promise<void> | void;
}
interface Listing {
  error: string | null;
  tests: Array<[string, string]>;
}

const files = vi.hoisted(() => new Map<string, unknown>());
const docs = vi.hoisted(() => [] as string[]);
const listings = vi.hoisted(() => new Map<string, unknown>());
const ipc = vi.hoisted(() => ({
  runStart: vi.fn(),
  runDotnetDiscoverTests: vi.fn(),
  cancelRequest: vi.fn(async () => {}),
  searched: [] as number[],
  /** The language server of every document, as the host lists it. */
  server: null as { id: number; name: string; status: string } | null,
  /** What calls a method, by `<class>.<method>`, instead of its test. */
  callers: null as ((name: string) => string[]) | null,
  /** A server that loads the project answers too, without what it does not know yet. */
  answers: false,
}));
/** How many members each call to `affectedTests` was given. */
const searches = vi.hoisted(() => [] as number[]);

vi.mock("./affectedTests", async (importOriginal) => {
  const real = await importOriginal<typeof import("./affectedTests")>();
  return {
    ...real,
    affectedTests: (...args: Parameters<typeof real.affectedTests>) => {
      searches.push(args[0].length);
      return real.affectedTests(...args);
    },
  };
});

const file = (path: string) => files.get(path) as FakeFile;

vi.mock("@/platform/ipc", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/platform/ipc")>();
  const ok = async <T>(data: T) => ({ status: "ok" as const, data });
  const line = (n: number) => ({ start: { line: n, col: 0 }, end: { line: n, col: 80 } });
  const item = (name: string, kind: OutlineItem["kind"], n: number, children: OutlineItem[] = []): OutlineItem => ({
    name,
    detail: null,
    kind,
    range: kind === "class" ? { start: { line: n, col: 0 }, end: { line: n + children.length + 1, col: 1 } } : line(n),
    selection_range: line(n),
    children,
  });
  const source = (f: FakeFile) =>
    f.text ??
    [
      ...Array.from({ length: f.pad ?? 0 }, (_, i) => `using N${i};`),
      `class ${f.cls}${f.base ?? ""} {`,
      ...f.methods.map(
        ([name, body]) => `  ${name === f.attribute ? "[Fact] public void" : "int"} ${name}() => ${body};`,
      ),
      "}",
    ].join("\n");
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      ...ipc,
      docSnapshot: (doc: number) => {
        const f = file(docs[doc]!);
        return ok({ text: source(f), dirty: !!f.dirty });
      },
      docOutline: async (doc: number) => {
        const f = file(docs[doc]!);
        // As the host does: ten seconds for a server that starts, then the syntax tree.
        for (let i = 0; i < 100 && ipc.server?.status === "starting"; i++) await new Promise((r) => setTimeout(r, 100));
        const at = f.pad ?? 0;
        if (f.noOutline) return ok([]);
        return ok([
          item(
            f.cls,
            "class",
            at,
            f.methods.map(([name], i) =>
              item(f.signatures ? `${name}()` : name, name === f.field ? "field" : "method", at + 1 + i),
            ),
          ),
        ]);
      },
      fsEntryKind: async (path: string) =>
        file(path).gone ? { status: "error" as const, error: { kind: "notFound", message: "" } } : ok("file"),
      syntaxErrors: (doc: number) => ok({ errors: file(docs[doc]!).broken ? [{}] : [] }),
      // A method `X` of `Cart` is called by the test `CartTests.XWorks`.
      lspReferences: (_request: number, doc: number, pos: { line: number }) => {
        ipc.searched.push(pos.line);
        const f = file(docs[doc]!);
        const name = f.methods[pos.line - (f.pad ?? 0) - 1]?.[0];
        if (ipc.server?.status === "busy" && ipc.answers) return ok({ locations: [], incomplete: "indexing" });
        if (ipc.server && ipc.server.status !== "ready")
          return { status: "error" as const, error: { kind: "unavailable", message: "no server", data: null } };
        if (ipc.callers) {
          const locations = ipc.callers(`${f.cls}.${name}`).map((caller) => {
            const [cls, method] = caller.split(".");
            const path = `/p/${cls}.cs`;
            return { path, range: line(file(path).methods.findIndex(([m]) => m === method) + 1) };
          });
          return ok({ locations, incomplete: null });
        }
        const at = file("/p/CartTests.cs").methods.findIndex(([m]) => m === `${name}Works`);
        return ok({ locations: at < 0 ? [] : [{ path: "/p/CartTests.cs", range: line(at + 1) }], incomplete: null });
      },
      lspDocumentServers: () => ok(ipc.server ? [ipc.server.id] : []),
      lspServers: () => ok(ipc.server ? [ipc.server] : []),
    },
  };
});
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  Channel: class {
    onmessage: ((m: unknown) => void) | null = null;
  },
}));
vi.mock("@/editor/lsp/files", () => ({
  withDocument: async <T>(path: string, fn: (doc: number) => Promise<T>) => {
    if (file(path).unreadable || file(path).gone) throw new Error("cannot open");
    await file(path).onRead?.();
    docs.push(path);
    return fn(docs.length - 1);
  },
}));

import { registerActions } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { useProject } from "@/platform/project";
import { _emitEditorEvent, _provideOpenEditorPaths } from "@/editor/api";
import {
  provideEditorService,
  provideNotificationService,
  provideToolWindowService,
  useDebugRunSessions,
  type EditorService,
  type ToolWindowService,
} from "@/workbench/contributions";
import { setContinuousMode, useContinuousTests, watchContinuousTests } from "./continuousMode";
import { resetRuns, runtime, setBeforeLaunchRunner, startRun, useRun } from "./store";
import {
  discover,
  methodIds,
  resetUnitTests,
  runUnitTests,
  stopDiscovery,
  useUnitTests,
  watchTestRuns,
} from "./unitTests";

const CODE = "/p/Cart.cs";
const config = (project = "T/T.csproj", extra: Partial<RunConfig> = {}) =>
  ({
    id: `dotnet:${project}:test:`,
    name: `dotnet test (${project})`,
    kind: "dotnet-test",
    command: "dotnet",
    args: ["test"],
    cwd: null,
    env: {},
    detected: true,
    isTest: true,
    params: { project },
    ...extra,
  }) as unknown as RunConfig;

const save = (path = CODE) => _emitEditorEvent({ type: "docSaved", doc: 1, path });
const wait = (ms = 3000) => vi.advanceTimersByTimeAsync(ms);
const edit = (methods: Array<[string, string]>, extra: Partial<FakeFile> = {}) => {
  files.set(CODE, { cls: "Cart", methods, ...extra });
  save();
};
const prices = (price: string, tax = "1"): Array<[string, string]> => [
  ["Price", price],
  ["Tax", tax],
];
const status = (name = "PriceWorks") => useUnitTests.getState().results.get(methodIds(`CartTests.${name}`)[0]!)!.own;
const last = () => useContinuousTests.getState().last;
const runs = () => ipc.runStart.mock.calls.map(([c]) => c as RunConfig);
const methodsOf = (c: RunConfig) => JSON.parse(c.params!.testMethods!) as string[];
const sessions = () => useRun.getState().sessions;
const listing = (...names: string[]): Listing => ({ error: null, tests: names.map((n) => ["CartTests", n]) });

/** Ends the running test sessions: with a passed test, or without any result as a failed build does. */
async function finish(results = true, exitCode = results ? 0 : 1, names = ["PriceWorks"]) {
  for (const s of sessions().filter((x) => x.status === "running" && x.config.kind === "dotnet-test")) {
    if (results) for (const name of names) runtime(s.id)!.tests!.node(["T.dll", "CartTests", name]).own = "passed";
    useRun.setState((state) => ({
      sessions: state.sessions.map((x) => (x.id === s.id ? { ...x, status: "finished" as const, exitCode } : x)),
    }));
  }
  await wait(10);
}

/** Holds the next listing of a project: its build is under way until the returned function is called. */
function holdListing() {
  let answer = () => {};
  ipc.runDotnetDiscoverTests.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = () => resolve({ status: "ok", data: { targetPath: "", error: null, tests: [] } });
      }),
  );
  return () => answer();
}

const show = vi.fn();
const saveAll = vi.fn(async () => {
  const f = file(CODE);
  if (!f.dirty) return;
  f.dirty = false;
  save();
});

let off: Array<() => void> = [];

/** `continuousTests.ts` loads once (`continuousMode.test.ts`): the tests below start it at once. */
beforeAll(async () => {
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  const end = watchContinuousTests();
  setContinuousMode("save");
  await import("./continuousTests");
  await vi.dynamicImportSettled();
  end();
});

async function start(...configs: RunConfig[]) {
  useRun.setState({ loaded: true, configs: configs.length ? configs : [config()] });
  await discover();
  off = [watchTestRuns(), watchContinuousTests()];
  setContinuousMode("save");
  await wait(10);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  files.clear();
  listings.clear();
  docs.length = 0;
  ipc.searched.length = 0;
  ipc.server = null;
  ipc.callers = null;
  ipc.answers = false;
  searches.length = 0;
  let runId = 0;
  ipc.runStart.mockImplementation(async () => ({ status: "ok", data: { id: ++runId, pty: false } }));
  ipc.runDotnetDiscoverTests.mockImplementation(async (project: string) => {
    const found = (listings.get(project) as Listing | undefined) ?? listing("PriceWorks", "TaxWorks");
    const tests = found.tests.map(([className, method]) => ({ className, method, case: null }));
    return { status: "ok", data: { targetPath: "", error: found.error, tests } };
  });
  files.set(CODE, { cls: "Cart", methods: prices("1") });
  files.set("/p/CartTests.cs", {
    cls: "CartTests",
    methods: [
      ["PriceWorks", "0"],
      ["TaxWorks", "0"],
    ],
  });
  useProject.setState({ settings: null, project: { root: "/p", trusted: true } as never });
  provideNotificationService({ notify: vi.fn() });
  provideToolWindowService({ show, hide: vi.fn(), isVisible: () => false } as unknown as ToolWindowService);
  provideEditorService({ saveAll } as unknown as EditorService);
  _provideOpenEditorPaths(() => [CODE]);
});
afterEach(() => {
  off.forEach((f) => f());
  setBeforeLaunchRunner(null);
  useContextKeys.setState({ "build.running": false });
  resetRuns(false);
  useRun.setState({ configs: [], temporary: [] } as never);
  resetUnitTests();
  vi.useRealTimers();
});

// What `run.runConfig` does with a configuration (`index.ts` registers the real one).
registerActions([
  {
    id: "run.runConfig",
    title: "Run Configuration",
    category: "Run",
    run: async ({ arg }) => void (await startRun(arg as RunConfig)),
  },
]);

describe("changes stay until a run covers them", () => {
  it("runs them again with the next save after a run without results", async () => {
    await start();
    edit(prices("2"));
    await wait();
    await finish(false);
    expect(last()).toBe("The tests affected by Price were not run; T was not run: the run ended without results");
    expect(status()).toBeNull();
    await wait(20_000);
    expect(runs()).toHaveLength(1);
    edit(prices("2", "3"));
    await wait();
    expect(methodsOf(runs()[1]!)).toEqual(["CartTests.PriceWorks", "CartTests.TaxWorks"]);
    await finish();
    expect(last()).toBe("Reran 2 tests affected by Price, Tax");
    edit(prices("2", "4"));
    await wait();
    expect(methodsOf(runs()[2]!)).toEqual(["CartTests.TaxWorks"]);
  });

  it("keeps them when the run is stopped or cannot start", async () => {
    await start();
    ipc.runStart.mockRejectedValueOnce(new Error("bad project"));
    edit(prices("2"));
    await wait();
    expect(last()).toBe("The tests affected by Price were not run; T was not run: the run could not be started");
    expect(status()).toBeNull();
    edit(prices("2"));
    await wait();
    useRun.setState((s) => ({
      sessions: s.sessions.map((x) => ({ ...x, status: "finished" as const, stopped: true })),
    }));
    await wait(10);
    expect(last()).toBe("The tests affected by Price were not run; T was not run: the run was stopped");
    edit(prices("2"));
    await wait();
    expect(runs()).toHaveLength(3);
  });

  it("does not run while a saved file does not parse", async () => {
    await start();
    edit(prices("2"), { broken: true });
    await wait();
    expect(runs()).toHaveLength(0);
    expect(last()).toBe("Not run: Cart.cs has syntax errors");
    edit(prices("2", "3"));
    await wait();
    expect(methodsOf(runs()[0]!)).toEqual(["CartTests.PriceWorks", "CartTests.TaxWorks"]);
  });
});

describe("the language server of a changed file", () => {
  const serve = (status: ServerInfo["status"]) => (ipc.server = { id: 1, name: "roslyn", status });
  const TESTS = "/p/CartTests.cs";
  const PRICE = "CartTests.PriceWorks";
  const TAX = "CartTests.TaxWorks";
  const WAITING = "Waiting for the language server roslyn to be ready";
  /** Changes a field of the test class: its tests are found without a server, its callers are not. */
  const cases = (body: string) => {
    const methods: FakeFile["methods"] = [
      ["PriceWorks", "0"],
      ["TaxWorks", "0"],
      ["Cases", body],
    ];
    files.set(TESTS, { cls: "CartTests", methods, field: "Cases" });
  };
  const startWithCases = async () => {
    cases("1");
    await start();
    _emitEditorEvent({ type: "docOpened", doc: 2, path: TESTS, language: "csharp" });
    await wait(10);
    cases("2");
    save(TESTS);
  };
  const BOTH = ["PriceWorks", "TaxWorks"];

  it("is waited for while it loads the project, then what was saved runs once", async () => {
    serve("busy");
    await start();
    edit(prices("2"));
    await wait();
    expect(last()).toBe(WAITING);
    // The same text again: as a second save within the delay.
    save();
    await wait();
    edit(prices("2", "2"));
    await wait();
    expect(last()).toBe(WAITING);
    expect(searches).toEqual([]);
    serve("ready");
    await wait();
    await finish(true, 0, BOTH);
    expect(last()).toBe("Reran 2 tests affected by Price, Tax");
    for (const status of ["busy", "ready", "busy", "ready"] as const) {
      serve(status);
      await wait(20_000);
    }
    save();
    await wait();
    expect(runs().map(methodsOf)).toEqual([[PRICE, TAX]]);
    expect(last()).toBe("Reran 2 tests affected by Price, Tax");
  });

  it("is looked at once more when it has just started: it may not have begun to load the project", async () => {
    await start();
    serve("starting");
    edit(prices("2"));
    await wait();
    serve("ready");
    await wait();
    expect(last()).toBe(WAITING);
    serve("busy");
    await wait();
    serve("ready");
    await wait();
    expect(runs().map(methodsOf)).toEqual([[PRICE]]);
  });

  it("is waited for a minute, then the run goes on without it, once", async () => {
    serve("busy");
    await startWithCases();
    await wait(60_000);
    expect(runs()).toHaveLength(0);
    await wait(4000);
    expect(runs().map(methodsOf)).toEqual([[PRICE, TAX]]);
    serve("ready");
    await finish(true, 0, BOTH);
    expect(last()).toBe(
      "Reran 2 tests affected by Cases; the callers of Cases were not searched: the language server roslyn is still loading the project",
    );
    await wait(60_000);
    expect(runs()).toHaveLength(1);
    // Found ready by a run, it is waited for a full minute again.
    edit(prices("2"));
    await wait();
    await finish();
    serve("busy");
    edit(prices("3"));
    await wait(50_000);
    expect(last()).toBe(WAITING);
  });

  describe("while it starts", () => {
    /** Seven files open, the one that is saved read last. */
    const openMany = (path: string) => {
      const others = Array.from({ length: 6 }, (_, i) => `/p/F${i}.cs`);
      for (const other of others) files.set(other, { cls: "Other", methods: [["Item", "1"]] });
      _provideOpenEditorPaths(() => [...others, path]);
      serve("starting");
    };

    it("is named at the normal delay, and the run comes once it is ready", async () => {
      openMany(CODE);
      await start();
      edit(prices("2"));
      await wait(2900);
      expect(last()).toBeNull();
      await wait(100);
      expect(last()).toBe(WAITING);
      await wait(42_000);
      expect([last(), runs()]).toEqual([WAITING, []]);
      serve("ready");
      await wait(6000);
      // Saved before its members were read, the whole file counts as changed.
      expect(runs().map(methodsOf)).toEqual([[PRICE, TAX]]);
    });

    it("is waited for a minute from then on when it never answers", async () => {
      cases("1");
      openMany(TESTS);
      await start();
      // Each save is read after the one before it.
      save(TESTS);
      await wait(1000);
      cases("2");
      save(TESTS);
      await wait(60_000);
      expect([last(), runs()]).toEqual([WAITING, []]);
      // The file is read once more before the search.
      await wait(16_000);
      await finish(true, 0, BOTH);
      expect(runs().map(methodsOf)).toEqual([[PRICE, TAX]]);
      expect(last()).toBe(
        "Reran 2 tests affected by PriceWorks, TaxWorks, Cases and 1 more; the callers of Cases were not searched: the language server roslyn is still loading the project; some callers were not searched",
      );
    });

    it("does not hold the run back when a file is saved again and again", async () => {
      cases("1");
      await start();
      serve("starting");
      for (let i = 2; i < 34; i++) {
        cases(`${i}`);
        save(TESTS);
        await wait(3100);
      }
      expect(runs().length).toBeGreaterThan(0);
    });

    it("is not named any longer when nothing had changed", async () => {
      await start();
      serve("starting");
      save();
      await wait();
      expect(last()).toBe(WAITING);
      serve("ready");
      await wait(6000);
      expect([last(), runs()]).toEqual([null, []]);
      // The next save has a minute of its own.
      await wait(120_000);
      serve("busy");
      edit(prices("2"));
      await wait(6000);
      expect([last(), runs()]).toEqual([WAITING, []]);
    });
  });

  it("is waited for when a build makes it load the project again", async () => {
    serve("ready");
    await start();
    useContextKeys.setState({ "build.running": true });
    edit(prices("2"));
    await wait();
    serve("busy");
    useContextKeys.setState({ "build.running": false });
    await wait(10);
    expect([last(), runs()]).toEqual([WAITING, []]);
  });

  it("is named when it answers without the callers because it still loads", async () => {
    ipc.answers = true;
    serve("busy");
    await start();
    edit(prices("2"));
    await wait(66_000);
    expect([last(), runs()]).toEqual([
      "The tests affected by Price were not run; the callers of Price were not searched: the language server roslyn is still loading the project",
      [],
    ]);
  });

  it("is waited for once, not at every save, when it never finishes loading", async () => {
    serve("busy");
    await startWithCases();
    await wait(64_000);
    await finish(true, 0, BOTH);
    for (const body of ["3", "4"]) {
      // Nothing changed: this says nothing about the server.
      save();
      await wait();
      cases(body);
      save(TESTS);
      await wait();
      await finish(true, 0, BOTH);
    }
    expect(runs().map(methodsOf)).toEqual([
      [PRICE, TAX],
      [PRICE, TAX],
      [PRICE, TAX],
    ]);
  });

  it.each([
    ["missing", "install the language server roslyn"],
    ["stopped", "start the language server roslyn"],
    ["crashed", "start the language server roslyn"],
  ] as const)("is not waited for when it is %s, and nothing is kept for it", async (status, hint) => {
    serve(status);
    await startWithCases();
    await wait();
    await finish(true, 0, BOTH);
    expect(last()).toBe(`Reran 2 tests affected by Cases; the callers of Cases were not searched: ${hint}`);
    for (const price of ["2", "3"]) {
      edit(prices(price));
      await wait();
      expect(last()).toBe(`The tests affected by Price were not run; the callers of Price were not searched: ${hint}`);
    }
    serve("ready");
    save();
    await wait(60_000);
    expect(searches).toEqual([1, 1, 1]);
    edit(prices("4"));
    await wait();
    await finish();
    expect(runs().map(methodsOf)).toEqual([[PRICE, TAX], [PRICE]]);
    expect(last()).toBe("Reran 1 test affected by Price");
  });

  it("leaves tests for a member saved after one that many call", async () => {
    const calling = Array.from({ length: 60 }, (_, i): [string, string] => [`C${i}`, "1"]);
    const cart = (wide: string, price: string): FakeFile["methods"] => [
      ["Wide", wide],
      ["Price", price],
      ["Total", "1"],
      ["Pay", "1"],
    ];
    files.set("/p/Callers.cs", { cls: "Callers", methods: calling });
    files.set(CODE, { cls: "Cart", methods: cart("1", "1") });
    ipc.callers = (name) =>
      ({
        "Cart.Wide": calling.map(([method]) => `Callers.${method}`),
        "Cart.Price": ["Cart.Total"],
        "Cart.Total": ["Cart.Pay"],
        "Cart.Pay": [PRICE],
      })[name] ?? [];
    serve("busy");
    await start();
    edit(cart("2", "1"));
    await wait();
    edit(cart("2", "2"));
    await wait();
    serve("ready");
    await wait();
    expect(runs().map(methodsOf)).toEqual([[PRICE]]);
    await finish();
    expect(last()).toBe("Reran 1 test affected by Wide, Price; some callers were not searched");
  });

  it.each([
    ["the option is off", () => setContinuousMode("off")],
    ["the project is closed", () => useProject.setState({ project: null })],
    ["trust is revoked", () => useProject.setState({ project: { root: "/p", trusted: false } as never })],
  ])("is waited for no more once %s", async (_, end) => {
    serve("busy");
    await start();
    edit(prices("2"));
    await wait();
    expect(last()).toBe(WAITING);
    end();
    const reads = docs.length;
    expect(vi.getTimerCount()).toBe(0);
    serve("ready");
    await wait(120_000);
    expect([docs.length, searches, runs(), last()]).toEqual([reads, [], [], null]);
    // On again, the minute starts anew.
    useProject.setState({ project: { root: "/p", trusted: true } as never });
    setContinuousMode("save");
    await wait(10);
    serve("busy");
    edit(prices("3"));
    await wait();
    expect(last()).toBe(WAITING);
  });
});

it("lists the tests of a project that is trusted after they were asked for", async () => {
  useProject.setState({ project: { root: "/p", trusted: false } as never });
  await discover();
  useProject.setState({ project: { root: "/p", trusted: true } as never });
  useRun.setState({ loaded: true, configs: [config()] });
  off = [watchTestRuns(), watchContinuousTests()];
  setContinuousMode("save");
  await wait(10);
  edit(prices("2"));
  await wait();
  expect(runs().map(methodsOf)).toEqual([["CartTests.PriceWorks"]]);
});

describe("pending members", () => {
  it("are searched where they are when the search starts", async () => {
    await start();
    edit(prices("2"));
    await wait(1000);
    edit(prices("2"), { pad: 2 });
    await wait();
    expect(ipc.searched).toEqual([3]);
  });

  it("are dropped when they no longer exist", async () => {
    await start();
    useContextKeys.setState({ "build.running": true });
    edit(prices("2", "2"));
    await wait();
    edit([["Tax", "2"]]);
    await wait();
    useContextKeys.setState({ "build.running": false });
    await wait(10);
    expect(methodsOf(runs()[0]!)).toEqual(["CartTests.TaxWorks"]);
  });

  it.each([
    ["added", false],
    ["changed again", true],
  ])("are kept when they are %s while the files are being read", async (_, known) => {
    const other = "/p/Other.cs";
    listings.set("T/T.csproj", listing("PriceWorks", "NewWorks"));
    files.set("/p/CartTests.cs", {
      cls: "CartTests",
      methods: [
        ["PriceWorks", "0"],
        ["NewWorks", "0"],
      ],
    });
    files.set(other, { cls: "Other", methods: [["Item", "1"]] });
    await start();
    edit(prices("2"));
    save(other);
    if (known) {
      await wait(10);
      edit([...prices("2"), ["New", "0"]]);
      await wait(10);
      // Taken out again, not saved yet.
      files.set(CODE, { cls: "Cart", methods: prices("2"), dirty: true });
    }
    await wait(10);
    let reads = 0;
    let release = () => {};
    // The first read only checks that it parses.
    file(other).onRead = () => (++reads === 2 ? new Promise<void>((r) => (release = r)) : undefined);
    await wait();
    expect(reads).toBe(2);
    edit([...prices("2"), ["New", "1"]]);
    await wait(10);
    release();
    await wait(10);
    expect(methodsOf(runs()[0]!)).toEqual(["CartTests.PriceWorks"]);
    await finish();
    await wait();
    expect(runs().slice(1).map(methodsOf)).toEqual([["CartTests.NewWorks"]]);
  });

  it("says when a saved file cannot be read", async () => {
    await start();
    edit(prices("2"), { unreadable: true });
    await wait();
    expect(last()).toBe("Not run: Cart.cs could not be read");
    expect(runs()).toHaveLength(0);
  });

  it("names few of them, and no code outside members as a member", async () => {
    files.set(CODE, { cls: "Cart", methods: prices("1"), dirty: true });
    await start();
    edit(["A", "B", "C", "D", "Price"].map((n) => [n, "2"]));
    await wait();
    await finish();
    expect(last()).toBe("Reran 1 test affected by A, B, C and 3 more; some callers were not searched");
  });
});

describe("after an unlisted test", () => {
  const tests = "/p/CartTests.cs";
  const withNew = (body: string, pad = 0) => ({
    cls: "CartTests",
    methods: [
      ["PriceWorks", "0"],
      ["TaxWorks", "0"],
      ["NewWorks", body],
    ],
    attribute: "NewWorks",
    pad,
  });
  async function startWithTests() {
    await start();
    _provideOpenEditorPaths(() => [CODE, tests]);
    setContinuousMode("save");
    await wait(10);
  }

  it("does not run again the changes a run did cover", async () => {
    await startWithTests();
    files.set(tests, withNew("1"));
    save(tests);
    edit(prices("2"));
    await wait();
    await finish();
    edit(prices("2", "3"));
    await wait();
    expect(methodsOf(runs()[1]!)).toEqual(["CartTests.TaxWorks"]);
  });

  it("searches where the members stand after listing again", async () => {
    await startWithTests();
    ipc.runDotnetDiscoverTests.mockImplementationOnce(async () => {
      file(CODE).pad = 2;
      return { status: "ok", data: { targetPath: "", error: null, tests: [] } };
    });
    files.set(tests, withNew("1"));
    save(tests);
    edit(prices("2"));
    await wait();
    // Searched once, after the listing: `Price`, now two lines down, then its caller.
    expect(ipc.searched).toEqual([3, 1]);
  });

  it("names the file for a change outside every member", async () => {
    await start();
    edit(prices("1"), { base: " : Item" });
    await wait();
    expect(last()).toBe("No tests reach Cart.cs; some callers were not searched");
  });
});

describe("the run of an automatic rerun", () => {
  it("has a tab of its own and leaves the user's alone", async () => {
    await start();
    const user = (await startRun(config("App/App.csproj", { kind: "shell", isTest: false }), undefined, undefined, {
      prepared: true,
    }))!;
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "finished" as const })) }));
    show.mockClear();
    ipc.runStart.mockClear();
    edit(prices("2"));
    await wait();
    expect(sessions()).toHaveLength(2);
    expect(sessions()[0]!.config.id).toBe(user.config.id);
    expect(useRun.getState().activeSession).toBe(user.id);
    await finish();
    expect(status()).not.toBe("running");
    edit(prices("3"));
    await wait();
    expect(sessions()).toHaveLength(2);
    expect(useRun.getState().activeSession).toBe(user.id);
    expect(status()).toBe("running");
    await finish();
    expect(status()).toBe("passed");
    expect(show).not.toHaveBeenCalled();
  });

  it("writes no run configuration", async () => {
    await start();
    const before = { configs: useRun.getState().configs, temporary: useRun.getState().temporary };
    const stored = JSON.stringify(localStorage);
    edit(prices("2"));
    await wait();
    expect(runs()).toHaveLength(1);
    expect(useRun.getState().configs).toBe(before.configs);
    expect(useRun.getState().temporary).toBe(before.temporary);
    expect(JSON.stringify(localStorage)).toBe(stored);
  });

  it("saves no file and does not start the timer again", async () => {
    await start();
    edit(prices("2"));
    await wait(10);
    files.set(CODE, { cls: "Cart", methods: prices("3"), dirty: true });
    await wait();
    await finish();
    await wait(20_000);
    expect(runs()).toHaveLength(1);
    expect(saveAll).not.toHaveBeenCalled();
    expect(file(CODE).dirty).toBe(true);
    expect(show).not.toHaveBeenCalled();
  });

  it("leaves a run the user starts as it was: it saves", async () => {
    await start();
    files.set(CODE, { cls: "Cart", methods: prices("2"), dirty: true });
    await runUnitTests(methodIds("CartTests.PriceWorks"), "run");
    expect(saveAll).toHaveBeenCalledTimes(1);
    expect(runs()).toHaveLength(1);
    expect(show).toHaveBeenCalled();
  });

  it("waits for a build", async () => {
    await start();
    useContextKeys.setState({ "build.running": true });
    edit(prices("2"));
    await wait();
    expect(runs()).toHaveLength(0);
    useContextKeys.setState({ "build.running": false });
    await wait(10);
    expect(runs()).toHaveLength(1);
  });

  it("runs two reached projects one after the other", async () => {
    await start(config("A/A.csproj"), config("B/B.csproj"));
    edit(prices("2"));
    await wait();
    expect(runs().map((c) => c.params!.project)).toEqual(["A/A.csproj"]);
    await finish();
    expect(runs().map((c) => c.params!.project)).toEqual(["A/A.csproj", "B/B.csproj"]);
    await finish(false);
    expect(last()).toBe("Reran 1 test affected by Price; B was not run: the run ended without results");
  });

  it("launches nothing more, and restores what it marked, once switched off", async () => {
    await start(config("T/T.csproj", { beforeLaunch: [{ kind: "runConfiguration" }] } as never));
    let end = (_ok: boolean) => {};
    // The automatic run's before launch task hangs; the user's own run goes ahead.
    setBeforeLaunchRunner(vi.fn(async () => true).mockImplementationOnce(() => new Promise((r) => (end = r))));
    edit(prices("2"));
    await wait();
    expect(status()).toBe("running");
    await runUnitTests(methodIds("CartTests.TaxWorks"), "run");
    ipc.runStart.mockClear();
    setContinuousMode("off");
    end(true);
    await wait(10);
    expect(ipc.runStart).not.toHaveBeenCalled();
    expect(status()).toBeNull();
    expect(status("TaxWorks")).toBe("running");
  });
});

describe("listing the tests", () => {
  it("lists again when a file of the project is saved, not on other saves", async () => {
    listings.set("T.csproj", { error: "CS1002: ; expected", tests: [] });
    await start(config("T.csproj"));
    edit(prices("2"));
    await wait();
    expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(2);
    expect(last()).toBe(
      "The tests affected by Price were not run; T was not run: it could not be listed: CS1002: ; expected",
    );
    listings.delete("T.csproj");
    edit(prices("3"));
    await wait();
    expect(methodsOf(runs()[0]!)).toEqual(["CartTests.PriceWorks"]);
  });

  it("does not stop listing a project after many failures, once its own files are saved (G)", async () => {
    listings.set("B/B.csproj", { error: "NETSDK1147", tests: [] });
    await start(config("A/A.csproj"), config("B/B.csproj"));
    ipc.runDotnetDiscoverTests.mockClear();
    for (const body of ["2", "3", "4", "5"]) {
      edit(prices(body));
      await wait();
      await finish();
    }
    expect(ipc.runDotnetDiscoverTests).not.toHaveBeenCalled();
    const fix = "/p/B/Fix.cs";
    files.set(fix, { cls: "Fix", methods: [] });
    for (let i = 0; i < 4; i++) {
      save(fix);
      await wait();
    }
    listings.delete("B/B.csproj");
    ipc.runDotnetDiscoverTests.mockClear();
    save(fix);
    await wait();
    expect(ipc.runDotnetDiscoverTests).toHaveBeenCalled();
    expect(useUnitTests.getState().projects.every((x) => !x.error)).toBe(true);
  });

  it("lists again when a file of a project in an attached folder is saved", async () => {
    listings.set("/q/T/T.csproj", { error: "CS1002: ; expected", tests: [] });
    useProject.setState({
      project: { root: "/p", trusted: true, workspace: { projects: ["/p", "/q"] } } as never,
    });
    await start(config("/q/T/T.csproj"));
    ipc.runDotnetDiscoverTests.mockClear();
    const fix = "/q/T/Fix.cs";
    files.set(fix, { cls: "Fix", methods: [] });
    save(fix);
    await wait();
    expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(1);
  });

  it("names the projects whose first listing was stopped, and lists them with the next save in one", async () => {
    useRun.setState({ loaded: true, configs: [config("A/A.csproj"), config("B/B.csproj")] });
    const answer = holdListing();
    const listed = discover();
    stopDiscovery();
    answer();
    await listed;
    off = [watchTestRuns(), watchContinuousTests()];
    setContinuousMode("save");
    await wait(10);
    ipc.runDotnetDiscoverTests.mockClear();
    edit(prices("2"));
    await wait();
    const why = "it could not be listed: listing stopped, refresh to retry";
    expect(last()).toBe(`The tests affected by Price were not run; A was not run: ${why}; B was not run: ${why}`);
    expect(ipc.runDotnetDiscoverTests).not.toHaveBeenCalled();
    const fix = "/p/B/Fix.cs";
    files.set(fix, { cls: "Fix", methods: [] });
    save(fix);
    await wait();
    expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(2);
    edit(prices("3"));
    await wait();
    expect(methodsOf(runs()[0]!)).toEqual(["CartTests.PriceWorks"]);
  });

  describe("when the feature is switched off, or the project or its trust changes", () => {
    const stops: Array<[string, () => void]> = [
      ["off", () => setContinuousMode("off")],
      ["trust", () => useProject.setState({ project: { root: "/p", trusted: false } as never })],
      ["project", () => useProject.setState({ project: { root: "/q", trusted: true } as never })],
    ];
    /** Lists again by itself: a file of a project that could not be listed was saved. */
    async function relist() {
      listings.set("B/B.csproj", { error: "CS1002: ; expected", tests: [] });
      await start(config("A/A.csproj"), config("B/B.csproj"));
      ipc.runDotnetDiscoverTests.mockClear();
      const answer = holdListing();
      const fix = "/p/B/Fix.cs";
      files.set(fix, { cls: "Fix", methods: [] });
      save(fix);
      await wait();
      expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(1);
      return answer;
    }

    it.each(stops)("stops the listing it started (%s)", async (_, stop) => {
      const answer = await relist();
      stop();
      expect(ipc.cancelRequest).toHaveBeenCalledTimes(1);
      expect(useUnitTests.getState().discovering).toBe(false);
      answer();
      await wait(20_000);
      expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(1);
    });

    it.each(stops)("does not stop one the user started (%s)", async (_, stop) => {
      await start(config("A/A.csproj"), config("B/B.csproj"));
      ipc.runDotnetDiscoverTests.mockClear();
      const answer = holdListing();
      const listed = discover(true);
      stop();
      answer();
      await listed;
      expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(2);
      expect(ipc.cancelRequest).not.toHaveBeenCalled();
    });

    it("does not stop a refresh by the user that took the place of its own", async () => {
      const answer = await relist();
      const answerUser = holdListing();
      const listed = discover(true);
      ipc.cancelRequest.mockClear();
      setContinuousMode("off");
      answer();
      answerUser();
      await listed;
      expect(ipc.cancelRequest).not.toHaveBeenCalled();
      expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(3);
    });
  });

  it("lists once more for a test that is not listed, then says to refresh", async () => {
    await start();
    const tests = "/p/CartTests.cs";
    _provideOpenEditorPaths(() => [CODE, tests]);
    setContinuousMode("save");
    await wait(10);
    ipc.runDotnetDiscoverTests.mockClear();
    const source = (body: string) => ({
      cls: "CartTests",
      methods: [
        ["PriceWorks", "0"],
        ["TaxWorks", "0"],
        ["NewWorks", body],
      ],
    });
    // `[Fact]` on the method's line makes it a test.
    const attributed = (body: string) => ({ ...source(body), attribute: "NewWorks" });
    files.set(tests, attributed("1"));
    save(tests);
    await wait();
    expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(1);
    expect(ipc.runDotnetDiscoverTests.mock.calls[0]![2]).toBe(true);
    expect(last()).toMatch(/refresh Unit Tests to run new tests$/);
    files.set(tests, attributed("2"));
    save(tests);
    await wait();
    expect(ipc.runDotnetDiscoverTests).toHaveBeenCalledTimes(1);
  });
});

describe("a member whose key changed between the save and the search", () => {
  it("is found by its name", async () => {
    await start();
    edit(prices("2"));
    await wait(10);
    file(CODE).signatures = true;
    await wait();
    expect(methodsOf(runs()[0]!)).toEqual(["CartTests.PriceWorks"]);
  });

  it("is dropped with a deleted file", async () => {
    await start();
    useContextKeys.setState({ "build.running": true });
    edit(prices("2"));
    await wait();
    file(CODE).gone = true;
    useContextKeys.setState({ "build.running": false });
    await wait(10);
    expect(runs()).toHaveLength(0);
    file(CODE).gone = false;
    edit(prices("2"));
    await wait();
    expect(runs()).toHaveLength(0);
  });

  it("says when a saved file has no outline", async () => {
    await start();
    edit(prices("2"), { noOutline: true });
    await wait();
    expect(last()).toBe("Not run: Cart.cs could not be read");
  });
});

describe("what each project is owed", () => {
  const two = () => start(config("A/A.csproj"), config("B/B.csproj"));
  const ofRun = (i: number) => [runs()[i]!.params!.project, methodsOf(runs()[i]!)];
  const both = ["CartTests.PriceWorks", "CartTests.TaxWorks"];

  it("leaves out a project that could not be listed, for the others' sake", async () => {
    listings.set("B/B.csproj", { error: "NETSDK1147", tests: [] });
    await two();
    edit(prices("2"));
    await wait();
    await finish();
    edit(prices("2", "3"));
    await wait();
    expect(ofRun(1)).toEqual(["A/A.csproj", ["CartTests.TaxWorks"]]);
    await finish();
    expect(last()).toBe("Reran 1 test affected by Tax; B was not run: it could not be listed: NETSDK1147");
  });

  it("skips a project after three runs without results, until a refresh or a save in it", async () => {
    await two();
    edit(prices("2"));
    await wait();
    await finish();
    await finish(false);
    for (const tax of ["3", "4"]) {
      edit(prices("2", tax));
      await wait();
      expect(runs().at(-1)!.params!.project).toBe("A/A.csproj");
      await finish(true, 0, ["TaxWorks"]);
      expect(runs().at(-1)!.params!.project).toBe("B/B.csproj");
      await finish(false);
    }
    expect(last()).toBe("Reran 1 test affected by Tax, Price; B was not run: it needs a build or a refresh");
    ipc.runStart.mockClear();
    edit(prices("2", "5"));
    await wait();
    await finish(true, 0, ["TaxWorks"]);
    expect(runs().map((c) => c.params!.project)).toEqual(["A/A.csproj"]);
    expect(last()).toContain("B was not run: it needs a build or a refresh");

    await discover();
    ipc.runStart.mockClear();
    save();
    await wait();
    expect(ofRun(0)).toEqual(["B/B.csproj", both]);
    await finish(false);
    await wait(20_000);
    expect(runs()).toHaveLength(1);
  });

  it("tries a skipped project again when a file in its folder is saved", async () => {
    await start(config("B/B.csproj"));
    edit(prices("2"));
    await wait();
    await finish(false);
    for (let i = 0; i < 2; i++) {
      save();
      await wait();
      await finish(false);
    }
    save();
    await wait();
    expect(runs()).toHaveLength(3);
    expect(last()).toBe("The tests affected by Price were not run; B was not run: it needs a build or a refresh");
    const fix = "/p/B/Fix.cs";
    files.set(fix, { cls: "Fix", methods: [] });
    save(fix);
    await wait();
    expect(ofRun(3)).toEqual(["B/B.csproj", ["CartTests.PriceWorks"]]);
  });

  // On Windows the running application holds the files that the build of a test run replaces.
  it.each(["run", "debug"])("tries a skipped project again once a .NET application ends (%s)", async (kind) => {
    const app = { id: "app", config: { kind: "dotnet" } };
    const application = (running: boolean) => {
      if (kind === "debug")
        useDebugRunSessions.setState({
          serviceSessions: [{ ...app, status: running ? "running" : "terminated" }] as never,
        });
      else
        useRun.setState((s) => ({
          sessions: [
            ...s.sessions.filter((x) => x.id !== app.id),
            { ...app, status: running ? "running" : "finished" } as never,
          ],
        }));
    };
    await start(config("B/B.csproj"));
    application(true);
    edit(prices("2"));
    await wait();
    await finish(false);
    for (let i = 0; i < 3; i++) {
      save();
      await wait();
      await finish(false);
    }
    // It runs on: the tests do not wait for it, and the project stays skipped.
    expect(runs()).toHaveLength(3);
    expect(last()).toContain("B was not run: it needs a build or a refresh");

    application(false);
    await wait();
    expect(runs()).toHaveLength(3);
    save();
    await wait();
    expect(ofRun(3)).toEqual(["B/B.csproj", ["CartTests.PriceWorks"]]);
    useDebugRunSessions.setState({ serviceSessions: [] });
  });

  it("tries a skipped project again after a refresh by the user during its own listing", async () => {
    listings.set("A/A.csproj", { error: "CS1002: ; expected", tests: [] });
    await two();
    edit(prices("2"));
    await wait();
    await finish(false);
    for (let i = 0; i < 2; i++) {
      save();
      await wait();
      await finish(false);
    }
    save();
    await wait();
    expect(runs()).toHaveLength(3);

    const answer = holdListing();
    const fix = "/p/A/Fix.cs";
    files.set(fix, { cls: "Fix", methods: [] });
    save(fix);
    await wait();
    const listed = discover(true);
    answer();
    await listed;
    await wait(10);
    save();
    await wait();
    expect(ofRun(3)).toEqual(["B/B.csproj", ["CartTests.PriceWorks"]]);
  });

  it("does not count the user's Stop", async () => {
    await start();
    edit(prices("2"));
    await wait();
    for (let i = 0; i < 4; i++) {
      useRun.setState((s) => ({
        sessions: s.sessions.map((x) => ({ ...x, status: "finished" as const, stopped: true })),
      }));
      await wait(10);
      save();
      await wait();
    }
    expect(runs()).toHaveLength(5);
  });

  it("drops ids that are no longer in the tree", async () => {
    await start();
    edit(prices("2"));
    await wait();
    await finish(false);
    listings.set("T/T.csproj", listing("TaxWorks"));
    await discover();
    save();
    await wait();
    expect(runs()).toHaveLength(1);
  });
});

describe("one search per save", () => {
  it("searches all changed members with one call (F)", async () => {
    const names = Array.from({ length: 60 }, (_, i): [string, string] => [`M${i}`, "1"]);
    files.set(CODE, { cls: "Cart", methods: names });
    await start();
    edit(names.map(([n]) => [n, "2"]));
    await wait();
    expect(searches).toEqual([60]);
  });

  it("searches nothing twice after a failed build", async () => {
    await start();
    edit(prices("2"));
    await wait();
    await finish(false);
    save();
    await wait();
    expect(searches).toEqual([1]);
    expect(methodsOf(runs()[1]!)).toEqual(["CartTests.PriceWorks"]);
  });
});

describe("a run cut short", () => {
  it("is not a rerun of what has no result: no green, and it stays owed", async () => {
    await start();
    useUnitTests.getState().results.get(methodIds("CartTests.TaxWorks")[0]!)!.own = "passed";
    edit(prices("2", "2"));
    await wait();
    await finish(true, 1);
    expect(last()).toBe("Reran 1 test affected by Price, Tax; T did not complete: 1 of 2 tests finished");
    expect(status()).toBe("passed");
    expect(status("TaxWorks")).toBeNull();
    save();
    await wait();
    expect(methodsOf(runs()[1]!)).toEqual(["CartTests.TaxWorks"]);
  });

  const running = () => runtime(sessions().find((s) => s.status === "running")!.id)!.tests!;
  /** Ends the run with results for these cases of `PriceWorks`. */
  async function finishCases(exitCode: number, cases: Record<string, "passed" | "failed">) {
    for (const [name, own] of Object.entries(cases))
      running().node(["T.dll", "CartTests", "PriceWorks", name]).own = own;
    await finish(false, exitCode);
  }
  const caseStatus = (name: string) =>
    useUnitTests.getState().results.get(`${methodIds("CartTests.PriceWorks")[0]!}\u0000${name}`)!.own;
  /** `PriceWorks` is a theory with two cases, and a change that reaches it was saved. */
  async function theory(second: "passed" | "failed" = "passed") {
    await start();
    await runUnitTests(methodIds("CartTests.PriceWorks"), "run");
    await finishCases(second === "passed" ? 0 : 1, { "(1)": "passed", "(2)": second });
    edit(prices("2"));
    await wait();
    ipc.runStart.mockClear();
  }

  it("is not cut short because a theory case no longer exists (D)", async () => {
    await theory();
    await finishCases(1, { "(1)": "failed" });
    expect(last()).toBe("Reran 1 test affected by Price");
    // Not reported by a run that failed: no earlier green.
    expect(caseStatus("(2)")).toBeNull();
    save();
    await wait();
    expect(runs()).toHaveLength(0);
  });

  it("is cut short when a theory case has no result and no test failed", async () => {
    await theory();
    await finishCases(1, { "(1)": "passed" });
    expect(last()).toBe("The tests affected by Price were not run; T did not complete: 0 of 1 tests finished");
    expect(caseStatus("(1)")).toBe("passed");
    expect(caseStatus("(2)")).toBeNull();
    save();
    await wait();
    expect(runs().map(methodsOf)).toEqual([["CartTests.PriceWorks"]]);
    await finishCases(0, { "(1)": "passed", "(2)": "passed" });
    expect(last()).toBe("Reran 1 test affected by Price");
    save();
    await wait();
    expect(runs()).toHaveLength(1);
  });

  it("says so when all have a result and no test explains the exit code", async () => {
    await theory();
    await finishCases(1, { "(1)": "passed", "(2)": "passed" });
    expect(last()).toBe(
      "Reran 1 test affected by Price; T did not complete: the run failed, but none of its tests did",
    );
    save();
    await wait();
    expect(runs()).toHaveLength(0);
  });

  it("owes a theory that a stop cut short", async () => {
    await theory();
    running().node(["T.dll", "CartTests", "PriceWorks", "(1)"]).own = "passed";
    useRun.setState((s) => ({
      sessions: s.sessions.map((x) => ({ ...x, status: "finished" as const, stopped: true, exitCode: null })),
    }));
    await wait(10);
    expect(last()).toBe("The tests affected by Price were not run; T was not run: the run was stopped");
    expect(caseStatus("(2)")).toBeNull();
    save();
    await wait();
    expect(runs().map(methodsOf)).toEqual([["CartTests.PriceWorks"]]);
  });

  it("skips the project after three runs that a theory case cut short", async () => {
    await theory();
    for (let i = 0; i < 5; i++) {
      // The case `(2)` crashes the host each time.
      if (sessions().some((s) => s.status === "running")) await finishCases(1, { "(1)": "passed" });
      save();
      await wait();
    }
    // Three with the one of `theory`, for six saves.
    expect(runs()).toHaveLength(2);
    expect(last()).toBe("The tests affected by Price were not run; T was not run: it needs a build or a refresh");
  });

  it.each([
    ["did not build", false],
    ["was stopped", true],
  ])("gives back the earlier statuses when a run %s before any result", async (_, stopped) => {
    await theory("failed");
    expect([caseStatus("(1)"), caseStatus("(2)")]).toEqual(["running", "running"]);
    useRun.setState((s) => ({
      sessions: s.sessions.map((x) =>
        x.status === "running" ? { ...x, status: "finished" as const, stopped, exitCode: 1 } : x,
      ),
    }));
    await wait(10);
    expect([caseStatus("(1)"), caseStatus("(2)")]).toEqual(["passed", "failed"]);
    save();
    await wait();
    expect(runs().map(methodsOf)).toEqual([["CartTests.PriceWorks"]]);
  });

  it("clears the status of what a run with some results left out", async () => {
    await theory("failed");
    await finishCases(1, { "(1)": "passed" });
    expect([caseStatus("(1)"), caseStatus("(2)")]).toEqual(["passed", null]);
  });

  it("changes nothing in a run the user started: what it left out keeps its status", async () => {
    await theory();
    await finishCases(0, { "(1)": "passed", "(2)": "passed" });
    await runUnitTests(methodIds("CartTests.PriceWorks"), "run");
    await finishCases(1, { "(1)": "passed" });
    expect([caseStatus("(1)"), caseStatus("(2)")]).toEqual(["passed", "passed"]);
  });

  it("counts as done with exit code 0, even without results", async () => {
    await start();
    edit(prices("2"));
    await wait();
    await finish(false, 0);
    edit(prices("2", "3"));
    await wait();
    expect(methodsOf(runs()[1]!)).toEqual(["CartTests.TaxWorks"]);
  });
});

describe("what is no longer kept or listed", () => {
  it("does not call a file without types unreadable (E)", async () => {
    await start();
    const usings = "/p/GlobalUsings.cs";
    files.set(usings, { cls: "", methods: [], noOutline: true, text: "global using System;\n// the class\n" });
    save(usings);
    edit(prices("2"));
    await wait();
    await finish();
    expect(last()).toBe("Reran 1 test affected by Price");
  });

  it("names a file that has only top-level statements, once they change", async () => {
    const program = "/p/Program.cs";
    const source = (n: number): FakeFile => ({
      cls: "",
      methods: [],
      noOutline: true,
      text: `using System;\nConsole.WriteLine(${n});\n`,
    });
    files.set(program, source(1));
    await start();
    _provideOpenEditorPaths(() => [CODE, program]);
    setContinuousMode("save");
    await wait(10);
    save(program);
    await wait();
    expect(last()).toBeNull();
    files.set(program, source(2));
    save(program);
    await wait();
    expect(last()).toBe("No tests reach Program.cs; some callers were not searched");
  });

  it.each([
    ["/p/Program.cs", "Type t = typeof(int);\n", "No tests reach Program.cs; some callers were not searched"],
    ["/p/Cart.vb", "Public Class Cart\nEnd Class\n", "Not run: Cart.vb could not be read"],
  ])("tells whether %s declares a type as its language writes it", async (path, text, line) => {
    await start();
    files.set(path, { cls: "", methods: [], noOutline: true, text });
    save(path);
    await wait();
    expect(last()).toBe(line);
  });

  it("names the unread file alone when nothing else is waiting", async () => {
    listings.set("B/B.csproj", { error: "NETSDK1147", tests: [] });
    await start(config("B/B.csproj"));
    edit(prices("2"), { unreadable: true });
    await wait();
    expect(last()).toBe("Not run: Cart.cs could not be read");
  });

  it("drops a change that reaches no test, even if the search was incomplete", async () => {
    await start();
    edit(prices("1"), { base: " : Item" });
    await wait();
    edit(prices("2"), { base: " : Item" });
    await wait();
    await finish();
    expect(last()).toBe("Reran 1 test affected by Price");
  });

  it("does not list an empty test project on every save", async () => {
    listings.set("B/B.csproj", { error: null, tests: [] });
    await start(config("A/A.csproj"), config("B/B.csproj"));
    ipc.runDotnetDiscoverTests.mockClear();
    edit(prices("2"));
    await wait();
    expect(ipc.runDotnetDiscoverTests).not.toHaveBeenCalled();
  });
});

describe("tabs and configurations", () => {
  it("updates the tree from a second run in the same tab", async () => {
    await start();
    const ids = methodIds("CartTests.PriceWorks");
    await runUnitTests(ids, "run");
    await finish();
    expect(status()).toBe("passed");
    const [tab] = sessions();
    await vi.advanceTimersByTimeAsync(10);
    await startRun(tab!.config, tab!.id);
    runtime(tab!.id)!.tests!.node(["T.dll", "CartTests", "PriceWorks"]).own = "failed";
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, status: "finished" as const })) }));
    expect(status()).toBe("failed");
  });

  it("opens another tab when the automatic one was pinned", async () => {
    await start();
    edit(prices("2"));
    await wait();
    await finish();
    useRun.setState((s) => ({ sessions: s.sessions.map((x) => ({ ...x, pinned: true })) }));
    edit(prices("3"));
    await wait();
    expect(sessions()).toHaveLength(2);
  });

  it("does not use the copy the user saved of a test configuration", async () => {
    await start();
    await runUnitTests(methodIds("CartTests.PriceWorks"), "run");
    await finish();
    const copy = { ...runs()[0]!, detected: false, beforeLaunch: [{ kind: "dotnetBuild" }] } as RunConfig;
    useRun.setState((s) => ({ configs: [...s.configs.filter((c) => c.id !== copy.id), copy], temporary: [] }) as never);
    const build = vi.fn(async () => true);
    setBeforeLaunchRunner(build);
    ipc.runStart.mockClear();
    edit(prices("2"));
    await wait();
    expect(runs()).toHaveLength(1);
    expect(build).not.toHaveBeenCalled();
  });
});
