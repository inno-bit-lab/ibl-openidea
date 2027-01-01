import { afterEach, describe, expect, it, vi } from "vitest";
import type { Binlog, BinlogSkipReason } from "@/bindings";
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
  missingResult,
  nodeLabel,
  openablePath,
  rootNodes,
  searchInSlices,
  searchLog,
  skipText,
  slowestTargets,
  timelineBar,
  underSkippedTarget,
  withSkipped,
  type BinlogIndex,
  type BinlogNode,
  type SearchResult,
} from "./model";
import { binlog, failedLog, message, project, target, task } from "./testLog";

const log = failedLog();
const keys = (nodes: readonly BinlogNode[] | undefined) => (nodes ?? []).map((n) => n.key);
const hitKeys = (ix: BinlogIndex, query: string) => searchLog(ix, query).hits.map((h) => h.key);

/** The rows of a tree with everything open. */
function allKeys(ix: BinlogIndex): string[] {
  const out: string[] = [];
  const stack = [...rootNodes(ix)];
  for (let n = stack.pop(); n; n = stack.pop()) {
    out.push(n.key);
    stack.push(...(childNodes(ix, n) ?? []));
  }
  return out;
}

describe("binary log tree", () => {
  it("puts errors first and nests the projects a project built", () => {
    const ix = indexLog(log);
    const roots = rootNodes(ix);
    expect(keys(roots)).toEqual(["diagnostics", "p1"]);
    expect(keys(childNodes(ix, roots[1]!))).toEqual(["p1/t0", "p2"]);
  });

  it("hides skipped targets unless asked, keeping their keys", () => {
    const hidden = indexLog(log);
    const shown = withSkipped(hidden, true);
    const core = findBinlogNode(hidden, "p2")!;
    expect(keys(childNodes(hidden, core))).toEqual(["p2/t1"]);
    expect(keys(childNodes(shown, core))).toEqual(["p2/t0", "p2/t1"]);
    expect(findBinlogNode(hidden, "p2/t0")?.kind).toBe("target");
    expect(underSkippedTarget(hidden, "p2/t0")).toBe(true);
    expect(underSkippedTarget(hidden, "p2/t1/k0")).toBe(false);
    const only = indexLog(
      binlog({
        projects: [
          project(1, "A.csproj", { targets: [target("T", { skipped: log.projects[1]!.targets[0]!.skipped })] }),
        ],
      }),
    );
    expect(hasChildren(only, rootNodes(only)[0]!)).toBe(false);
    expect(hasChildren(withSkipped(only, true), rootNodes(only)[0]!)).toBe(true);
  });

  it("finds a node by key and lists the nodes above it", () => {
    const ix = indexLog(log);
    const key = "p2/t1/k0/m0";
    expect(findBinlogNode(ix, key)?.kind).toBe("message");
    expect(ancestorKeys(ix, key)).toEqual(["p1", "p2", "p2/t1", "p2/t1/k0"]);
    expect(ancestorKeys(ix, "diagnostics/m0")).toEqual(["diagnostics"]);
    for (const gone of ["p9", "p2/t7", "p2/t1/k0/m4", "p2/x", "messages/m0", ""])
      expect(findBinlogNode(ix, gone)).toBeUndefined();
  });

  it("returns the same nodes for the same key, so the tree keeps its rows", () => {
    const ix = indexLog(log);
    const root = rootNodes(ix)[1]!;
    expect(childNodes(ix, root)).toBe(childNodes(ix, root));
    expect(findBinlogNode(ix, "p2/t1")).toEqual(childNodes(ix, findBinlogNode(ix, "p2")!)![0]);
  });

  it("opens the errors and the top projects first, within a number of rows", () => {
    const ix = indexLog(log);
    expect([...initialExpansion(ix)]).toEqual(["diagnostics", "p1"]);
    const wide = indexLog(
      binlog({
        diagnostics: [message("a", { severity: "error" })],
        projects: [
          project(1, "Big.csproj", { targets: Array.from({ length: 50 }, (_, i) => target(`T${i}`)) }),
          project(2, "Small.csproj", { targets: [target("Build")] }),
          project(3, "Empty.csproj"),
        ],
      }),
    );
    expect([...initialExpansion(wide, 10)]).toEqual(["diagnostics", "p2"]);
  });

  it("gives long messages a short label", () => {
    const ix = indexLog(binlog({ messages: [message(`${"a".repeat(4000)}\nsecond`), message("first\r\nsecond")] }));
    const [long, two] = childNodes(ix, rootNodes(ix)[0]!)!;
    expect(nodeLabel(long!).length).toBeLessThan(400);
    expect(nodeLabel(two!)).toBe("first");
  });

  it("labels a message by its first line with text", () => {
    const texts = ["\nBuild finished", "\r\n  Restored a.csproj\r\nmore", "\n\n  \n\tthird", "  indented"];
    const ix = indexLog(binlog({ messages: texts.map((text) => message(text, { code: "C1" })) }));
    const labels = childNodes(ix, rootNodes(ix)[0]!)!.map((n) => nodeLabel(n).trim());
    expect(labels).toEqual(["Build finished", "Restored a.csproj", "third", "indented"]);
    // Also in the results, when its code is what matched.
    expect(searchLog(ix, "c1").hits.map((h) => h.text.trim())).toEqual(labels);
  });

  it("ranks the slowest targets that ran", () => {
    expect(slowestTargets(indexLog(log)).map((t) => t.target.name)).toEqual(["CoreCompile", "Build"]);
    const many = binlog({
      projects: [
        project(1, "A.csproj", { targets: [5, 1, 9, 3, 7].map((ms) => target(`T${ms}`, { durationMs: ms })) }),
      ],
    });
    expect(slowestTargets(indexLog(many), 3).map((t) => t.target.name)).toEqual(["T9", "T7", "T5"]);
  });

  it("places bars on the timeline", () => {
    expect(timelineBar(50, 100, 200)).toEqual({ left: 0.25, width: 0.5 });
    const end = timelineBar(190, 100, 200);
    expect(end.left).toBe(0.95);
    expect(end.width).toBeCloseTo(0.05);
    expect(timelineBar(0, 10, 0)).toEqual({ left: 0, width: 0 });
  });
});

