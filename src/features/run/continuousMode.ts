/**
 * Whether continuous testing is on in the project. `continuousTests.ts`, which does the work, loads
 * the first time it is on in a trusted project.
 */
import { create } from "zustand";
import { onEditorEvent } from "@/editor/api";
import { useProject } from "@/platform/project";

export type ContinuousMode = "off" | "save";

export const useContinuousTests = create<{
  mode: ContinuousMode;
  analysing: boolean;
  /** What the last rerun did. */
  last: string | null;
}>(() => ({ mode: "off", analysing: false, last: null }));

export const isActive = () => useContinuousTests.getState().mode === "save" && !!useProject.getState().project?.trusted;

let tests: typeof import("./continuousTests") | null = null;
let loading = false;
let watching = false;
/** Ends what `tests` watches. */
let stop: (() => void) | null = null;
/** Files saved before `tests` has started. */
const saved = new Set<string>();

const storageKey = () => `openidea.dotnet.continuousTests:${useProject.getState().project?.root ?? ""}`;

function storedMode(): ContinuousMode {
  try {
    return globalThis.localStorage?.getItem(storageKey()) === "save" ? "save" : "off";
  } catch {
    return "off";
  }
}

async function start() {
  if (loading) return;
  loading = true;
  try {
    tests ??= await import("./continuousTests");
  } catch (e) {
    // The next save tries again.
    if (watching && isActive()) useContinuousTests.setState({ last: String(e) });
    return;
  } finally {
    loading = false;
  }
  if (stop || !watching || !isActive()) return;
  stop = tests.startContinuousTests(saved);
  saved.clear();
}

/** Drops pending work and applies `mode`. */
function restart(mode: ContinuousMode) {
  saved.clear();
  if (stop) return tests!.restart(mode);
  useContinuousTests.setState({ mode, analysing: false, last: null });
  if (watching && isActive()) void start();
}

export function setContinuousMode(mode: ContinuousMode) {
  try {
    globalThis.localStorage?.setItem(storageKey(), mode);
  } catch {
    /* storage unavailable: the choice lasts while the project is open */
  }
  restart(mode);
}

export function watchContinuousTests(): () => void {
  watching = true;
  restart(storedMode());
  const offEditor = onEditorEvent((e) => {
    if (e.type !== "docSaved" || stop || !isActive()) return;
    saved.add(e.path);
    void start();
  });
  const offProject = useProject.subscribe((s, prev) => {
    if (s.project?.root === prev.project?.root && s.project?.trusted === prev.project?.trusted) return;
    restart(storedMode());
  });
  return () => {
    offEditor();
    offProject();
    watching = false;
    stop?.();
    stop = null;
    restart("off");
  };
}
