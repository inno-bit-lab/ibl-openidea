/** Binary logs for the tests. */
import type { Binlog, BinlogMessage, BinlogProject, BinlogTarget, BinlogTask } from "@/bindings";

export const message = (text: string, over: Partial<BinlogMessage> = {}): BinlogMessage => ({
  severity: "normal",
  text,
  code: null,
  file: null,
  line: 0,
  col: 0,
  ...over,
});

export const task = (name: string, over: Partial<BinlogTask> = {}): BinlogTask => ({
  name,
  startMs: 0,
  durationMs: 10,
  succeeded: true,
  commandLine: null,
  messages: [],
  ...over,
});

export const target = (name: string, over: Partial<BinlogTarget> = {}): BinlogTarget => ({
  name,
  file: null,
  parent: null,
  startMs: 0,
  durationMs: 10,
  succeeded: true,
  skipped: null,
  tasks: [],
  messages: [],
  ...over,
});

export const project = (id: number, name: string, over: Partial<BinlogProject> = {}): BinlogProject => ({
  id,
  parent: null,
  file: `/s/${name}`,
  name,
  targetFramework: null,
  configuration: null,
  entryTargets: "",
  startMs: 0,
  durationMs: 100,
  succeeded: true,
  errors: 0,
  warnings: 0,
  targets: [],
  messages: [],
  ...over,
});

export const binlog = (over: Partial<Binlog> = {}): Binlog => ({
  formatVersion: 25,
  succeeded: true,
  cancelled: false,
  durationMs: 200,
  projects: [],
  diagnostics: [],
  messages: [],
  truncated: false,
  incomplete: false,
  skipped: 0,
  errors: 0,
  warnings: 0,
  ...over,
});

const missing = message("x does not exist", {
  severity: "error",
  code: "CS0103",
  file: "/s/A.cs",
  line: 3,
  col: 4,
});

/** A solution whose one project fails to compile. */
export const failedLog = (): Binlog =>
  binlog({
    succeeded: false,
    errors: 1,
    projects: [
      project(1, "App.slnx", { targets: [target("Build")] }),
      project(2, "Core.csproj", {
        parent: 1,
        succeeded: false,
        errors: 1,
        targetFramework: "net10.0",
        targets: [
          target("PrepareForBuild", { skipped: { reason: "conditionFalse", condition: "'$(Fast)' == ''" } }),
          target("CoreCompile", {
            durationMs: 80,
            succeeded: false,
            tasks: [
              task("Csc", {
                startMs: 5,
                durationMs: 70,
                succeeded: false,
                commandLine: "csc /out:Core.dll",
                messages: [missing],
              }),
            ],
          }),
        ],
      }),
    ],
    diagnostics: [missing],
  });