describe("a log written again", () => {
  const compile = (over = {}) => target("CoreCompile", { tasks: [task("Csc")], ...over });
  const before = indexLog(
    binlog({
      diagnostics: [message("a", { severity: "error" }), message("b", { severity: "error" })],
      projects: [
        project(1, "App.slnx"),
        project(2, "Core.csproj", { parent: 1, targets: [target("Build"), compile(), compile({ durationMs: 3 })] }),
        project(3, "Core.csproj", { parent: 1, targetFramework: "net9.0", targets: [compile()] }),
        project(4, "Gone.csproj", { targets: [target("Build")] }),
      ],
    }),
  );
  // The same build in another order: other ids, one more target and one error less.
  const after = indexLog(
    binlog({
      diagnostics: [message("b", { severity: "error" })],
      projects: [
        project(7, "App.slnx"),
        project(9, "Core.csproj", { parent: 7, targetFramework: "net9.0", targets: [target("Restore"), compile()] }),
        project(2, "Core.csproj", {
          targets: [target("Restore"), compile(), target("Build"), compile({ durationMs: 3 })],
        }),
        project(1, "New.csproj", { targets: [target("Build")] }),
      ],
    }),
  );
  const open = (...expanded: string[]) => [...carryOver(before, after, new Set(expanded), null).expanded].sort();
  const selected = (key: string, ix = after) => carryOver(before, ix, new Set(), key).selected;

  it("keeps open what is still there, by what it is and not by its place", () => {
    expect(open("diagnostics", "p1", "p2", "p2/t2", "p2/t2/k0", "p3/t0", "p4", "p4/t0")).toEqual(
      ["diagnostics", "p1", "p2", "p2/t3", "p2/t3/k0", "p7", "p9/t1"].sort(),
    );
  });

  it("opens what is new as in a log opened for the first time, and leaves closed what was closed", () => {
    expect(open()).toEqual(["p1"]);
    const clean = indexLog(binlog({ projects: [project(1, "App.slnx", { targets: [target("Build")] })] }));
    expect([...carryOver(clean, before, new Set(), null).expanded].sort()).toEqual(["diagnostics", "p4"]);
  });

  it("keeps the selected node, and none when it is gone or not shown", () => {
    expect(selected("p2/t2/k0")).toBe("p2/t3/k0");
    expect(selected("diagnostics/m1")).toBe("diagnostics/m0");
    for (const gone of ["diagnostics/m0", "p4", "p4/t0", "p9", "nothing"]) expect(selected(gone)).toBeNull();
    const skipped = indexLog(
      binlog({
        projects: [
          project(5, "App.slnx"),
          project(6, "Core.csproj", {
            parent: 5,
            targets: [compile({ skipped: { reason: "outputsUpToDate", condition: null } })],
          }),
        ],
      }),
    );
    expect(selected("p2/t1", skipped)).toBeNull();
    expect(selected("p2/t1", withSkipped(skipped, true))).toBe("p6/t0");
    // What is above it is open, also when another project built it this time.
    expect([...carryOver(before, withSkipped(skipped, true), new Set(), "p2/t1").expanded]).toEqual(["p5", "p6"]);
  });
});

