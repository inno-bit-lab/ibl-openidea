import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type Mock, type MockInstance } from "vitest";
import type { BuildResult, IdeError } from "@/bindings";
import { activate as activateBuild } from "@/features/build";
import { rerunBuild, useBuildRun } from "@/features/build/store";
import { executeAction, getAction, isActionEnabled, registerAction } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import * as dotnet from "@/platform/dotnet";
import { setLocale } from "@/platform/i18n";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  provideEditorService,
  provideNotificationService,
  provideToolWindowService,
  resolveFileEditor,
  type EditorService,
  type NotificationService,
  useContributions,
  menuGroupItems,
  type ToolWindowService,
} from "@/workbench/contributions";
import { PROJECT_TYPES } from "@/ui/projectType";
import { activate } from "./index";
import * as store from "./store";

let dispose: () => void;

beforeEach(() => {
  dispose = activate();
});

afterEach(() => {
  dispose();
});

describe("standalone .NET tool window removal", () => {
  it("registers no .NET tool window (no C# stripe button)", () => {
    expect(useContributions.getState().toolWindows.has("dotnet")).toBe(false);
  });

  it("registers no command that opens it", () => {
    expect(getAction("dotnet.show")).toBeUndefined();
  });

  it("keeps the workbench entry points for .NET operations", () => {
    for (const id of [
      "dotnet.reload",
      "dotnet.build",
      "dotnet.restore",
      "dotnet.clean",
      "dotnet.packages",
      "dotnet.search",
      "dotnet.packageChange",
      "dotnet.discover",
      "dotnet.test",
      "dotnet.installTrx",
    ]) {
      expect(getAction(id), id).toBeDefined();
    }
  });

  it("registers the NuGet tool window on the bottom stripe, listed only on use", () => {
    const nuget = useContributions.getState().toolWindows.get("nuget");
    expect(nuget, "nuget").toBeDefined();
    expect(nuget!.anchor).toBe("bottom");
    expect(nuget!.stripe).toBe("onUse");
  });

  it("dotnet.packages opens the NuGet window", async () => {
    const show = vi.fn();
    provideToolWindowService({ show } as unknown as ToolWindowService);
    const list = vi.spyOn(store, "listPackages").mockReturnValue(undefined);
    await getAction("dotnet.packages")!.run({ ctx: {} });
    expect(show).toHaveBeenCalledWith("nuget", true);
    expect(list).toHaveBeenCalled();
  });

  describe("Manage NuGet Packages (#10983)", () => {
    let show: Mock;
    let select: MockInstance<typeof store.selectDotnet>;
    let list: MockInstance<typeof store.listPackages>;
    const manage = (arg: string) => getAction("dotnet.managePackages")!.run({ ctx: {}, arg });

    beforeEach(() => {
      show = vi.fn();
      provideToolWindowService({ show } as unknown as ToolWindowService);
      store.useDotnet.setState({ selected: "/repo/Lib/Lib.csproj" });
      select = vi.spyOn(store, "selectDotnet").mockImplementation(async (path) => {
        store.useDotnet.setState({ selected: path });
      });
      list = vi.spyOn(store, "listPackages").mockReturnValue(undefined);
    });
    afterEach(() => {
      vi.restoreAllMocks();
      store.resetDotnet();
    });

    it("opens the NuGet window on the node's project, even when another one was selected, and lists its packages", async () => {
      await manage("/repo/App/App.csproj");
      expect(show).toHaveBeenCalledWith("nuget", true);
      expect(select).toHaveBeenCalledWith("/repo/App/App.csproj");
      expect(store.useDotnet.getState().selected).toBe("/repo/App/App.csproj");
      expect(list).toHaveBeenCalledTimes(1);
    });

    it("keeps an already selected project (and its configuration) and refreshes its packages", async () => {
      await manage("/repo/Lib/Lib.csproj");
      expect(select).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledTimes(1);
    });

    it("lists nothing when the selection failed or moved to another project meanwhile", async () => {
      select.mockResolvedValue(undefined);
      await manage("/repo/App/App.csproj");
      expect(show).toHaveBeenCalledWith("nuget", true);
      expect(list).not.toHaveBeenCalled();
    });

    it("waits for the window's first scan and doesn't abort a running .NET operation", async () => {
      const scan = vi.spyOn(store, "ensureDotnetModel").mockResolvedValue();
      store.useDotnet.setState({ busy: true });
      await manage("/repo/App/App.csproj");
      expect(scan).toHaveBeenCalled();
      expect(show).toHaveBeenCalledWith("nuget", true);
      expect(select).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });

    it("only opens the window for a solution", async () => {
      await manage("/repo/App.sln");
      expect(show).toHaveBeenCalledWith("nuget", true);
      expect(select).not.toHaveBeenCalled();
      expect(list).not.toHaveBeenCalled();
    });

    it("is in Find Action", () => {
      expect(getAction("dotnet.managePackages")).toMatchObject({ title: "Manage NuGet Packages", category: "Build" });
      expect(getAction("dotnet.managePackages")!.hidden).toBeFalsy();
    });
  });

  it("offers Build / Clean for a solution or project file in the Project view context menu (Restore is the shared install item)", () => {
    const actions = (path: string) =>
      menuGroupItems("projectView", { paths: [path], dirs: [false] }).map((i) =>
        i.kind === "action" ? `${i.action} ${String(i.arg)}` : i.kind,
      );
    expect(actions("/repo/src/App/App.csproj")).toEqual([
      "dotnet.build /repo/src/App/App.csproj",
      "dotnet.buildWithBinlog /repo/src/App/App.csproj",
      "dotnet.clean /repo/src/App/App.csproj",
      "dotnet.format /repo/src/App/App.csproj",
      "dotnet.formatVerify /repo/src/App/App.csproj",
      "dotnet.managePackages /repo/src/App/App.csproj",
      "dotnet.publish /repo/src/App/App.csproj",
      // The Entity Framework Core submenu (#8814).
      undefined,
      "dotnet.userSecrets /repo/src/App/App.csproj",
      "separator",
      "dotnet.project.editFile /repo/src/App/App.csproj",
      "dotnet.project.addReference [object Object]",
      "separator",
    ]);
    expect(actions("/repo/Demo.sln")).toEqual([
      "dotnet.build /repo/Demo.sln",
      "dotnet.buildWithBinlog /repo/Demo.sln",
      "dotnet.clean /repo/Demo.sln",
      "dotnet.format /repo/Demo.sln",
      "dotnet.formatVerify /repo/Demo.sln",
      "separator",
      "dotnet.solution.newProject [object Object]",
      "dotnet.solution.addProject [object Object]",
      "dotnet.solution.newFolder [object Object]",
      "separator",
    ]);
    expect(actions("/repo/Demo.slnx")).toContain("dotnet.format /repo/Demo.slnx");
    expect(actions("/repo/App.vbproj")).toContain("dotnet.formatVerify /repo/App.vbproj");
    // `dotnet format` has no F# support.
    expect(actions("/repo/App.fsproj").filter((a) => a?.startsWith("dotnet.format"))).toEqual([]);
    expect(actions("/repo/src/App/Program.cs")).toEqual([]);
  });

  it("runs dotnet format through the Build window's action, with and without verifying", async () => {
    const runs: unknown[] = [];
    const off = registerAction({ id: "build.dotnetFormat", title: "x", run: ({ arg }) => void runs.push(arg) });
    try {
      await getAction("dotnet.format")!.run({ ctx: {}, arg: "/repo/Demo.sln" });
      await getAction("dotnet.formatVerify")!.run({ ctx: {}, arg: "/repo/App.csproj" });
      await getAction("dotnet.format")!.run({ ctx: {}, arg: "/repo/App.fsproj" });
      expect(runs).toEqual([
        { file: "/repo/Demo.sln", verify: false },
        { file: "/repo/App.csproj", verify: true },
      ]);
    } finally {
      off();
    }
    // Both are in Find Action.
    expect(getAction("dotnet.format")).toMatchObject({ title: "Run dotnet format" });
    expect(getAction("dotnet.format")!.hidden).toBeFalsy();
    expect(getAction("dotnet.formatVerify")!.hidden).toBeFalsy();
  });

  it("keeps .NET solutions and projects visible in the Project tool window's file tree", () => {
    expect(PROJECT_TYPES.dotnet.markers.some((m) => m instanceof RegExp && m.test("App.csproj"))).toBe(true);
    expect(PROJECT_TYPES.dotnet.markers.some((m) => m instanceof RegExp && m.test("App.sln"))).toBe(true);
  });
});

