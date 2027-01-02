/**
 * Build with Binary Log: the .NET build with `-bl:<log>`, which opens the log (a file outside the
 * project, its path chosen by the host) when the build ends, also when it fails.
 */
import { executeAction } from "@/platform/actions";
import { tx, txTemplate } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { nativePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { buildCommand, chosenBuild, contextTarget, type DotnetBuild } from "./store";

const cannotCreate = (body: string) =>
  notifications().notify({ group: "dotnet", level: "error", title: tx`Cannot create the binary log`, body });

const isBuild = (arg: unknown): arg is DotnetBuild => typeof arg === "object" && arg !== null && "configuration" in arg;

/** The builds that wrote the logs of this session, by project and path of the log. */
const builds = new Map<string, DotnetBuild>();
const logKey = (log: string | null | undefined) => `${useProject.getState().project?.root}\0${log}`;

/**
 * `arg`: a project or solution, or the build to repeat, as the Build window's rerun button does. Without one,
 * a log in front repeats the build that wrote it: no project encloses its file.
 */
export async function buildWithBinlog(arg?: unknown): Promise<void> {
  arg ??= builds.get(logKey(maybeEditorService()?.activePath()));
  const file = isBuild(arg) ? arg.file : await contextTarget(arg);
  if (!file) return;
  const chosen = chosenBuild(file);
  const build = isBuild(arg) ? arg : chosen;
  const root = useProject.getState().project?.root;
  const left = () => useProject.getState().project?.root !== root;
  let log: string;
  try {
    log = await call(commands.buildBinlogNew(file));
  } catch (e) {
    cannotCreate(txTemplate(e instanceof Error ? e.message : String(e)));
    return;
  }
  if (left()) return;
  // MSBuild splits the value of `-bl:` there and knows no way to write one.
  if (log.includes(";")) {
    cannotCreate(tx`MSBuild cannot write a binary log to a path with a semicolon: ${log}`);
    return;
  }
  const openLog = async (success: boolean) => {
    const written = await call(commands.fsProbe(log)).then(
      () => true,
      () => false,
    );
    if (left()) return;
    if (written) {
      builds.set(logKey(log), build);
      await maybeEditorService()?.openFile(log, { focus: true });
    }
    // A build that fails before MSBuild starts writes none, and has said why.
    else if (success) cannotCreate(log);
  };
  const command = buildCommand("build", build);
  // Repeating an earlier build leaves the project shown with what is chosen for it now.
  const { onDone } = buildCommand("build", chosen);
  await executeAction("build.dotnetCommand", {
    ...command,
    options: [...command.options, `-bl:${nativePath(log)}`],
    // The same build, with a log of its own.
    rerun: { id: "dotnet.buildWithBinlog", arg: build },
    onDone: (success: boolean) => Promise.all([openLog(success), onDone(success)]),
  });
}