describe("a log someone else wrote", () => {
  it("shows projects that name themselves, each other or nothing as their parent", () => {
    const ix = indexLog(
      binlog({
        projects: [
          project(1, "Self.csproj", { parent: 1 }),
          project(2, "Ring.csproj", { parent: 3 }),
          project(3, "Ring2.csproj", { parent: 2 }),
          project(4, "Orphan.csproj", { parent: 99 }),
        ],
      }),
    );
    expect(allKeys(ix).sort()).toEqual(["p1", "p2", "p3", "p4"]);
    expect(ancestorKeys(ix, "p1")).toEqual([]);
  });

  it("keeps projects with the same id apart", () => {
    const ix = indexLog(
      binlog({
        projects: [
          project(1, "First.csproj"),
          project(2, "UnderFirst.csproj", { parent: 1 }),
          project(1, "Second.csproj", { targets: [target("Build")] }),
          project(3, "UnderSecond.csproj", { parent: 1 }),
        ],
      }),
    );
    const roots = rootNodes(ix);
    expect(new Set(allKeys(ix)).size).toBe(5);
    expect(roots.map((r) => keys(childNodes(ix, r)).length)).toEqual([1, 2]);
    expect(findBinlogNode(ix, roots[1]!.key)).toMatchObject({ project: { name: "Second.csproj" } });
  });

  it("starts a new root where projects nest too deep to show", () => {
    const deep = Array.from({ length: 5000 }, (_, i) => project(i, `P${i}.csproj`, { parent: i ? i - 1 : null }));
    const ix = indexLog(binlog({ projects: deep }));
    expect(allKeys(ix)).toHaveLength(5000);
    const depth = Math.max(...deep.map((p) => ancestorKeys(ix, `p${p.id}`).length));
    expect(depth).toBeLessThanOrEqual(100);
    expect(depth).toBeGreaterThan(20);
  });

  it("opens the paths of files and nothing else", () => {
    const at = { base: "/s/Core/Core.csproj", trusted: ["/logs/a.binlog", "/s"] };
    expect(openablePath("/s/A.cs", at)).toBe("/s/A.cs");
    expect(openablePath("C:\\src\\my app\\A.cs", at)).toBe("C:/src/my app/A.cs");
    expect(openablePath("obj\\gen\\..\\B.cs", at)).toBe("/s/Core/obj/B.cs");
    expect(openablePath("Program.cs", { ...at, base: "C:\\s\\Core\\Core.csproj" })).toBe("C:/s/Core/Program.cs");
    // Without a project's folder a relative path names no file.
    expect(openablePath("Program.cs", { ...at, base: null })).toBeNull();
    expect(openablePath("Program.cs", { ...at, base: "Core.csproj" })).toBeNull();
    // What tools write when no file is concerned.
    for (const tool of ["CSC", "MSBUILD", "", "  "]) expect(openablePath(tool, at)).toBeNull();
    // Addresses the editor would follow instead of opening a file.
    for (const uri of [
      "https://example.com/a.cs",
      "file:///etc/passwd",
      "jdt://contents/a.class",
      "git-revision:7b7d/a.cs",
      "untitled:Untitled-1",
      "javascript:alert(1).js",
    ])
      expect(openablePath(uri, at)).toBeNull();
  });

  it("follows a path to no network share but the log's or the project's", () => {
    const at = { base: "/s/Core/Core.csproj", trusted: ["//build/logs/a.binlog", "C:/s"] };
    expect(openablePath("\\\\build\\logs\\src\\A.cs", at)).toBe("//build/logs/src/A.cs");
    for (const share of ["\\\\evil\\x\\A.cs", "//evil/x/A.cs", "\\/evil/x/A.cs", "\\\\?\\UNC\\evil\\x\\A.cs"])
      expect(openablePath(share, at)).toBeNull();
    expect(openablePath("A.cs", { ...at, base: "\\\\evil\\x\\Core.csproj" })).toBeNull();
  });

  it("reads a relative path of an error from the project that logged it", () => {
    const relative = message("oops", { severity: "error", code: "E1", file: "src\\A.cs", line: 2 });
    const twice = message("same", { severity: "warning", code: "W1", file: "A.cs", line: 1 });
    const ix = indexLog(
      binlog({
        projects: [
          project(1, "A.csproj", {
            file: "/s/a/A.csproj",
            targets: [target("T", { tasks: [task("Csc", { messages: [relative, twice] })] })],
          }),
          project(2, "B.csproj", { file: "/s/b/B.csproj", messages: [{ ...twice }] }),
        ],
        diagnostics: [{ ...relative }, { ...twice }, message("loose", { severity: "error", file: "C.cs" })],
      }),
    );
    const files = childNodes(ix, rootNodes(ix)[0]!)!.map((n) => (n.kind === "message" ? messageFile(ix, n, []) : ""));
    // Two projects logged the second one, about a file in each: nothing says which.
    expect(files).toEqual(["/s/a/src/A.cs", null, null]);
    const own = findBinlogNode(ix, "p2/m0")!;
    expect(own.kind === "message" && messageFile(ix, own, [])).toBe("/s/b/A.cs");
  });
});