describe("Build with Binary Log", () => {
  type Note = Parameters<NotificationService["notify"]>[0];
  const ID = "dotnet.buildWithBinlog";
  const LOG = "/cache/binlogs/Api-1.binlog";
  const PROJECT = "/p/Api/Api.csproj";
  let offBuild: () => void;
  let notes: Note[];
  let openFile: Mock;
  let active: string | null;
  let buildBinlogNew: MockInstance<typeof commands.buildBinlogNew>;
  let buildDotnetCommand: MockInstance<typeof commands.buildDotnetCommand>;
  let fsProbe: MockInstance<typeof commands.fsProbe>;

  const built = (success: boolean) =>
    ({
      status: "ok",
      data: {
        system: "dotnet",
        title: "dotnet build Api.csproj",
        success,
        errors: success ? 0 : 1,
        warnings: 0,
        durationMs: 10,
        messages: [],
        outputDirs: [],
      } as unknown as BuildResult,
    }) as const;
  const failure = (kind: IdeError["kind"], message: string) =>
    ({ status: "error", error: { kind, message } as IdeError }) as const;
  const enabled = () => isActionEnabled(getAction(ID)!, getContext(), PROJECT);
  const options = (call = 0) => buildDotnetCommand.mock.calls[call]![2];
  const LIB = "/p/Lib/Lib.csproj";
  const select = (selected: string, configuration: string, framework: string) =>
    store.useDotnet.setState({
      selected,
      configuration,
      framework,
      model: { solutions: [], projects: [{ path: PROJECT }, { path: LIB }] } as never,
    });
  const setProject = (over: object = {}) =>
    useProject.setState({ project: { root: "/p", name: "p", trusted: true, ...over } as never, settings: null });

  beforeEach(() => {
    vi.stubGlobal("__TAURI_INTERNALS__", { transformCallback: () => 1 });
    notes = [];
    active = null;
    openFile = vi.fn(() => Promise.resolve());
    provideEditorService({
      openFile,
      saveAll: () => Promise.resolve(),
      activePath: () => active,
    } as unknown as EditorService);
    provideToolWindowService({ show: vi.fn() } as unknown as ToolWindowService);
    provideNotificationService({ notify: (n) => void notes.push(n) });
    buildBinlogNew = vi.spyOn(commands, "buildBinlogNew").mockResolvedValue({ status: "ok", data: LOG });
    buildDotnetCommand = vi.spyOn(commands, "buildDotnetCommand").mockResolvedValue(built(true));
    fsProbe = vi
      .spyOn(commands, "fsProbe")
      .mockResolvedValue({ status: "ok", data: { size: 1, binary: true, tooLarge: false } as never });
    setProject();
    setContext("projectOpen", true);
    offBuild = activateBuild();
  });
  afterEach(() => {
    offBuild();
    store.resetDotnet();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    provideEditorService(undefined as unknown as EditorService);
    useProject.setState({ project: null, settings: null });
    setContext("projectOpen", false);
  });

  it("builds with a binary log and opens it when the build ends", async () => {
    // buildBinlogNew answers "/cache/binlogs/Api-1.binlog"
    await executeAction(ID, PROJECT);
    expect(buildBinlogNew).toHaveBeenCalledWith(PROJECT);
    expect(buildDotnetCommand.mock.calls[0]!.slice(0, 2)).toEqual([PROJECT, "build"]);
    expect(options()).toEqual(["--configuration", "Debug", `-bl:${LOG}`]);
    expect(openFile).toHaveBeenCalledWith(LOG, expect.anything());
  });

  it("builds the selected project as Build does, with its configuration and framework", async () => {
    vi.spyOn(dotnet, "evaluateProject").mockResolvedValue({ path: PROJECT } as never);
    select(PROJECT, "Release", "net10.0");
    await executeAction(ID, PROJECT);
    expect(options()).toEqual(["--configuration", "Release", "--framework", "net10.0", `-bl:${LOG}`]);
    await executeAction(ID, "/p/All.slnx");
    expect(options(1)).toEqual(["--configuration", "Release", `-bl:${LOG}`]);
  });

  it("builds what was chosen when it started", async () => {
    vi.spyOn(dotnet, "evaluateProject").mockResolvedValue({ path: PROJECT } as never);
    select(PROJECT, "Release", "net10.0");
    buildBinlogNew.mockImplementation(async () => {
      select(LIB, "Debug", "net9.0");
      return { status: "ok", data: LOG };
    });
    await executeAction(ID, PROJECT);
    expect(options()).toEqual(["--configuration", "Release", "--framework", "net10.0", `-bl:${LOG}`]);
  });

  it("builds again what it built, whatever is selected by then, into a new log", async () => {
    const evaluate = vi
      .spyOn(dotnet, "evaluateProject")
      .mockImplementation(async (path) => ({ path, name: "evaluated" }) as never);
    select(PROJECT, "Release", "net10.0");
    await executeAction(ID, PROJECT);
    select(LIB, "Debug", "net9.0");
    buildBinlogNew.mockResolvedValue({ status: "ok", data: "/cache/binlogs/Api-2.binlog" });
    void rerunBuild();
    await vi.waitFor(() => expect(buildDotnetCommand).toHaveBeenCalledTimes(2));
    expect(buildDotnetCommand.mock.calls[1]!.slice(0, 2)).toEqual([PROJECT, "build"]);
    const release = ["--configuration", "Release", "--framework", "net10.0"];
    expect(options(1)).toEqual([...release, "-bl:/cache/binlogs/Api-2.binlog"]);
    // The project is shown as it is chosen now, and the selection stays.
    await vi.waitFor(() => expect(evaluate).toHaveBeenLastCalledWith(PROJECT, "Debug", "", expect.anything()));
    expect(store.useDotnet.getState()).toMatchObject({ selected: LIB, configuration: "Debug", framework: "net9.0" });
    // And once more after that.
    await vi.waitFor(() => expect(useBuildRun.getState().status).toBe("success"));
    void rerunBuild();
    await vi.waitFor(() => expect(buildDotnetCommand).toHaveBeenCalledTimes(3));
    expect(options(2).slice(0, 4)).toEqual(release);
  });

  it("repeats the build of the log in front, with a new log", async () => {
    vi.spyOn(dotnet, "evaluateProject").mockImplementation(async (path) => ({ path }) as never);
    select(PROJECT, "Release", "net10.0");
    const solution = {
      model: { ...store.useDotnet.getState().model, solutions: [{ path: "/p/All.slnx", projects: [] }] },
    };
    store.useDotnet.setState(solution as never);
    await executeAction(ID, PROJECT);
    select(LIB, "Debug", "net9.0");
    store.useDotnet.setState(solution as never);
    buildBinlogNew.mockResolvedValue({ status: "ok", data: "/cache/binlogs/Api-2.binlog" });
    active = LOG;
    await executeAction(ID);
    expect(buildDotnetCommand.mock.calls[1]!.slice(0, 2)).toEqual([PROJECT, "build"]);
    const release = ["--configuration", "Release", "--framework", "net10.0"];
    expect(options(1)).toEqual([...release, "-bl:/cache/binlogs/Api-2.binlog"]);
    // A project that is named, and any other file in front, count as before.
    await executeAction(ID, LIB);
    active = "/p/Lib/A.cs";
    await executeAction(ID);
    // So does a log of an earlier session: what wrote it is not known.
    active = "/cache/binlogs/Old-1.binlog";
    await executeAction(ID);
    const files = () => buildDotnetCommand.mock.calls.slice(2).map(([file]) => file);
    expect(files()).toEqual([LIB, LIB, "/p/All.slnx"]);
    // Nor is the build of another project repeated in this one.
    setProject({ root: "/other" });
    active = LOG;
    await executeAction(ID);
    expect(files()).toHaveLength(3);
  });

  it("evaluates the project after a success, as Build does", async () => {
    const evaluate = vi.spyOn(dotnet, "evaluateProject").mockResolvedValue({ path: PROJECT, name: "new" } as never);
    select(PROJECT, "Release", "net10.0");
    buildDotnetCommand.mockResolvedValue(built(false));
    await executeAction(ID, PROJECT);
    expect(evaluate).not.toHaveBeenCalled();
    buildDotnetCommand.mockResolvedValue(built(true));
    await executeAction(ID, PROJECT);
    expect(evaluate).toHaveBeenCalledExactlyOnceWith(PROJECT, "Release", "net10.0", expect.anything());
    expect(store.useDotnet.getState().model.projects[0]).toMatchObject({ name: "new" });
  });

  it("opens the log of a failed build too", async () => {
    buildDotnetCommand.mockResolvedValue(built(false));
    await executeAction(ID, PROJECT);
    expect(openFile).toHaveBeenCalledExactlyOnceWith(LOG, expect.anything());
  });

  it("opens nothing when the build was cancelled", async () => {
    buildDotnetCommand.mockResolvedValue(failure("cancelled", "cancelled"));
    await executeAction(ID, PROJECT);
    expect(useBuildRun.getState().status).toBe("cancelled");
    expect(openFile).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it("shows the usual error, and opens nothing, when the build fails before MSBuild writes a log", async () => {
    buildDotnetCommand.mockResolvedValue(failure("unavailable", "dotnet was not found"));
    await executeAction(ID, PROJECT);
    expect(notes).toMatchObject([{ title: "Build failed", body: "dotnet was not found" }]);

    buildDotnetCommand.mockResolvedValue(built(false));
    fsProbe.mockResolvedValue(failure("notFound", "no such file"));
    await executeAction(ID, PROJECT);
    expect(fsProbe).toHaveBeenCalledWith(LOG);
    expect(notes).toHaveLength(2);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("says so when a build that succeeded left no log", async () => {
    fsProbe.mockResolvedValue(failure("notFound", "no such file"));
    await executeAction(ID, PROJECT);
    expect(openFile).not.toHaveBeenCalled();
    expect(notes.at(-1)).toMatchObject({ level: "error", title: "Cannot create the binary log", body: LOG });
  });

  it("opens nothing in a project opened meanwhile", async () => {
    fsProbe.mockImplementation(async () => {
      setProject({ root: "/other" });
      return { status: "ok", data: { size: 1, binary: true, tooLarge: false } as never };
    });
    await executeAction(ID, PROJECT);
    expect(openFile).not.toHaveBeenCalled();
  });

  it("passes the path as one argument, as Windows writes it", async () => {
    const log = "C:/Users/Ada Lovelace/AppData/Local/binlogs/My Api-1.binlog";
    buildBinlogNew.mockResolvedValue({ status: "ok", data: log });
    await executeAction(ID, PROJECT);
    expect(options().at(-1)).toBe("-bl:C:\\Users\\Ada Lovelace\\AppData\\Local\\binlogs\\My Api-1.binlog");
    expect(openFile).toHaveBeenCalledWith(log, expect.anything());
  });

  it("does not build where the path has a semicolon, which MSBuild reads as the end of it", async () => {
    buildBinlogNew.mockResolvedValue({ status: "ok", data: "/cache/a;b/Api-1.binlog" });
    await executeAction(ID, PROJECT);
    expect(buildDotnetCommand).not.toHaveBeenCalled();
    expect(notes).toMatchObject([
      {
        level: "error",
        title: "Cannot create the binary log",
        body: expect.stringContaining("/cache/a;b/Api-1.binlog"),
      },
    ]);
  });

  it("says why there is no path for the log", async () => {
    buildBinlogNew.mockResolvedValue(failure("io", "the disk is full"));
    await executeAction(ID, PROJECT);
    expect(buildDotnetCommand).not.toHaveBeenCalled();
    expect(notes).toMatchObject([{ level: "error", title: "Cannot create the binary log", body: "the disk is full" }]);
  });

  it.each([
    [
      "MSBuild cannot write a binary log under C:/a{}b/binlogs",
      "MSBuild non può scrivere un log binario in C:/a{}b/binlogs",
    ],
    [
      "C:/cache/binlogs is a link; remove it to keep binary logs",
      "C:/cache/binlogs è un collegamento: rimuovilo per conservare i log binari",
    ],
  ])("translates what is wrong with the log folder: %s", async (message, translated) => {
    await setLocale("it");
    onTestFinished(async () => void (await setLocale("en")));
    buildBinlogNew.mockResolvedValue(failure("invalidInput", message));
    await executeAction(ID, PROJECT);
    expect(notes).toMatchObject([{ title: "Impossibile creare il log binario", body: translated }]);
  });

  it("writes a new log when the Build window builds again, leaving the open one alone", async () => {
    await executeAction(ID, PROJECT);
    buildBinlogNew.mockResolvedValue({ status: "ok", data: "/cache/binlogs/Api-2.binlog" });
    void rerunBuild();
    await vi.waitFor(() => expect(buildDotnetCommand).toHaveBeenCalledTimes(2));
    expect(options(1).at(-1)).toBe("-bl:/cache/binlogs/Api-2.binlog");
    await vi.waitFor(() => expect(openFile).toHaveBeenLastCalledWith("/cache/binlogs/Api-2.binlog", expect.anything()));
    // An ordinary build after it is built again as itself.
    await executeAction("dotnet.build", PROJECT);
    void rerunBuild();
    await vi.waitFor(() => expect(buildDotnetCommand).toHaveBeenCalledTimes(4));
    expect(options(3)).toEqual(["--configuration", "Debug"]);
  });

  it("is offered where a build is: in a trusted project, one build at a time", async () => {
    expect(getAction(ID)).toMatchObject({ title: "Build with Binary Log", category: "Build" });
    expect(enabled()).toBe(true);
    setContext("build.running", true);
    expect(enabled()).toBe(false);
    setContext("build.running", false);
    setProject({ trusted: false });
    expect(enabled()).toBe(false);
    await executeAction(ID, PROJECT);
    expect(buildBinlogNew).not.toHaveBeenCalled();
  });

  it("opens .binlog files in the viewer", async () => {
    const input = async (path: string) => (await resolveFileEditor(path))?.input;
    expect(await input("/x/msbuild.BinLog")).toMatchObject({ kind: "binlog", path: "/x/msbuild.BinLog" });
    expect((await input("/x/binlog.txt"))?.kind).not.toBe("binlog");
    expect(useContributions.getState().editorKinds.get("binlog")).toMatchObject({ restorable: true });
  });
});
