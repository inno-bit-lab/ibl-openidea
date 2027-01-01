import { beforeEach, describe, expect, it, vi } from "vitest";
import { IpcError, type Location, type OutlineItem, type References, type ServerInfo } from "@/platform/ipc";

/** Documents: path → text and outline. */
const files = new Map<string, { text: string; outline: OutlineItem[] }>();
/** Reference results by `<path>:<line>`; no entry is no usage. */
const refs = new Map<string, Location[] | "fail" | "indexing" | "noServer">();
/** The language servers of every document but `/p/Other.cs`. */
let servers: ServerInfo[] = [];
/** Discovered tests: qualified name → node ids, one per project. */
const tests = new Map<string, string[]>();
const docs: string[] = [];
/** What was asked of the host, in order. */
const requests: string[] = [];
let onRequest = () => {};
const request = (what: string) => {
  requests.push(what);
  onRequest();
};
const server = (id: number, name: string, status: ServerInfo["status"]) => ({ id, name, status }) as ServerInfo;
const tree = vi.hoisted(() => ({ results: null as null | import("./testing").TestResults }));

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  call: <T>(p: Promise<T>) => p,
  nextRequestId: () => 1,
  commands: {
    docSnapshot: async (doc: number) => {
      request("snapshot");
      return { text: files.get(docs[doc]!)!.text };
    },
    docOutline: async (doc: number) => {
      request("outline");
      return files.get(docs[doc]!)!.outline;
    },
    lspReferences: async (_request: number, doc: number, pos: { line: number }): Promise<References> => {
      request("references");
      const found = refs.get(`${docs[doc]}:${pos.line}`) ?? [];
      if (found === "fail") throw new Error("timed out");
      if (found === "noServer") throw new IpcError({ kind: "unavailable", message: "no server", data: null });
      return found === "indexing" ? { locations: [], incomplete: "indexing" } : { locations: found, incomplete: null };
    },
    lspDocumentServers: async (doc: number) => {
      request("servers");
      return docs[doc] === "/p/Other.cs" ? [] : servers.map((s) => s.id);
    },
    lspServers: async () => {
      request("servers");
      return [server(99, "taplo", "busy"), ...servers];
    },
  },
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Channel: class {},
}));
vi.mock("@/editor/lsp/files", () => ({
  withDocument: async <T>(path: string, fn: (doc: number) => Promise<T>) => {
    request("open");
    if (!files.has(path)) throw new Error(`cannot open ${path}`);
    const at = docs.push(path) - 1;
    await Promise.resolve();
    return fn(at);
  },
}));
/** The names of the discovered method nodes, by node id, and what the tree walk asked for. */
const methodNames = new Map<string, string>();
const asked = { methodIds: 0, visited: 0 };
vi.mock("./unitTests", () => ({
  methodIds: (qualified: string) => {
    asked.methodIds++;
    return tests.get(qualified) ?? [];
  },
  selection: ([id]: string[]) => {
    const names: string[] = [];
    const visit = (node: { id: string; children: unknown[] }) => {
      asked.visited++;
      const name = methodNames.get(node.id);
      if (name) names.push(name);
      else (node.children as (typeof node)[]).forEach(visit);
    };
    visit(tree.results!.get(id!)!);
    return new Map(names.length ? [[{}, names]] : []);
  },
  useUnitTests: { getState: () => ({ results: tree.results }) },
}));

const { TestResults } = await import("./testing");
const { affectedTests, changedMembers, loadingServer, membersOf } = await import("./affectedTests");

const range = (from: number, col: number, to: number, end: number) => ({
  start: { line: from, col },
  end: { line: to, col: end },
});