describe("what the log says about itself", () => {
  it("explains why a target was skipped", () => {
    const text = (reason: BinlogSkipReason, condition: string | null = null) => skipText({ reason, condition });
    expect(text("previouslySucceeded")).toBe("previously built successfully");
    expect(text("previouslyFailed")).toBe("previously built unsuccessfully");
    expect(text("outputsUpToDate")).toBe("outputs up to date");
    expect(text("conditionFalse", "'$(A)' == ''")).toBe("condition false: '$(A)' == ''");
    expect(text("conditionFalse")).toBe("condition false");
    expect(text("other")).toBe("skipped");
  });

  it("tells what is missing", () => {
    expect(logNotices(log)).toEqual([]);
    expect(logNotices(binlog({ incomplete: true, truncated: true, skipped: 3 }))).toEqual([
      // It may as well be a build that still runs.
      "The log is incomplete: its build was stopped or is still running.",
      "3 records could not be read and were skipped.",
      "Some messages or items were left out.",
    ]);
    expect(logNotices(binlog({ skipped: 1 }))).toEqual(["One record could not be read and was skipped."]);
    const shown = [message("a", { severity: "error" }), message("b", { severity: "warning" })];
    expect(logNotices(binlog({ diagnostics: shown, errors: 1, warnings: 1 }))).toEqual([]);
    expect(logNotices(binlog({ diagnostics: shown, errors: 7, warnings: 9 }))).toEqual([
      "Showing 1 of 7 errors.",
      "Showing 1 of 9 warnings.",
    ]);
  });

  it("does not call a build that was stopped a failure", () => {
    const status = (over: Partial<Binlog>) => buildStatus(binlog(over));
    expect(status({})).toBe("succeeded");
    expect(status({ succeeded: false })).toBe("failed");
    expect(status({ succeeded: false, cancelled: true })).toBe("cancelled");
    expect(status({ succeeded: false, incomplete: true })).toBe("unfinished");
    const open = { succeeded: false, durationMs: 0 };
    const stopped = binlog({ incomplete: true });
    expect(missingResult(stopped, task("Csc", open))).toBe("unfinished");
    expect(missingResult(stopped, task("Csc", { succeeded: false, durationMs: 4 }))).toBeNull();
    expect(missingResult(binlog({ succeeded: false }), task("Csc", open))).toBeNull();
    // What failed at once took no time either, but says why.
    const error = message("stop", { severity: "error" });
    const failed = task("Error", { ...open, messages: [error] });
    expect(missingResult(stopped, failed)).toBeNull();
    expect(missingResult(stopped, target("Check", { ...open, tasks: [task("Message"), failed] }))).toBeNull();
    expect(missingResult(stopped, target("Check", { ...open, messages: [error] }))).toBeNull();
    expect(missingResult(stopped, target("Check", { ...open, tasks: [task("Csc", open)] }))).toBe("unfinished");
    expect(missingResult(stopped, project(1, "A.csproj", { ...open, messages: [error] }))).toBeNull();
    expect(missingResult(stopped, task("Exec", { ...open, messages: [message("starting")] }))).toBe("unfinished");
  });

  it("knows no result where the record of a node's end may have been skipped", () => {
    const open = { succeeded: false, durationMs: 0 };
    const holed = binlog({ skipped: 1 });
    expect(missingResult(holed, task("Csc", open))).toBe("unknown");
    expect(missingResult(holed, task("Csc", { succeeded: false, durationMs: 4 }))).toBeNull();
    expect(missingResult(holed, task("Csc", { durationMs: 0 }))).toBeNull();
    expect(
      missingResult(holed, task("Csc", { ...open, messages: [message("stop", { severity: "error" })] })),
    ).toBeNull();
    expect(missingResult({ ...holed, incomplete: true }, task("Csc", open))).toBe("unfinished");
    // A project logs few errors itself: it counts those of its tasks, and a solution has those of its projects.
    const [sln, core, lib] = [
      project(1, "App.slnx", open),
      project(2, "Core.csproj", { ...open, parent: 1, errors: 1 }),
      project(3, "Lib.csproj", { ...open, parent: 1 }),
    ];
    const projects = [sln, core, lib];
    expect(projects.map((p) => missingResult({ ...holed, projects }, p))).toEqual([null, null, "unknown"]);
    expect(missingResult({ ...holed, projects, incomplete: true }, core)).toBe("unfinished");
  });
});

describe("binary log search", () => {
  afterEach(() => vi.useRealTimers());

  it("searches names, command lines and messages", () => {
    const ix = indexLog(log);
    expect(hitKeys(ix, "csc")).toEqual(["p2/t1/k0"]);
    expect(searchLog(ix, "cs0103").hits.map((h) => [h.key, h.location])).toEqual([
      ["p2/t1/k0/m0", "Core.csproj › CoreCompile › Csc"],
    ]);
    expect(hitKeys(ix, "prepare")).toEqual(["p2/t0"]);
    expect(hitKeys(ix, "  ")).toEqual([]);
  });

  it("shows the part of a long text that matched", () => {
    const command = `dotnet exec csc.dll ${"/reference:a.dll ".repeat(6)}/out:needle.dll`;
    const ix = indexLog(
      binlog({
        projects: [
          project(1, "A.csproj", { targets: [target("T", { tasks: [task("Csc", { commandLine: command })] })] }),
        ],
        messages: [message(`first line\nthe needle is here\nlast line`)],
      }),
    );
    const [inCommand, inMessage] = searchLog(ix, "needle").hits;
    expect(inCommand!.text).toMatch(/^….{40}needle\.dll$/);
    expect(inMessage!.text).toBe("the needle is here");
  });

  it("finds messages outside any project, and errors whose project was left out", () => {
    const ix = indexLog(
      binlog({
        messages: [message("evaluation needle")],
        diagnostics: [message("lost needle", { severity: "error" })],
      }),
    );
    expect(hitKeys(ix, "needle")).toEqual(["messages/m0", "diagnostics/m0"]);
  });

  it("stops at the limit and says so", () => {
    const ix = indexLog(binlog({ messages: Array.from({ length: 30 }, (_, i) => message(`needle ${i}`)) }));
    expect(searchLog(ix, "needle", 30)).toMatchObject({ more: false });
    const cut = searchLog(ix, "needle", 10);
    expect(cut.hits).toHaveLength(10);
    expect(cut.more).toBe(true);
  });

  it("answers later, and not at all once cancelled", () => {
    vi.useFakeTimers();
    const ix = indexLog(log);
    const results: SearchResult[] = [];
    searchInSlices(ix, "csc", (r) => results.push(r));
    const cancel = searchInSlices(ix, "cs0103", (r) => results.push(r));
    cancel();
    expect(results).toEqual([]);
    vi.runAllTimers();
    expect(results.map((r) => r.hits.map((h) => h.key))).toEqual([["p2/t1/k0"]]);
  });
});