/** An outline item of `text`: it starts on line `from`, where its name stands, and ends on line `to`. */
function item(
  text: string,
  name: string,
  kind: OutlineItem["kind"],
  from: number,
  to = from,
  children: OutlineItem[] = [],
): OutlineItem {
  const lines = text.split("\n");
  const id = name.replace(/\(.*$/, "");
  const col = lines[from]!.indexOf(id);
  return {
    name,
    detail: null,
    kind,
    range: range(from, 0, to, lines[to]!.length),
    selection_range: range(from, col, from, col + id.length),
    children,
  };
}

const at = (path: string, line: number): Location => ({ path, range: range(line, 8, line, 12) });

const GREETER = [
  "namespace Shop;",
  "class Greeter",
  "{",
  "    public string Greet(string n)",
  "    {",
  '        return "Hi " + n;',
  "    }",
  "    public int Count => 1;",
  "}",
].join("\n");
// The server lists the file-scoped namespace beside the types, not around them.
const greeterOutline = [
  item(GREETER, "Shop", "namespace", 0),
  item(GREETER, "Greeter", "class", 1, 8, [
    item(GREETER, "Greet(string n)", "method", 3, 6),
    item(GREETER, "Count", "property", 7),
  ]),
];

const member = (path: string, name: string) => {
  const { text, outline } = files.get(path)!;
  return { path, member: [...membersOf(text, outline).values()].find((m) => m.name === name)! };
};

/** The qualified names of the members, without the entry for the code outside them. */
const named = (members: ReturnType<typeof membersOf>) =>
  [...members.values()].filter((m) => !m.outside).map((m) => m.qualified);

beforeEach(() => {
  files.clear();
  refs.clear();
  tests.clear();
  methodNames.clear();
  asked.methodIds = 0;
  asked.visited = 0;
  docs.length = 0;
  requests.length = 0;
  onRequest = () => {};
  servers = [];
  tree.results = new TestResults();
  files.set("/p/Greeter.cs", { text: GREETER, outline: greeterOutline });
});

describe("changed members", () => {
  it("keys members by container and signature, and sees only edited ones", () => {
    const before = membersOf(GREETER, greeterOutline);
    // The last one is the code outside every member.
    expect([...before.keys()]).toEqual(["Greeter.Greet(string n)()", "Greeter.Count()", ""]);
    expect([...before.values()].map((m) => m.name)).toEqual(["Greet", "Count", "Greeter"]);
    const edited = GREETER.replace('"Hi "', '"Hello, "');
    expect(changedMembers(before, membersOf(edited, greeterOutline)).map((m) => m.name)).toEqual(["Greet"]);
    // Trailing spaces are not a change.
    expect(changedMembers(before, membersOf(GREETER.replace("n;", "n;   "), greeterOutline))).toEqual([]);
  });

  it("names a test method as discovery does, with the namespace the outline leaves out", () => {
    const text = [
      "namespace Shop.Tests;",
      "public class CartTests",
      "{",
      "    public class Discounts",
      "    {",
      "        [Fact]",
      "        public void Takes() { }",
      "    }",
      "}",
    ].join("\n");
    const members = membersOf(text, [
      item(text, "CartTests", "class", 1, 8, [
        item(text, "Discounts", "class", 3, 7, [item(text, "Takes()", "method", 6)]),
      ]),
    ]);
    expect(named(members)).toEqual(["Shop.Tests.CartTests.Discounts.Takes"]);
  });

  it("keeps the file-scoped namespace for a test the source scan does not know", () => {
    const text = "namespace Shop.Tests;\nclass CartTests {\n    [Scenario] void Pays() { }\n}";
    const members = membersOf(text, [item(text, "CartTests", "class", 1, 3, [item(text, "Pays", "method", 2)])]);
    expect(named(members)).toEqual(["Shop.Tests.CartTests.Pays"]);
  });

  it("names other members by the outline's containers, without signatures and type arguments", () => {
    const text = "namespace Shop {\n class Repo<T> {\n  void Add(T item) { }\n }\n}";
    const members = membersOf(text, [
      item(text, "Shop", "namespace", 0, 4, [
        item(text, "Repo<T>", "class", 1, 3, [item(text, "Add(T item)", "method", 2)]),
      ]),
    ]);
    expect(named(members)).toEqual(["Shop.Repo.Add"]);
  });
});

describe("affected tests", () => {
  const HELPER = "/p/Welcome.cs";
  const TESTS = "/p/GreeterTests.cs";

  beforeEach(() => {
    const helper = 'namespace Shop;\nclass Welcome {\n    public string Say() => new Greeter().Greet("x");\n}';
    files.set(HELPER, {
      text: helper,
      outline: [item(helper, "Welcome", "class", 1, 3, [item(helper, "Say", "method", 2)])],
    });
    const suite = [
      "namespace Shop.Tests;",
      "class GreeterTests",
      "{",
      "    [Fact]",
      "    void Greets() { }",
      "    [Fact]",
      "    void Welcomes() { }",
      "}",
    ].join("\n");
    files.set(TESTS, {
      text: suite,
      outline: [
        item(suite, "GreeterTests", "class", 1, 7, [
          item(suite, "Greets", "method", 4),
          item(suite, "Welcomes", "method", 6),
        ]),
      ],
    });
    tests.set("Shop.Tests.GreeterTests.Greets", ["A/Greets", "B/Greets"]);
    tests.set("Shop.Tests.GreeterTests.Welcomes", ["A/Welcomes"]);
  });

  it("runs the tests that call a changed method, directly or through another method", async () => {
    refs.set("/p/Greeter.cs:3", [at(TESTS, 4), at(HELPER, 2)]);
    refs.set(`${HELPER}:2`, [at(TESTS, 6), at(TESTS, 4)]);
    expect(await affectedTests([member("/p/Greeter.cs", "Greet")])).toEqual({
      ids: ["A/Greets", "B/Greets", "A/Welcomes"],
      incomplete: false,
    });
  });

  it("runs an edited test itself", async () => {
    expect(await affectedTests([member(TESTS, "Welcomes")])).toEqual({ ids: ["A/Welcomes"], incomplete: false });
  });

  it("finds nothing for a member no test reaches", async () => {
    expect(await affectedTests([member("/p/Greeter.cs", "Count")])).toEqual({ ids: [], incomplete: false });
  });

  it("reports a search the server did not finish, or could not do", async () => {
    for (const answer of ["indexing", "fail"] as const) {
      refs.set("/p/Greeter.cs:3", answer);
      // oxlint-disable-next-line no-await-in-loop -- each answer in turn
      expect(await affectedTests([member("/p/Greeter.cs", "Greet")])).toEqual({ ids: [], incomplete: true });
    }
    // A caller's file that cannot be read.
    refs.set("/p/Greeter.cs:3", [at("/p/Gone.cs", 2)]);
    expect(await affectedTests([member("/p/Greeter.cs", "Greet")])).toEqual({ ids: [], incomplete: true });
  });

  it.each([
    ["the one that is missing", [server(1, "roslyn", "missing"), server(2, "csharp-ls", "missing")], 0],
    ["the one that is loading", [server(1, "roslyn", "missing"), server(2, "csharp-ls", "busy")], 1],
    ["none", [], null],
  ])("names %s when no language server can search for the callers", async (_, attached, expected) => {
    servers = attached;
    refs.set("/p/Greeter.cs:3", "noServer");
    const greet = member("/p/Greeter.cs", "Greet");
    expect(await affectedTests([greet, member(TESTS, "Welcomes")])).toEqual({
      ids: ["A/Welcomes"],
      incomplete: false,
      unsearched: [{ ...greet, server: expected === null ? null : attached[expected] }],
    });
  });

  it("is only incomplete when the server got ready after it gave no answer", async () => {
    servers = [server(1, "roslyn", "ready")];
    refs.set("/p/Greeter.cs:3", "noServer");
    expect(await affectedTests([member("/p/Greeter.cs", "Greet")])).toEqual({ ids: [], incomplete: true });
  });

  it("finds the server that is loading among those of the files", async () => {
    servers = [server(1, "roslyn", "ready")];
    files.set("/p/Other.cs", files.get("/p/Greeter.cs")!);
    expect(await loadingServer(["/p/Greeter.cs"])).toBeUndefined();
    servers = [server(1, "roslyn", "starting")];
    expect(await loadingServer(["/p/Other.cs"])).toBeUndefined();
    expect(await loadingServer(["/p/Gone.cs", "/p/Other.cs", "/p/Greeter.cs"])).toBe(servers[0]);
  });

  /** `Price() <- Total() <- Checkout() <- Pay() <- Pays()`, each on its own line; `test` is the one that is a test. */
  const chain = (test: string) => {
    const names = ["Price", "Total", "Checkout", "Pay", "Pays"];
    const text = ["class Cart {", ...names.map((n) => `  void ${n}() { }`), "}"].join("\n");
    files.set("/p/Cart.cs", {
      text,
      outline: [
        item(
          text,
          "Cart",
          "class",
          0,
          6,
          names.map((n, i) => item(text, n, "method", i + 1)),
        ),
      ],
    });
    for (let line = 1; line < names.length; line++) refs.set(`/p/Cart.cs:${line}`, [at("/p/Cart.cs", line + 1)]);
    tests.set(`Cart.${test}`, [test]);
    return member("/p/Cart.cs", "Price");
  };

  it("follows callers up to three calls", async () => {
    expect(await affectedTests([chain("Pay")])).toEqual({ ids: ["Pay"], incomplete: false });
  });

  it("follows callers up to three calls and reports a search that ran out", async () => {
    expect(await affectedTests([chain("Pays")])).toEqual({ ids: [], incomplete: true });
  });

  it("takes the shortest way to a member that several chains reach", async () => {
    const price = chain("Pays");
    // `Price` is also called by `Pay` itself, so `Pays` is two calls away.
    refs.set("/p/Cart.cs:1", [at("/p/Cart.cs", 2), at("/p/Cart.cs", 4)]);
    expect((await affectedTests([price])).ids).toEqual(["Pays"]);
  });

  it("takes the shortest way also from a change that many call, followed after the others", async () => {
    const price = chain("Pays");
    // `Price` leads to `Pay` in three calls, too many to go on; `Greet` is called by it.
    refs.set("/p/Greeter.cs:3", [at("/p/Cart.cs", 4), ...Array.from({ length: 41 }, () => at(TESTS, 4))]);
    const { ids } = await affectedTests([price, member("/p/Greeter.cs", "Greet")]);
    expect(ids).toEqual(["A/Greets", "B/Greets", "Pays"]);
  });

  it("stops after forty searches and says so", async () => {
    const names = Array.from({ length: 41 }, (_, i) => `M${i}`);
    const text = ["class Many {", ...names.map((n) => `  void ${n}() { }`), "}"].join("\n");
    files.set("/p/Many.cs", {
      text,
      outline: [
        item(
          text,
          "Many",
          "class",
          0,
          42,
          names.map((n, i) => item(text, n, "method", i + 1)),
        ),
      ],
    });
    const changes = names.map((n) => member("/p/Many.cs", n));
    expect((await affectedTests(changes.slice(0, 40))).incomplete).toBe(false);
    expect((await affectedTests(changes)).incomplete).toBe(true);
  });

  /** `count` files with a test each, all calling `Greet`. */
  const manyTests = (count: number) => {
    const paths = Array.from({ length: count }, (_, i) => `/p/T${i}.cs`);
    for (const [i, path] of paths.entries()) {
      const text = `class T${i} {\n  void Works() { }\n}`;
      files.set(path, { text, outline: [item(text, `T${i}`, "class", 0, 2, [item(text, "Works", "method", 1)])] });
      tests.set(`T${i}.Works`, [`T${i}`]);
    }
    refs.set(
      "/p/Greeter.cs:3",
      paths.map((path) => at(path, 1)),
    );
    return member("/p/Greeter.cs", "Greet");
  };

  it("opens at most two hundred files for one search and says so", async () => {
    // The changed file counts too.
    const all = await affectedTests([manyTests(199)]);
    expect([all.ids.length, all.incomplete]).toEqual([199, false]);
    docs.length = 0;
    const some = await affectedTests([manyTests(200)]);
    expect([some.ids.length, some.incomplete]).toEqual([199, true]);
    expect(new Set(docs).size).toBe(200);
  });

  it("asks for nothing more once it is not wanted", async () => {
    // `Say` is called by nothing, and is searched as well.
    refs.set("/p/Greeter.cs:3", [at(HELPER, 2), at(TESTS, 4)]);
    const read = ["snapshot", "outline"];
    const all = ["open", "references", "open", "open", ...read, ...read, "open", "references"];
    for (const until of [0, 1, 2, 3, 4, 8, 9]) {
      let wanted = until > 0;
      requests.length = 0;
      onRequest = () => (wanted &&= requests.length < until);
      // oxlint-disable-next-line no-await-in-loop -- they share the log of requests
      await affectedTests([member("/p/Greeter.cs", "Greet")], () => wanted);
      expect(requests).toEqual(all.slice(0, until));
    }
    requests.length = 0;
    onRequest = () => {};
    await affectedTests([member("/p/Greeter.cs", "Greet")], () => true);
    expect(requests).toEqual(all);
  });
});

/** A file of one class, one member per line from line 2 on; `members` are `[name, source, kind]`. */
function classFile(path: string, header: string, members: [string, string, OutlineItem["kind"]?][]) {
  const text = ["namespace Shop.Tests;", `${header} {`, ...members.map((m) => `  ${m[1]}`), "}"].join("\n");
  const name = /class (\w+)/.exec(header)![1]!;
  const items = members.map(([n, , kind], i) => item(text, n, kind ?? "method", i + 2));
  files.set(path, { text, outline: [item(text, name, "class", 1, members.length + 2, items)] });
}

/** Lists a test as discovery does, under its project's node; returns the node id. */
function discovered(cls: string, method: string, project = "P") {
  const dot = cls.lastIndexOf(".");
  const id = tree.results!.node([project, cls.slice(0, dot), cls.slice(dot + 1), method]).id;
  tests.set(`${cls}.${method}`, [...(tests.get(`${cls}.${method}`) ?? []), id]);
  methodNames.set(id, `${cls}.${method}`);
  return id;
}

const changed = (path: string, name: string) => affectedTests([member(path, name)]);

describe("members the test framework calls", () => {
  const FILE = "/p/CartTests.cs";
  const cartTests = (header = "public class CartTests") =>
    classFile(FILE, header, [
      ["CartTests", "public CartTests() { }", "constructor"],
      ["_cart", "private Cart _cart = new();", "field"],
      ["Data", "public static int Data => 1;", "property"],
      ["Prepare", "[SetUp] public void Prepare() { }"],
      ["Wipe", "[TestCleanup] public void Wipe() { }"],
      ["Dispose", "public void Dispose() { }"],
      ["InitializeAsync", "public Task InitializeAsync() => null;"],
      ["Sums", "[Fact] public void Sums() { }"],
    ]);

  const FRAMEWORK = ["CartTests", "_cart", "Data", "Prepare", "Wipe", "Dispose", "InitializeAsync"];

  it.each(FRAMEWORK)("runs the tests of the class, and no stranger's, when %s changes", async (name) => {
    cartTests();
    const id = discovered("Shop.Tests.CartTests", "Sums");
    discovered("Shop.Tests.OtherTests", "Sums");
    discovered("Shop.Tests.OtherTests", "Adds");
    expect(await changed(FILE, name)).toEqual({ ids: [id], incomplete: false });
  });

  it.each(FRAMEWORK)("guesses the derived classes of an abstract base when %s changes", async (name) => {
    cartTests("public abstract class CartTests");
    const ids = [discovered("Shop.Tests.SqlCartTests", "Sums"), discovered("Shop.Tests.SqlCartTests", "Saves")];
    discovered("Shop.Tests.OtherTests", "Adds");
    expect(await changed(FILE, name)).toEqual({ ids, incomplete: true });
  });

  it("does not guess for a concrete class with nothing discovered", async () => {
    cartTests();
    discovered("Shop.Tests.SqlCartTests", "Sums");
    expect(await changed(FILE, "CartTests")).toEqual({ ids: [], incomplete: true });
  });

  it("runs no stranger's test for a new class that only shares method names", async () => {
    classFile(FILE, "public class CartTests", [
      ["CartTests", "public CartTests() { }", "constructor"],
      ["Test1", "[Fact] public void Test1() { }"],
    ]);
    for (let i = 0; i < 20; i++) for (const m of ["Test1", "A", "B", "C"]) discovered(`Shop.Tests.Other${i}`, m);
    expect(await changed(FILE, "CartTests")).toEqual({ ids: [], incomplete: true });
  });

  it("keeps a test whose name has a plus, as F# allows", async () => {
    classFile(FILE, "public class CartTests", [["CartTests", "public CartTests() { }", "constructor"]]);
    const id = discovered("Shop.Tests.CartTests", "adds 1+1");
    expect(await changed(FILE, "CartTests")).toEqual({ ids: [id], incomplete: false });
  });

  it("is not complete while the class has a test that is not discovered yet", async () => {
    classFile(FILE, "public class CartTests", [
      ["CartTests", "public CartTests() { }", "constructor"],
      ["Sums", "[Fact] public void Sums() { }"],
      ["Totals", "[Fact] public void Totals() { }"],
    ]);
    const id = discovered("Shop.Tests.CartTests", "Sums");
    expect(await changed(FILE, "CartTests")).toEqual({ ids: [id], incomplete: true });
  });

  it("asks once per subtree for the method nodes of a large tree", async () => {
    cartTests();
    for (let i = 0; i < 20_000; i++) discovered(`Shop.Tests.Suite${i % 2000}`, `Test${i}`);
    const id = discovered("Shop.Tests.CartTests", "Sums");
    asked.methodIds = 0;
    expect(await changed(FILE, "CartTests")).toEqual({ ids: [id], incomplete: false });
    // Once for the changed member; every node of the tree is visited at most once.
    expect(asked.methodIds).toBe(1);
    expect(asked.visited).toBeLessThanOrEqual(22_003);
  });

  it("runs the class's tests when a helper of the constructor changes", async () => {
    classFile(FILE, "public class CartTests", [
      ["CartTests", "public CartTests() { Fill(); }", "constructor"],
      ["Fill", "void Fill() { }"],
      ["Sums", "[Fact] public void Sums() { }"],
    ]);
    refs.set(`${FILE}:3`, [at(FILE, 2)]);
    const id = discovered("Shop.Tests.CartTests", "Sums");
    expect(await changed(FILE, "Fill")).toEqual({ ids: [id], incomplete: false });
  });

  it("says it cannot tell for an abstract base whose derived classes are not to be found", async () => {
    classFile(FILE, "public abstract class CartTests", [["CartTests", "protected CartTests() { }", "constructor"]]);
    discovered("Shop.Tests.SqlCartTests", "Sums");
    expect(await changed(FILE, "CartTests")).toEqual({ ids: [], incomplete: true });
  });

  it.each([
    ["Start", "[AssemblyInitialize] public static void Start() { }"],
    ["Start", "[ModuleInitializer] internal static void Start() { }"],
  ])("cannot tell what an assembly hook reaches: %s", async (name, source) => {
    classFile(FILE, "public class Hooks", [[name, source]]);
    expect((await changed(FILE, name)).incomplete).toBe(true);
  });

  it.each([
    ["Db", "public Db() { }", "constructor"],
    ["Open", "[OneTimeSetUp] public void Open() { }", "method"],
    ["Dispose", "public void Dispose() { }", "method"],
    ["Data", "public static int Data => 1;", "method"],
  ] as const)("does not call a search complete when nothing refers to %s", async (name, source, kind) => {
    const abstract = name === "Data" ? "abstract " : "";
    classFile("/p/Db.cs", `public ${abstract}class Db`, [[name, source, kind]]);
    expect(await changed("/p/Db.cs", name)).toEqual({ ids: [], incomplete: true });
  });
});

describe("what tells a class and a method apart", () => {
  it("leaves alone the class of another namespace when the server omits a block namespace", async () => {
    const text = [
      "namespace Shop.Tests {",
      "  class CartTests {",
      "    public CartTests() { }",
      "    [Fact] public void Sums() { }",
      "  }",
      "}",
    ].join("\n");
    const items = [item(text, "CartTests", "constructor", 2), item(text, "Sums", "method", 3)];
    files.set("/p/CartTests.cs", { text, outline: [item(text, "CartTests", "class", 1, 4, items)] });
    discovered("Other.CartTests", "Sums");
    expect(await changed("/p/CartTests.cs", "CartTests")).toEqual({ ids: [], incomplete: true });
    const id = discovered("Shop.Tests.CartTests", "Sums");
    expect(await changed("/p/CartTests.cs", "CartTests")).toEqual({ ids: [id], incomplete: false });
  });

  it("counts a method whose only case has a display name of its own", async () => {
    classFile("/p/CartTests.cs", "public class CartTests", [
      ["CartTests", "public CartTests() { }", "constructor"],
      ["Sums", "[Fact] public void Sums() { }"],
    ]);
    const id = discovered("Shop.Tests.CartTests", "Sums");
    tree.results!.node(["P", "Shop.Tests", "CartTests", "Sums", "adds two prices"]);
    expect(await changed("/p/CartTests.cs", "CartTests")).toEqual({ ids: [id], incomplete: false });
  });

  it("reads an attribute on the line above the member's range", async () => {
    classFile("/p/CartTests.cs", "public class CartTests", [
      ["_", "[SetUp]"],
      ["Prepare", "public void Prepare() { }"],
      ["Sums", "[Fact] public void Sums() { }"],
    ]);
    const file = files.get("/p/CartTests.cs")!;
    file.outline[0]!.children.shift();
    const id = discovered("Shop.Tests.CartTests", "Sums");
    expect(await changed("/p/CartTests.cs", "Prepare")).toEqual({ ids: [id], incomplete: false });
  });
});

describe("an overload of a test in its class", () => {
  const FILE = "/p/CartTests.cs";
  /** Searches for what the second `Adds` reaches; `Sums` is a test, too. */
  const edit = (overload: string) => {
    classFile(FILE, "public class CartTests", [
      ["Adds()", "[Fact] public void Adds() { }"],
      ["Adds(int a)", overload],
      ["Sums", "[Fact] public void Sums() { Adds(1); }"],
    ]);
    const [, changed] = [...membersOf(files.get(FILE)!.text, files.get(FILE)!.outline).values()];
    return affectedTests([{ path: FILE, member: changed! }]);
  };

  it("may be a helper: the tests that call it run as well", async () => {
    const ids = [discovered("Shop.Tests.CartTests", "Adds"), discovered("Shop.Tests.CartTests", "Sums")];
    refs.set(`${FILE}:3`, [at(FILE, 4)]);
    expect(await edit("static void Adds(int a) { }")).toEqual({ ids, incomplete: false });
  });

  it.each(["public override void Adds(int a) { }", "[Scenario] public void Adds(int a) { }"])(
    "may be a test the source does not mark as one: %s",
    async (overload) => {
      const adds = discovered("Shop.Tests.CartTests", "Adds");
      discovered("Shop.Tests.CartTests", "Sums");
      expect(await edit(overload)).toEqual({ ids: [adds], incomplete: false });
    },
  );
});

describe("classes that only share method names", () => {
  it("are left alone by a concrete class that has its own tests", async () => {
    classFile("/p/CartTests.cs", "public class CartTests", [
      ["CartTests", "public CartTests() { }", "constructor"],
      ["Test1", "[Fact] public void Test1() { }"],
    ]);
    const id = discovered("Shop.Tests.CartTests", "Test1");
    for (let i = 0; i < 20; i++) for (const m of ["Test1", "A", "B", "C"]) discovered(`Shop.Tests.Other${i}`, m);
    expect(await changed("/p/CartTests.cs", "CartTests")).toEqual({ ids: [id], incomplete: false });
  });
});

describe("a test discovered under another name", () => {
  const BASE = "/p/CartTestsBase.cs";
  const base = () =>
    classFile(BASE, "public abstract class CartTestsBase", [["Sums", "[Fact] public void Sums() { }"]]);

  it("is guessed in the derived classes that have every declared test", async () => {
    base();
    expect(await changed(BASE, "Sums")).toEqual({ ids: [], incomplete: true });
    const ids = [
      discovered("Shop.Tests.MemCartTests", "Sums"),
      discovered("Shop.Tests.SqlCartTests", "Sums"),
      discovered("Shop.Tests.SqlCartTests", "Sums", "Q"),
    ];
    expect(await changed(BASE, "Sums")).toEqual({ ids, incomplete: true });
  });

  it("does not run a stranger's test of the same name for a new test of an abstract base", async () => {
    classFile(BASE, "public abstract class CartTestsBase", [
      ["Sums", "[Fact] public void Sums() { }"],
      ["Totals", "[Fact] public void Totals() { }"],
    ]);
    discovered("Shop.Tests.SqlCartTests", "Sums");
    discovered("Shop.Tests.MemCartTests", "Sums");
    discovered("Shop.Tests.InvoiceTests", "Totals");
    expect(await changed(BASE, "Totals")).toEqual({ ids: [], incomplete: true });
  });

  it("is not matched elsewhere when its class is not abstract", async () => {
    classFile(BASE, "public class NewTests", [["Sums", "[Fact] public void Sums() { }"]]);
    discovered("Shop.Tests.CartTests", "Sums");
    expect(await changed(BASE, "Sums")).toEqual({ ids: [], incomplete: true });
  });

  it("reports a test that is new or renamed since the last discovery", async () => {
    classFile(BASE, "public class CartTests", [["Totals", "[Fact] public void Totals() { }"]]);
    // Discovery still lists it under its old name, and lists nothing else.
    discovered("Shop.Tests.CartTests", "Sums");
    expect(await changed(BASE, "Totals")).toEqual({ ids: [], incomplete: true });
    tree.results = new TestResults();
    expect(await changed(BASE, "Totals")).toEqual({ ids: [], incomplete: true });
  });

  it("is matched in a generic fixture", async () => {
    classFile(BASE, "public class ListTests<T>", [["Sums", "[Test] public void Sums() { }"]]);
    const id = tree.results!.node(["P", "Shop.Tests", "ListTests<Int32>", "Sums"]).id;
    methodNames.set(id, "Shop.Tests.ListTests<Int32>.Sums");
    expect(await changed(BASE, "Sums")).toEqual({ ids: [id], incomplete: false });
  });

  const vb = (path: string, name: string) => {
    const text = `Public Class CartTests\n  <Fact> Public Sub ${name}()\n  End Sub\nEnd Class`;
    files.set(path, { text, outline: [item(text, "CartTests", "class", 0, 3, [item(text, name, "method", 1, 2)])] });
  };

  it("is matched under the root namespace of a VB project", async () => {
    vb("/p/CartTests.vb", "Sums");
    const id = discovered("Shop.Tests.CartTests", "Sums");
    expect(await changed("/p/CartTests.vb", "Sums")).toEqual({ ids: [id], incomplete: false });
  });

  it.each(["/p/CartTests.vb", "/p/CartTests.fs"])("is never reported as reaching nothing in %s", async (path) => {
    vb(path, "Sums");
    expect(await changed(path, "Sums")).toEqual({ ids: [], incomplete: true });
  });
});

describe("what cannot be followed", () => {
  it.each(["/p/Page.razor", "/p/View.xaml"])("reports a usage in %s", async (path) => {
    refs.set("/p/Greeter.cs:3", [at(path, 1)]);
    expect(await changed("/p/Greeter.cs", "Greet")).toEqual({ ids: [], incomplete: true });
  });

  it("reports a usage that is in no member", async () => {
    files.set("/p/Program.cs", { text: 'new Greeter().Greet("x");', outline: [] });
    refs.set("/p/Greeter.cs:3", [at("/p/Program.cs", 0)]);
    expect(await changed("/p/Greeter.cs", "Greet")).toEqual({ ids: [], incomplete: true });
  });

  const outside = (before: string, after: string) => {
    const parse = (text: string) => {
      const line = text.split("\n").findIndex((l) => l.includes("Run()"));
      const last = text.split("\n").length - 1;
      return membersOf(text, [item(text, "Cart", "class", last - 2, last, [item(text, "Run", "method", line)])]);
    };
    return changedMembers(parse(before), parse(after));
  };
  const source = "using System;\n[Trait]\nrecord Cart(int A) : Base\n{\n  void Run() { }\n}";

  it.each([
    ["a class attribute", "[Trait]", "[Other]"],
    ["a base list", ": Base", ": Other"],
    ["record parameters", "int A", "long A"],
  ])("reports a change to %s", async (_what, from, to) => {
    const changes = outside(source, source.replace(from, to));
    expect(changes.map((m) => m.name)).toEqual(["Cart"]);
    expect(await affectedTests([{ path: "/p/Cart.cs", member: changes[0]! }])).toEqual({ ids: [], incomplete: true });
  });

  it("ignores blank lines, comments and usings outside members", () => {
    const after = source.replace("using System;", "using System;\nusing System.Linq;\n\n// note\n/* more */");
    expect(outside(source, after)).toEqual([]);
  });

  it("has nothing to compare without an outline", () => {
    expect(membersOf(source, []).size).toBe(0);
  });
});