/** As many projects, targets and messages as the reader keeps. */
function largeLog(): Binlog {
  const text = "Copying file from obj/Debug/net10.0/Assembly.dll to bin/Debug/net10.0/Assembly.dll. ".repeat(3);
  return binlog({
    durationMs: 1_000_000,
    projects: Array.from({ length: 20_000 }, (_, p) =>
      project(p, `Project${p}.csproj`, {
        parent: p < 20 ? null : Math.floor(p / 20),
        targets: Array.from({ length: 10 }, (_, t) =>
          target(`Target${t}`, {
            durationMs: (p * 31 + t * 7) % 1000,
            tasks: t % 2 ? [] : [task("Copy", { messages: [message(`${text}${p}`), message(`${p} ${text}`)] })],
          }),
        ),
      }),
    ),
    diagnostics: Array.from({ length: 25_000 }, (_, i) =>
      message(`warning ${i}`, { severity: i < 5_000 ? "error" : "warning", file: "A.cs", line: i }),
    ),
  });
}

/** What the reader keeps after the last message there is room for: nodes without any. */
const silentLog = () =>
  binlog({
    projects: Array.from({ length: 20_000 }, (_, p) =>
      project(p, `Project${p}.csproj`, {
        targets: Array.from({ length: 10 }, (_, t) =>
          target(`Target${t}`, { tasks: Array.from({ length: 2 + (t % 2) }, (_, k) => task(`Task${k}`)) }),
        ),
      }),
    ),
  });

/** The longest time a search keeps the thread, in the best of a few tries: other work on the machine counts too. */
async function longestGap(ix: BinlogIndex): Promise<number> {
  let best = Infinity;
  for (let i = 0; i < 4 && best >= 50; i++) {
    let last = performance.now();
    let longest = 0;
    // oxlint-disable-next-line no-await-in-loop -- one search at a time
    const result = await new Promise<SearchResult>((done) => {
      const watch = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 0);
      searchInSlices(ix, "no such text", (r) => {
        longest = Math.max(longest, performance.now() - last);
        clearInterval(watch);
        done(r);
      });
    });
    expect(result).toEqual({ hits: [], more: false });
    best = Math.min(best, longest);
  }
  return best;
}

describe("a log of the largest size", () => {
  const big = largeLog();
  const timed = <T>(run: () => T): [T, number] => {
    const from = performance.now();
    const value = run();
    return [value, performance.now() - from];
  };

  // The bounds only catch work that grows with the square of the log.
  it("is indexed, opened and walked in one go", () => {
    const [ix, index] = timed(() => indexLog(big));
    const [open, expand] = timed(() => initialExpansion(ix));
    const [count, walk] = timed(() => allKeys(ix).length);
    const [slow, rank] = timed(() => slowestTargets(ix));
    expect(open.size).toBeLessThan(5_000);
    expect(count).toBe(1 + 25_000 + 20_000 + 200_000 + 100_000 + 200_000);
    expect(slow[0]!.target.durationMs).toBe(999);
    expect(findBinlogNode(ix, "p19999/t8/k0/m1")?.kind).toBe("message");
    expect(index + expand).toBeLessThan(2_000);
    expect(walk).toBeLessThan(10_000);
    expect(rank).toBeLessThan(2_000);
  });

  it("is searched in short slices", async () => {
    expect(await longestGap(indexLog(big))).toBeLessThan(50);
  });

  it("is searched in short slices where nothing has a message", async () => {
    const silent = silentLog();
    const count = (of: (t: (typeof silent.projects)[0]["targets"][0]) => number) =>
      silent.projects.reduce((sum, p) => sum + p.targets.reduce((s, t) => s + of(t), 0), 0);
    expect([count(() => 1), count((t) => t.tasks.length)]).toEqual([200_000, 500_000]);
    expect(await longestGap(indexLog(silent))).toBeLessThan(50);
  });

  it("keeps its open nodes when it is written again", () => {
    const from = indexLog(big);
    const all = new Set(big.projects.map((p) => `p${p.id}`));
    const [kept, ms] = timed(() => carryOver(from, indexLog(big), all, "p19999/t8/k0/m1"));
    expect(kept.expanded.size).toBeGreaterThanOrEqual(all.size);
    expect(kept.selected).toBe("p19999/t8/k0/m1");
    expect(ms).toBeLessThan(2_000);
  });
});
