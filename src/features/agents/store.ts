/** Agent tasks of the open project, mirrored from `ide-agent` through `agentSubscribe`. */
import { Channel } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { create } from "zustand";
import type {
  AgentAcceptOutcome,
  AgentChange,
  AgentChanges,
  AgentChangesView,
  AgentCommand,
  AgentConfigOption,
  AgentEntry,
  AgentEvent,
  AgentImage,
  AgentLimit,
  AgentModelCatalog,
  AgentPrompt,
  AgentProvider,
  AgentTask,
  ExternalSession,
  Isolation,
} from "@/bindings";
import { useChangesOptions } from "./changesOptions";
import { clearAgentTaskFontZoom, resetAllAgentFontZoom } from "./fontZoom";
import { basename, useProject } from "@/platform/project";
import { defaultTaskProject } from "./project";
import { call, commands, isTauri } from "@/platform/ipc";
import { editorService, notifications, notifyTabTitlesChanged, toolWindowService } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { confirm, showError } from "@/workbench/messages";
import {
  bypassDefaults,
  canSend,
  cursorModelDefaults,
  emptyDraft,
  isMentioned,
  isPerModelOption,
  toPrompt,
  withIdeContext,
  type ComposerDraft,
  type FileRef,
  type IdeContext,
} from "./composerModel";
import { withQuote } from "./conversation";
import {
  EMPTY_ORGANIZE,
  loadOrganize,
  pruneOrganize,
  saveOrganize,
  type OrganizeGroup,
  type TaskOrganize,
} from "./organize";
import {
  CATALOG_KEY,
  CATALOG_KIND,
  HOME_KEY,
  HOME_KIND,
  SESSION_KIND,
  TOOL_WINDOW,
  appendEntry,
  entriesKey,
  isBusy,
  legacyAgentId,
  sessionKey,
  upsertEntry,
} from "./model";

export interface AgentPreset {
  id: string;
  name: string;
  provider: string;
  model: string;
  effort: string;
  mode: string;
  instructions: string;
}

/** New Task page settings (its text lives in the `HOME` composer). */
export interface Draft {
  projectRoot?: string | null;
  provider: string;
  /** Active preset id, when a preset was selected. */
  presetId?: string | null;
  /** Settings chosen for the next task, by option id (reset when the agent changes). */
  config: Record<string, string>;
  /** Thinking-level choices by model value for this provider. */
  thoughtLevels?: Record<string, Record<string, string>>;
  isolation: Isolation;
  /** The user picked `isolation`: otherwise a task runs in the local checkout. */
  isolationChosen?: boolean;
  /** `null`: the current branch. */
  base: string | null;
  /** Per-session MCP server enable/disable overrides (`server_name` -> `enabled`) for the next task. */
  mcpOverrides?: Record<string, boolean>;
}

/** Composer key of the New Task page; sessions use their task id. */
export const HOME = "home";

export type SessionLocation = "editor" | "toolWindow";

interface AgentsState {
  loaded: boolean;
  /** Why the tasks could not be loaded. */
  error: string | null;
  tasks: Map<string, AgentTask>;
  /** Tasks with unseen replies or status changes in this project. */
  unread: Set<string>;
  /** Entries of the tasks (and subagents) opened in this window, by `entriesKey`. */
  entries: Map<string, AgentEntry[]>;
  entryLoads: Map<string, { error: string | null }>;
  changes: Map<string, AgentChange[]>;
  /** The task's uncommitted changes and commits, when the Changes pane groups by commit. */
  groupedChanges: Map<string, AgentChanges>;
  /** Scroll position and follow-output preference by conversation, shared by both hosts. */
  scrollPositions: Map<string, { top: number; stick: boolean }>;
  providers: AgentProvider[];
  /** Whether an authoritative provider list has arrived for the current project/profile. */
  providersLoaded: boolean;
  presets: AgentPreset[];
  disabledProviders: string[];
  modelCatalogs: Map<string, AgentModelCatalog>;
  modelRequests: Set<string>;
  /** Last New Task discovery target, so another model never inherits its error/cooldown. */
  modelRequestTargets: Map<string, string | null>;
  /** The usage limits each agent last reported for its account, by provider. */
  limits: Map<string, AgentLimit[]>;
  draft: Draft;
  composers: Map<string, ComposerDraft>;
  /** The composer typed in last: where "Send to Agent" adds references. */
  lastComposer: string;
  /** First messages of past tasks, newest first (New Task page ↑). */
  history: string[];
  /** The user's groups and pins of the tool window's list. */
  organize: TaskOrganize;
  /** Project the organize state belongs to (its storage key); null until the tasks load. */
  organizeRoot: string | null;
  /** Sessions on this machine that no task holds yet (#312). */
  external: ExternalSession[];
  /** Why the external sessions could not be listed. */
  externalError: string | null;
  /** The Import Sessions from Other Apps dialog is open. */
  importOpen: boolean;
  /** External sessions being imported (`provider:sessionId`), so none is imported twice. */
  importing: ReadonlySet<string>;
  /** The composer asked to take focus (`seq` tells repeated requests apart). */
  focus: { key: string; seq: number } | null;
  /** Task shown inside the Agents tool window instead of an editor tab. */
  docked: string | null;
  sessionLocation: SessionLocation;
  lastTask: string | null;
  homeOpen: boolean;
  pinnedModels: string[];
  /** Whether messages carry the editor's current file and selection. */
  ideContext: boolean;
}

const DRAFT_KEY = "openidea.agents.draft.v2";
const HISTORY_KEY = "openidea.agents.history.v1";
const PRESETS_KEY = "openidea.agents.presets.v1";
const DISABLED_KEY = "openidea.agents.disabled.v1";
const ARGS_KEY = "openidea.agents.args.v1";
const HISTORY_SIZE = 50;
const SESSION_LOCATION_KEY = "openidea.agents.sessionLocation.v1";
const PINNED_MODELS_KEY = "openidea.agents.pinnedModels.v1";
const IDE_CONTEXT_KEY = "openidea.agents.ideContext.v1";

function load<T>(key: string, fallback: T): T {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(key) ?? "null") as T | null;
    return saved ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

const fallbackDraft: Draft = {
  provider: "claude",
  presetId: null,
  config: {},
  isolation: "local",
  base: null,
};

/**
 * The saved New Task settings. A worktree is used only when the user picked it: drafts
 * saved before that choice was recorded carried the old default (`worktree`) instead.
 */
export function savedDraft(saved: Partial<Draft>): Draft {
  const draft = { ...fallbackDraft, ...saved };
  return draft.isolationChosen ? draft : { ...draft, isolation: "local" };
}

/** Rewrite only ids in user selections; persisted task ids remain backend-owned. */
function loadSelection<T>(key: string, fallback: T, migrate: (saved: T) => T): T {
  const saved = load(key, fallback);
  if (Array.isArray(fallback) ? !Array.isArray(saved) : !saved || typeof saved !== "object" || Array.isArray(saved)) {
    return fallback;
  }
  try {
    const next = migrate(saved);
    if (JSON.stringify(saved) !== JSON.stringify(next)) save(key, next);
    return next;
  } catch {
    return fallback;
  }
}

function canonicalPreset(preset: AgentPreset): AgentPreset {
  return { ...preset, provider: legacyAgentId(preset.provider) };
}

export const useAgents = create<AgentsState>(() => ({
  loaded: false,
  error: null,
  tasks: new Map(),
  unread: new Set(),
  entries: new Map(),
  entryLoads: new Map(),
  changes: new Map(),
  groupedChanges: new Map(),
  providers: [],
  providersLoaded: false,
  presets: loadSelection<AgentPreset[]>(PRESETS_KEY, [], (presets) => presets.map(canonicalPreset)),
  disabledProviders: loadSelection<string[]>(DISABLED_KEY, [], (ids) => [...new Set(ids.map(legacyAgentId))]),
  limits: new Map(),
  modelCatalogs: new Map(),
  modelRequests: new Set(),
  modelRequestTargets: new Map(),
  // Fork: legacy agent ids in the saved draft are rewritten once; upstream's `savedDraft` rules apply.
  draft: loadSelection<Draft>(DRAFT_KEY, fallbackDraft, (draft) =>
    savedDraft({ ...draft, provider: legacyAgentId(draft.provider ?? fallbackDraft.provider) }),
  ),
  composers: new Map(),
  lastComposer: HOME,
  history: load<string[]>(HISTORY_KEY, []),
  organize: EMPTY_ORGANIZE,
  organizeRoot: null,
  external: [],
  externalError: null,
  importOpen: false,
  importing: new Set(),
  focus: null,
  docked: null,
  sessionLocation: load<unknown>(SESSION_LOCATION_KEY, null) === "toolWindow" ? "toolWindow" : "editor",
  lastTask: null,
  homeOpen: false,
  pinnedModels: load<string[]>(PINNED_MODELS_KEY, []),
  ideContext: load<boolean>(IDE_CONTEXT_KEY, true),
  scrollPositions: new Map(),
}));

export function togglePinnedModel(modelValue: string) {
  const current = useAgents.getState().pinnedModels;
  const next = current.includes(modelValue) ? current.filter((m) => m !== modelValue) : [...current, modelValue];
  useAgents.setState({ pinnedModels: next });
  save(PINNED_MODELS_KEY, next);
}

export function updateDraft(patch: Partial<Draft>) {
  const current = useAgents.getState().draft;
  if (patch.provider && patch.provider !== current.provider) draftGeneration++;
  const draft = {
    ...current,
    ...(patch.provider && patch.provider !== current.provider ? { thoughtLevels: {} } : {}),
    ...patch,
  };
  draft.provider = legacyAgentId(draft.provider);
  useAgents.setState({ draft });
  save(DRAFT_KEY, draft);
}

/**
 * Builds a draft `config` map from a preset's model and mode for `provider`. The preset's effort is not
 * stored here: it is a per-model option, which `draftConfig` resolves for the selected model.
 */
export function presetConfigFor(
  preset: Pick<AgentPreset, "model" | "mode">,
  provider?: AgentProvider,
): Record<string, string> {
  const config: Record<string, string> = {};
  const modelId = provider?.config.find((c) => c.category === "model" || c.id === "model")?.id ?? "model";
  const modeId = provider?.config.find((c) => c.category === "mode" || c.id === "mode")?.id ?? "mode";
  if (preset.model.trim()) config[modelId] = preset.model.trim();
  if (preset.mode.trim()) config[modeId] = preset.mode.trim();
  return config;
}

/**
 * The effort of the draft's active preset (fork: agent presets). `draftConfig` applies it to the selected
 * model's thinking-level option after a manual pick and before the Settings default, so it reaches the task
 * whatever the option's id and even when the model's levels arrive after the preset was applied.
 */
function activePresetEffort(draft: Draft): string | undefined {
  if (!draft.presetId) return undefined;
  const preset = useAgents.getState().presets.find((p) => p.id === draft.presetId && p.provider === draft.provider);
  return preset?.effort.trim() || undefined;
}

/** Selects `preset`: its model and mode replace the draft's settings, and earlier effort picks are dropped. */
function selectPreset(preset: AgentPreset) {
  const prov = useAgents.getState().providers.find((p) => p.id === preset.provider);
  updateDraft({
    provider: preset.provider,
    presetId: preset.id,
    config: presetConfigFor(preset, prov),
    thoughtLevels: {},
  });
}

export function savePresets(presets: AgentPreset[]) {
  presets = presets.map(canonicalPreset);
  useAgents.setState({ presets });
  save(PRESETS_KEY, presets);
  const { draft } = useAgents.getState();
  if (draft.presetId) {
    const active = presets.find((p) => p.id === draft.presetId);
    if (!active) updateDraft({ presetId: null });
    else selectPreset(active);
  }
}

export function applyPreset(presetId: string | null) {
  if (!presetId) {
    updateDraft({ presetId: null });
    return;
  }
  const preset = useAgents.getState().presets.find((p) => p.id === presetId);
  if (preset) selectPreset(preset);
}

export function toggleProviderEnabled(providerId: string, enabled?: boolean) {
  providerId = legacyAgentId(providerId);
  const current = new Set(useAgents.getState().disabledProviders);
  const shouldEnable = enabled ?? current.has(providerId);
  if (shouldEnable) current.delete(providerId);
  else current.add(providerId);
  const disabledProviders = [...current];
  useAgents.setState({ disabledProviders });
  save(DISABLED_KEY, disabledProviders);
}

/** Splits args as typed in the editor; backslashes in Windows paths stay literal. */
export function parseCliArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && raw[i + 1] === '"') cur += raw[++i]!;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) {
        out.push(cur);
        cur = "";
        started = false;
      }
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** Quotes values without changing Windows paths or losing empty arguments. */
export function formatCliArgs(args: readonly string[]): string {
  return args
    .map((arg) => {
      if (/^[^\s'"\\]+$/.test(arg)) return arg;
      if (!arg.includes("\\")) return `"${arg.replaceAll('"', '\\"')}"`;
      return `'${arg.replaceAll("'", `'"'"'`)}'`;
    })
    .join(" ");
}

interface LegacyArgs {
  raw: string;
  entries: Record<string, unknown>;
}

function readLegacyArgs(): LegacyArgs | null {
  try {
    const raw = globalThis.localStorage?.getItem(ARGS_KEY);
    if (raw === null || raw === undefined) return null;
    const entries: unknown = JSON.parse(raw);
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) return null;
    return { raw, entries: entries as Record<string, unknown> };
  } catch {
    // Keep unreadable legacy storage intact for recovery.
    return null;
  }
}

/** Compare before writing: another window may have edited its pending import. */
function saveLegacyProgress(snapshot: LegacyArgs): boolean {
  try {
    if (globalThis.localStorage?.getItem(ARGS_KEY) !== snapshot.raw) return false;
    if (Object.keys(snapshot.entries).length) {
      snapshot.raw = JSON.stringify(snapshot.entries);
      globalThis.localStorage?.setItem(ARGS_KEY, snapshot.raw);
    } else {
      globalThis.localStorage?.removeItem(ARGS_KEY);
    }
    return true;
  } catch {
    return false;
  }
}

// Imports and explicit edits share one queue so an older import cannot finish after a user edit.
let argsWrites: Promise<unknown> = Promise.resolve();
let explicitArgsRevision = 0;
function queueArgsWrite<T>(write: () => Promise<T>): Promise<T> {
  const next = argsWrites.then(write, write);
  argsWrites = next.catch(() => {});
  return next;
}

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((arg, i) => arg === b[i]);
}

/** Import only unambiguous legacy values, leaving unknown or conflicting entries pending. */
async function importLegacyArgs(initial: AgentProvider[]): Promise<AgentProvider[]> {
  if (!isTauri() || !readLegacyArgs()) return initial;
  return queueArgsWrite(async () => {
    const pending = readLegacyArgs();
    // A queued explicit save may already have completed the import.
    let providers: AgentProvider[];
    try {
      providers = await call(commands.agentProviders());
    } catch {
      return initial;
    }
    if (!pending) return providers;
    const groups = new Map<string, Array<[string, unknown]>>();
    for (const entry of Object.entries(pending.entries)) {
      const id = legacyAgentId(entry[0]);
      const group = groups.get(id) ?? [];
      group.push(entry);
      groups.set(id, group);
    }
    for (const [id, entries] of groups) {
      const provider = providers.find((p) => p.id === id);
      if (!provider || entries.some(([, raw]) => typeof raw !== "string")) continue;
      const values = entries.map(([, raw]) =>
        parseCliArgs(raw as string)
          .map((arg) => arg.trim())
          .filter(Boolean),
      );
      const args = values[0]!;
      if (values.some((value) => !sameArgs(value, args))) continue;
      const existing = provider.extraArgs ?? [];
      // Server settings are authoritative, including args migrated from on-disk files.
      if (existing.length && !sameArgs(existing, args)) continue;
      if (!sameArgs(existing, args)) {
        try {
          providers = await call(commands.agentSetArgs(id, args));
        } catch {
          continue;
        }
      }
      for (const [oldId] of entries) delete pending.entries[oldId];
      if (!saveLegacyProgress(pending)) break;
    }
    // An empty legacy object needs no writes to the backend.
    if (!Object.keys(pending.entries).length) saveLegacyProgress(pending);
    return providers;
  });
}

/** Saves only to the backend; the returned provider list carries the stored extraArgs. */
export async function setProviderArgs(providerId: string, rawArgs: string): Promise<void> {
  const id = legacyAgentId(providerId);
  const args = parseCliArgs(rawArgs.trim());
  await queueArgsWrite(async () => {
    const providers = await call(commands.agentSetArgs(id, args));
    explicitArgsRevision++;
    useAgents.setState({ providers, providersLoaded: true });
    // An explicit edit/clear resolves legacy values for this id, even when they conflicted.
    const pending = readLegacyArgs();
    if (!pending) return;
    for (const oldId of Object.keys(pending.entries)) {
      if (legacyAgentId(oldId) === id) delete pending.entries[oldId];
    }
    saveLegacyProgress(pending);
  });
}

/** Prepends a preset's injected instructions to the first prompt when present. */
export function withInjectedInstructions(promptText: string, instructions?: string): string {
  const trimmed = instructions?.trim();
  if (!trimmed) return promptText;
  return `${trimmed}\n\n${promptText}`;
}

/** What Settings › Agents says new tasks of `provider` start with, by option id. */
export const providerDefaults = (provider: string | undefined): Record<string, string> =>
  (provider && useProject.getState().settings?.agents?.defaults?.[provider]) || {};

/**
 * New Task settings use the authoritative catalog, retaining an explicitly selected
 * model even if it disappears so the user must choose its replacement.
 */
export function draftConfig(
  provider: AgentProvider | undefined,
  draft: Draft,
  defaults: Record<string, string> = providerDefaults(provider?.id),
): AgentConfigOption[] {
  const catalog = provider && useAgents.getState().modelCatalogs.get(provider.id);
  const offered = catalog?.config ?? provider?.config ?? [];
  const priorModel = provider?.config.find((o) => o.category === "model");
  const source =
    priorModel && draft.config[priorModel.id] !== undefined && !offered.some((o) => o.category === "model")
      ? [...offered, { ...priorModel, values: [] }]
      : offered;
  const config = source
    .filter((o) => !isPerModelOption(o))
    .map((o) => {
      const explicit = draft.config[o.id];
      const choice = explicit ?? defaults[o.id];
      return {
        ...o,
        defaultValue: o.defaultValue ?? o.current,
        current:
          o.category === "model" && explicit !== undefined
            ? explicit
            : choice !== undefined && o.values.some((v) => v.value === choice)
              ? choice
              : o.current,
      };
    });
  const model = config.find((o) => o.category === "model")?.current;
  if (model) {
    // Fork: an active preset's effort, when this model offers it.
    const presetEffort = activePresetEffort(draft);
    config.push(
      ...((catalog ?? provider)?.thoughtLevels?.[model] ?? []).map((o) => {
        const preset =
          o.category === "thought_level" && presetEffort && o.values.some((v) => v.value === presetEffort)
            ? presetEffort
            : undefined;
        const choice = draft.thoughtLevels?.[model]?.[o.id] ?? preset ?? defaults[o.id];
        return {
          ...o,
          defaultValue: o.defaultValue ?? o.current,
          current: choice !== undefined && o.values.some((v) => v.value === choice) ? choice : o.current,
        };
      }),
    );
  }
  return config;
}

export function setDraftOption(id: string, value: string) {
  const { draft, providers } = useAgents.getState();
  const config = draftConfig(
    providers.find((p) => p.id === draft.provider),
    draft,
  );
  const model = config.find((o) => o.category === "model")?.current;
  const target = config.find((o) => o.id === id);
  if (model && target && isPerModelOption(target)) {
    updateDraft({
      thoughtLevels: {
        ...draft.thoughtLevels,
        [model]: { ...draft.thoughtLevels?.[model], [id]: value },
      },
    });
  } else {
    updateDraft({ config: { ...draft.config, [id]: value } });
  }
}

export const composerDraft = (key: string) => useAgents.getState().composers.get(key) ?? emptyDraft();

export function updateComposer(key: string, patch: Partial<ComposerDraft>) {
  useAgents.setState((s) => ({
    composers: new Map(s.composers).set(key, {
      ...(s.composers.get(key) ?? emptyDraft()),
      ...patch,
    }),
    lastComposer: key,
  }));
}

/** An acknowledgement consumes only the submitted revision, in the same project connection. */
function clearSubmittedComposer(key: string, submitted: ComposerDraft, started: number) {
  useAgents.setState((s) =>
    generation === started && s.composers.get(key) === submitted
      ? { composers: new Map(s.composers).set(key, emptyDraft()) }
      : s,
  );
}

/** Session tabs on screen; a task can be shown in more than one split. */
const visible = new Map<string, number>();
const windowFocused = () => document.visibilityState !== "hidden" && document.hasFocus();
const viewing = (task: string) => visible.has(task) && windowFocused();

function setUnread(task: string, value: boolean) {
  const s = useAgents.getState();
  if (s.unread.has(task) === value) return;
  const unread = new Set(s.unread);
  if (value) unread.add(task);
  else unread.delete(task);
  useAgents.setState({ unread });
}

function markUnread(task: string) {
  const current = useAgents.getState().tasks.get(task);
  if (current && current.status !== "archived" && !viewing(task) && !quietTasks.has(task)) setUnread(task, true);
}

/** Tasks the IDE runs on its own account (a generated commit message): no notifications, no unread mark. */
const quietTasks = new Set<string>();

export function runQuietly(task: string): () => void {
  quietTasks.add(task);
  setUnread(task, false);
  return () => void quietTasks.delete(task);
}

export function markVisible(task: string): () => void {
  visible.set(task, (visible.get(task) ?? 0) + 1);
  const read = () => {
    if (viewing(task)) setUnread(task, false);
  };
  read();
  window.addEventListener("focus", read);
  document.addEventListener("visibilitychange", read);
  return () => {
    const count = (visible.get(task) ?? 1) - 1;
    if (count) visible.set(task, count);
    else visible.delete(task);
    window.removeEventListener("focus", read);
    document.removeEventListener("visibilitychange", read);
  };
}

let generation = 0;
let draftGeneration = 0;
const modelFlights = new Map<string, { launch: string; generation: number; draftGeneration: number }>();

const selectedProvider = () => {
  const { providers, draft } = useAgents.getState();
  return providers.find((p) => p.id === draft.provider) ?? providers[0];
};

const launchKey = (provider: AgentProvider) =>
  JSON.stringify([provider.program, provider.args, provider.env, provider.installed]);

function applyModelCatalog(catalog: AgentModelCatalog) {
  useAgents.setState((s) => {
    const previous = s.modelCatalogs.get(catalog.provider);
    const model = (previous?.config ?? s.providers.find((p) => p.id === catalog.provider)?.config)?.find(
      (o) => o.category === "model",
    );
    const config =
      model && !catalog.config.some((o) => o.category === "model")
        ? [...catalog.config, { ...model, current: null, values: [] }]
        : catalog.config;
    return { modelCatalogs: new Map(s.modelCatalogs).set(catalog.provider, { ...catalog, config }) };
  });
}

/** Refreshes only the New Task agent; discovery failures stay beside the cached choices. */
export async function refreshModels(
  provider = selectedProvider()?.id,
  force = true,
  model?: string | null,
): Promise<void> {
  const selected = selectedProvider();
  if (!provider || !selected?.installed || selected.id !== provider || useProject.getState().project?.trusted === false)
    return;
  const state = useAgents.getState();
  const catalog = state.modelCatalogs.get(provider);
  model ??= draftConfig(selected, state.draft).find((o) => o.category === "model")?.current ?? null;
  const missingModelSettings =
    model !== null && !Object.hasOwn(catalog?.thoughtLevels ?? selected.thoughtLevels ?? {}, model);
  const requestTarget = state.modelRequestTargets.get(provider);
  const launch = launchKey(selected);
  const pending = modelFlights.get(provider);
  if (
    (pending?.launch === launch && pending.generation === generation && pending.draftGeneration === draftGeneration) ||
    catalog?.refreshing ||
    (force &&
      (requestTarget === undefined || requestTarget === model || (!missingModelSettings && !catalog?.error)) &&
      catalog?.retryAtMs != null &&
      catalog.retryAtMs > Date.now())
  )
    return;
  const gen = generation;
  const draftGen = draftGeneration;
  const root = useProject.getState().project?.root;
  const flight = { launch, generation: gen, draftGeneration: draftGen };
  modelFlights.set(provider, flight);
  useAgents.setState((s) => ({
    modelRequests: new Set(s.modelRequests).add(provider),
    modelRequestTargets: new Map(s.modelRequestTargets).set(provider, model),
  }));
  const current = () =>
    gen === generation &&
    root === useProject.getState().project?.root &&
    draftGen === draftGeneration &&
    selectedProvider()?.id === provider &&
    launchKey(selectedProvider()!) === launch;
  try {
    const result = await call(commands.agentRefreshModels(provider, force, model));
    // A streamed status/completion is newer than the snapshot returned by the command.
    if (current() && useAgents.getState().modelCatalogs.get(provider) === catalog) applyModelCatalog(result);
  } catch (e) {
    if (current() && useAgents.getState().modelCatalogs.get(provider) === catalog)
      applyModelCatalog({
        provider,
        config: catalog?.config ?? selected.config,
        thoughtLevels: catalog?.thoughtLevels ?? selected.thoughtLevels ?? {},
        refreshedAtMs: catalog?.refreshedAtMs ?? null,
        retryAtMs: catalog?.retryAtMs ?? null,
        refreshing: false,
        error: e instanceof Error ? e.message : String(e),
      });
  } finally {
    if (modelFlights.get(provider) === flight) {
      modelFlights.delete(provider);
      useAgents.setState((s) => {
        const modelRequests = new Set(s.modelRequests);
        modelRequests.delete(provider);
        return { modelRequests };
      });
    }
  }
}

/** Subscribes this window to the project's agents (again after the project changed). */
export async function connect(): Promise<void> {
  if (!isTauri()) return;
  const gen = ++generation;
  const argsRevision = explicitArgsRevision;
  const channel = new Channel<AgentEvent>();
  channel.onmessage = (e) => {
    if (gen === generation) onEvent(e);
  };
  let tasks: AgentTask[], providers: AgentProvider[];
  try {
    [tasks, providers] = await Promise.all([call(commands.agentSubscribe(channel)), call(commands.agentProviders())]);
  } catch (e) {
    if (gen === generation)
      useAgents.setState({
        loaded: true,
        error: e instanceof Error ? e.message : String(e),
      });
    return;
  }
  if (gen !== generation) return;
  providers = await importLegacyArgs(providers);
  if (gen !== generation) return;
  const organizeRoot = useProject.getState().project?.root ?? null;
  useAgents.setState({
    loaded: true,
    error: null,
    tasks: new Map(tasks.map((t) => [t.id, t])),
    entries: new Map(),
    entryLoads: new Map(),
    changes: new Map(),
    groupedChanges: new Map(),
    providers: argsRevision === explicitArgsRevision ? providers : useAgents.getState().providers,
    providersLoaded: true,
    organizeRoot,
    organize: pruneOrganize(loadOrganize(organizeRoot), tasks),
  });
  notifyTabTitlesChanged();
  // Restored tabs of tasks deleted meanwhile close, like editors of deleted files.
  const editors = editorService();
  for (const t of editors.openTabs?.() ?? []) {
    const task = (t.input.data as { task?: string } | undefined)?.task;
    if (t.input.kind === SESSION_KIND && task && !useAgents.getState().tasks.has(task))
      await editors.closeInput?.(t.input.key);
  }
}

type EntryEvent = Extract<AgentEvent, { type: "entry" | "append" }>;

/** Entry events that arrived while their conversation loaded, applied on top of the copy it loads. */
const arrivedWhileLoading = new Map<string, EntryEvent[]>();
/** Whether the message each task streams now is the agent's reply, known without its conversation. */
const streamingReply = new Map<string, { index: number; reply: boolean }>();

/** `entries` with the event applied; `null` when the copy can't take it. */
function applyEntryEvent(entries: AgentEntry[], e: EntryEvent): AgentEntry[] | null {
  if (e.type === "append") return appendEntry(entries, e.index, e.from, e.text);
  const have = entries[e.index];
  // Sent before the loaded copy was read: that copy already holds more of the message.
  if (
    have &&
    (have.type === "agent" || have.type === "thought") &&
    e.entry.type === have.type &&
    have.text.length > e.entry.text.length &&
    have.text.startsWith(e.entry.text)
  )
    return entries;
  return upsertEntry(entries, e.index, e.entry);
}

function onEntryEvent(s: AgentsState, e: EntryEvent) {
  const key = entriesKey(e.task, e.subagent);
  if (s.entryLoads.get(key)?.error === null) {
    arrivedWhileLoading.set(key, [...(arrivedWhileLoading.get(key) ?? []), e]);
    return;
  }
  const current = s.entries.get(key);
  if (!current) return;
  const next = applyEntryEvent(current, e);
  if (!next) void loadEntries(e.task, e.subagent);
  else if (next !== current) useAgents.setState({ entries: new Map(s.entries).set(key, next) });
}

export function disconnect() {
  generation++;
  arrivedWhileLoading.clear();
  streamingReply.clear();
  modelFlights.clear();
  resetAllAgentFontZoom();
  useAgents.setState({
    loaded: false,
    providersLoaded: false,
    error: null,
    tasks: new Map(),
    unread: new Set(),
    entries: new Map(),
    entryLoads: new Map(),
    changes: new Map(),
    groupedChanges: new Map(),
    modelCatalogs: new Map(),
    modelRequests: new Set(),
    modelRequestTargets: new Map(),
    organize: EMPTY_ORGANIZE,
    organizeRoot: null,
    docked: null,
    lastTask: null,
    homeOpen: false,
    external: [],
    externalError: null,
    importOpen: false,
    importing: new Set(),
    scrollPositions: new Map(),
  });
}

function onEvent(e: AgentEvent) {
  const s = useAgents.getState();
  switch (e.type) {
    case "task": {
      const prev = s.tasks.get(e.task.id);
      useAgents.setState({ tasks: new Map(s.tasks).set(e.task.id, e.task) });
      if (prev && (prev.title !== e.task.title || prev.status !== e.task.status)) notifyTabTitlesChanged();
      if (e.task.status === "archived") setUnread(e.task.id, false);
      if (prev?.status !== e.task.status && !isBusy(e.task.status)) {
        void refreshChanges(e.task.id);
        void refreshProviders();
      }
      break;
    }
    case "attention": {
      markUnread(e.task);
      notifyAttention(e.task, e.reason);
      break;
    }
    case "removed": {
      const tasks = new Map(s.tasks);
      tasks.delete(e.id);
      const composers = new Map(s.composers);
      composers.delete(e.id);
      const unread = new Set(s.unread);
      unread.delete(e.id);
      // A deleted task leaves its group and the pinned area.
      const organize = pruneOrganize(s.organize, tasks.values());
      if (organize !== s.organize) saveOrganize(s.organizeRoot, organize);
      useAgents.setState({
        tasks,
        composers,
        unread,
        organize,
        ...(s.docked === e.id ? { docked: null } : {}),
      });
      clearAgentTaskFontZoom(sessionKey(e.id));
      void editorService().closeInput?.(sessionKey(e.id));
      break;
    }
    case "truncated": {
      const current = s.entries.get(e.task);
      if (current)
        useAgents.setState({
          entries: new Map(s.entries).set(e.task, current.slice(0, e.length)),
        });
      scheduleChanges(e.task);
      break;
    }
    case "modelCatalog": {
      if (s.providers.some((p) => p.id === e.catalog.provider)) applyModelCatalog(e.catalog);
      break;
    }
    case "providers": {
      void refreshProviders();
      break;
    }
    case "limits": {
      useAgents.setState({
        limits: new Map(s.limits).set(e.provider, e.limits),
      });
      break;
    }
    case "entry": {
      if (
        !e.subagent &&
        ((e.entry.type === "agent" && e.entry.text.trim()) ||
          e.entry.type === "error" ||
          (e.entry.type === "permission" && e.entry.chosen === null))
      ) {
        markUnread(e.task);
      }
      if (!e.subagent) streamingReply.set(e.task, { index: e.index, reply: e.entry.type === "agent" });
      onEntryEvent(s, e);
      if (e.entry.type === "tool" && e.entry.status === "completed" && e.entry.diffs.length) {
        scheduleChanges(e.task);
      }
      break;
    }
    case "append": {
      if (!e.subagent && e.text.trim()) {
        const shown = s.entries.get(entriesKey(e.task, null))?.[e.index];
        const streaming = streamingReply.get(e.task);
        if (shown ? shown.type === "agent" : streaming?.index === e.index && streaming.reply) markUnread(e.task);
      }
      onEntryEvent(s, e);
      break;
    }
  }
}

/** In-app balloon for an Attention event; OS delivery goes through the general balloon path. */
function notifyAttention(taskId: string, reason: "finished" | "input" | "failed") {
  if (viewing(taskId) || quietTasks.has(taskId)) return;
  const task = useAgents.getState().tasks.get(taskId);
  const title = task?.title ?? "Agent";
  const body =
    reason === "input"
      ? "Waiting for your answer"
      : reason === "failed"
        ? (task?.error ?? "The agent stopped")
        : "Finished";
  notifications().notify({
    level: reason === "failed" ? "error" : "info",
    title,
    body,
    key: `agent:${taskId}`,
    group: "tools",
    sticky: reason !== "finished",
    actions: [
      {
        label: reason === "finished" ? "Review" : "Open",
        run: () => openTask(taskId),
      },
    ],
  });
}

/** Loads the entries of the task's conversation, or of its subagent `subagent`'s. */
export async function loadEntries(task: string, subagent: string | null = null): Promise<void> {
  const key = entriesKey(task, subagent);
  if (useAgents.getState().entryLoads.get(key)?.error === null) return;
  const load = { error: null };
  useAgents.setState((s) => ({
    entryLoads: new Map(s.entryLoads).set(key, load),
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const entries = await Promise.race([
      call(commands.agentEntries(task, subagent)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(tx("Loading the conversation timed out. Try again."))), 35_000);
      }),
    ]);
    if (useAgents.getState().entryLoads.get(key) !== load) return;
    let loaded = entries;
    for (const event of arrivedWhileLoading.get(key) ?? []) loaded = applyEntryEvent(loaded, event) ?? loaded;
    arrivedWhileLoading.delete(key);
    useAgents.setState((s) => {
      const entryLoads = new Map(s.entryLoads);
      entryLoads.delete(key);
      return { entries: new Map(s.entries).set(key, loaded), entryLoads };
    });
  } catch (e) {
    if (useAgents.getState().entryLoads.get(key) !== load) return;
    arrivedWhileLoading.delete(key);
    const error = (e instanceof Error ? e.message : String(e)).trim() || tx("Unknown error");
    useAgents.setState((s) => ({
      entryLoads: new Map(s.entryLoads).set(key, { error }),
    }));
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshChanges(task: string): Promise<void> {
  // Local tasks have no commits of their own to group: the flat list is their only view.
  const grouped =
    useChangesOptions.getState().groupByCommit && useAgents.getState().tasks.get(task)?.isolation === "worktree";
  if (grouped) {
    try {
      const review = await call(commands.agentGroupedChanges(task));
      useAgents.setState((s) => ({
        groupedChanges: new Map(s.groupedChanges).set(task, review),
      }));
    } catch {
      // The worktree is gone or not a repository: nothing to list.
      useAgents.setState((s) => ({
        groupedChanges: new Map(s.groupedChanges).set(task, { uncommitted: [], commits: [] }),
      }));
    }
    return;
  }
  try {
    const changes = await call(commands.agentChanges(task));
    useAgents.setState((s) => ({
      changes: new Map(s.changes).set(task, changes),
    }));
  } catch {
    // The worktree is gone or not a repository: nothing to list.
    useAgents.setState((s) => ({ changes: new Map(s.changes).set(task, []) }));
  }
}

/** Rollback: the task's changed files `relPaths` (all with `null`) back as `view` compares them. */
export async function rollbackChanges(
  task: string,
  relPaths: string[] | null,
  view: AgentChangesView = "sinceStart",
): Promise<void> {
  try {
    await call(commands.agentRollbackChanges(task, relPaths, view));
  } finally {
    await refreshChanges(task);
  }
}

/** Copies a worktree task's changed files into the local checkout, uncommitted. */
export async function acceptChanges(task: string, relPaths: string[] | null): Promise<AgentAcceptOutcome> {
  try {
    return await call(commands.agentAcceptChanges(task, relPaths));
  } finally {
    await refreshChanges(task);
  }
}

const pendingChanges = new Map<string, ReturnType<typeof setTimeout>>();
/** Reloads the task's changes after a short pause (tool diffs, commits landing). */
export function scheduleChanges(task: string) {
  if (pendingChanges.has(task)) return;
  pendingChanges.set(
    task,
    setTimeout(() => {
      pendingChanges.delete(task);
      void refreshChanges(task);
    }, 500),
  );
}

/** Reloads the agent list (custom and registry agents are re-read). */
export async function refreshProviders() {
  const gen = generation;
  const argsRevision = explicitArgsRevision;
  const root = useProject.getState().project?.root;
  const fetched = await call(commands.agentProviders()).catch(() => null);
  if (!fetched || gen !== generation || root !== useProject.getState().project?.root) return;
  // Fork: legacy per-agent arguments are imported first; an explicit edit meanwhile wins.
  const providers = await importLegacyArgs(fetched);
  if (gen !== generation || argsRevision !== explicitArgsRevision || root !== useProject.getState().project?.root)
    return;
  useAgents.setState((s) => {
    const modelCatalogs = new Map(s.modelCatalogs);
    const modelRequestTargets = new Map(s.modelRequestTargets);
    for (const [id] of modelCatalogs) {
      const previous = s.providers.find((p) => p.id === id);
      const provider = providers.find((p) => p.id === id);
      if (!provider || (previous && launchKey(previous) !== launchKey(provider))) {
        modelCatalogs.delete(id);
        modelRequestTargets.delete(id);
      }
    }
    return { providers, providersLoaded: true, modelCatalogs, modelRequestTargets };
  });
}

export const NO_COMMANDS: readonly AgentCommand[] = [];

/**
 * Slash commands to complete: what the agent offered (`offered`; fetched again when it
 * changes) plus, for Claude Code, the skills and custom commands on disk. Without `task`,
 * those of the project.
 */
export function useAgentCommands(
  provider: string | undefined,
  task: string | null,
  offered: readonly AgentCommand[],
): readonly AgentCommand[] {
  const [found, setFound] = useState<{
    for: unknown[];
    list: readonly AgentCommand[];
  } | null>(null);
  useEffect(() => {
    if (!provider || !isTauri()) return;
    let alive = true;
    call(commands.agentCommands(provider, task))
      .then((list) => alive && setFound({ for: [provider, task, offered], list }))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [provider, task, offered]);
  // Until the list for these arguments arrives, what the agent offered.
  const current = found && found.for[0] === provider && found.for[1] === task && found.for[2] === offered;
  return current ? found.list : offered;
}

export function openTask(task: string) {
  if (useAgents.getState().sessionLocation === "toolWindow") {
    showDockedTask(task);
    return;
  }
  useAgents.setState({ lastTask: task, homeOpen: false, lastComposer: task });
  openTaskInEditor(task);
}

function openTaskInEditor(task: string) {
  // The title rides along so a restored tab has it before the tasks load.
  const title = useAgents.getState().tasks.get(task)?.title;
  void editorService().openInput({ kind: SESSION_KIND, key: sessionKey(task), data: { task, title } }, { focus: true });
}

function showDockedTask(task: string) {
  useAgents.setState({
    docked: task,
    lastTask: task,
    homeOpen: false,
    lastComposer: task,
  });
  toolWindowService().show(TOOL_WINDOW, true);
  void editorService().closeInput?.(sessionKey(task));
}

function saveSessionLocation(location: SessionLocation) {
  useAgents.setState({ sessionLocation: location });
  save(SESSION_LOCATION_KEY, location);
  if (location === "toolWindow") {
    for (const { input } of editorService().openTabs?.() ?? []) {
      if (input.kind === SESSION_KIND || input.kind === HOME_KIND) void editorService().closeInput?.(input.key);
    }
  }
}

/** Conversation placement is an Agents-wide preference, shared by every task. */
export function setSessionLocation(location: SessionLocation) {
  const s = useAgents.getState();
  if (s.sessionLocation === location) return;
  const active = editorService().activeInput?.();
  const activeTask = active?.kind === SESSION_KIND ? (active.data as { task: string }).task : null;
  const home = s.homeOpen || active?.kind === HOME_KIND;
  const task =
    s.docked ??
    activeTask ??
    (s.lastTask && s.tasks.has(s.lastTask) ? s.lastTask : null) ??
    [...s.tasks.values()]
      .filter((t) => t.status !== "archived")
      .sort((a, b) => (b.updatedMs ?? b.createdMs ?? 0) - (a.updatedMs ?? a.createdMs ?? 0))[0]?.id;
  saveSessionLocation(location);
  useAgents.setState({ docked: null, homeOpen: false });
  if (home) {
    openHome();
  } else if (task) {
    openTask(task);
  } else if (location === "toolWindow") {
    openHome();
  }
}

/** Dragging a session into the tool window selects the same placement for other tasks. */
export function dockTask(task: string) {
  saveSessionLocation("toolWindow");
  showDockedTask(task);
}

export function undockTask() {
  setSessionLocation("editor");
}

/** An explicit editor drop also updates where subsequent sessions open. */
export function openTaskInEditorLocation(task: string) {
  saveSessionLocation("editor");
  useAgents.setState({ docked: null, homeOpen: false });
  openTask(task);
}

/**
 * Closes the agent task tab that is active in the editor; the task keeps running and stays in the
 * Agents tool window. `null` when the active tab isn't an agent task, `false` when closing was cancelled.
 */
export function closeActiveTask(): Promise<boolean> | null {
  const active = editorService().activeInput?.();
  if (active?.kind !== SESSION_KIND) return null;
  return editorService().closeInput?.(active.key) ?? Promise.resolve(false);
}

/** Close Agent Task, then the New Task page, unless closing was cancelled. */
export async function closeAndNewTask() {
  if ((await closeActiveTask()) === false) return;
  openHome();
}

/** Opens the New Task page; `prompt` pre-fills it. */
export function openHome(prompt?: string) {
  const project = useProject.getState().project;
  useAgents.setState({ lastComposer: HOME });
  if (project?.workspace) {
    const previous = useAgents.getState().draft.projectRoot;
    const projectRoot = defaultTaskProject(project, editorService().activePath(), previous);
    updateDraft({
      projectRoot,
      ...(projectRoot !== previous ? { base: null } : {}),
    });
  }
  if (prompt !== undefined) updateComposer(HOME, { text: prompt });
  if (useAgents.getState().sessionLocation === "toolWindow") {
    useAgents.setState({ docked: null, homeOpen: true });
    toolWindowService().show(TOOL_WINDOW, true);
    void editorService().closeInput?.(HOME_KEY);
    return;
  }
  void editorService().openInput({ kind: HOME_KIND, key: HOME_KEY, data: {} }, { focus: true });
}

/** Transient catalog intent; editor inputs contain no commands to replay after restoration. */
export const useCatalogOverlay = create<{
  input: { data?: unknown } | null;
  presetsRequested: boolean;
}>(() => ({ input: null, presetsRequested: false }));

export function closeCatalogOverlay() {
  useCatalogOverlay.setState({ input: null, presetsRequested: false });
}

export function consumeCatalogPresetsRequest(): boolean {
  if (!useCatalogOverlay.getState().presetsRequested) return false;
  useCatalogOverlay.setState({ presetsRequested: false });
  return true;
}

/** Opens the catalog in the current project, or above Welcome and LightEdit. */
export function openCatalog(openPresets = false) {
  if (!useAgents.getState().providers.length && isTauri()) void refreshProviders();
  if (!useProject.getState().project) {
    useCatalogOverlay.setState({ input: {}, presetsRequested: openPresets });
    return;
  }
  useCatalogOverlay.setState({ input: null, presetsRequested: openPresets });
  void editorService().openInput({ kind: CATALOG_KIND, key: CATALOG_KEY }, { focus: true });
}

/** `isolation` overrides the draft's (a project without git can only use the local checkout). */
export async function startTask(
  isolation: Isolation = useAgents.getState().draft.isolation,
  projectRoot: string | null = null,
): Promise<void> {
  const { draft, providers, presets, disabledProviders } = useAgents.getState();
  const composer = composerDraft(HOME);
  if (
    !canSend(composer) ||
    disabledProviders.includes(draft.provider) ||
    !providers.some((p) => p.id === draft.provider)
  )
    return;
  // Fork: a preset's instructions go before the first prompt (backend `instructions`).
  const activePreset = draft.presetId
    ? presets.find((p) => p.id === draft.presetId && p.provider === draft.provider)
    : undefined;
  const instructions = activePreset?.instructions?.trim() || null;
  const started = generation;
  const options = draftConfig(
    providers.find((p) => p.id === draft.provider),
    draft,
  );
  if (
    options.some(
      (o) =>
        o.category === "model" &&
        draft.config[o.id] !== undefined &&
        !o.values.some((v) => v.value === draft.config[o.id]),
    )
  )
    return;
  const askForApprovals = useProject.getState().settings?.agents?.newTaskApprovals === "ask";
  const defaults = {
    ...cursorModelDefaults(draft.provider, options),
    ...(askForApprovals ? {} : bypassDefaults(options)),
    ...providerDefaults(draft.provider),
  };
  const config = options.flatMap((o) => {
    const value =
      o.category === "model" || isPerModelOption(o) ? o.current : (draft.config[o.id] ?? defaults[o.id] ?? null);
    return value !== null && o.values.some((v) => v.value === value) ? [{ id: o.id, value }] : [];
  });
  try {
    const task = await call(
      commands.agentCreate({
        projectRoot,
        prompt: promptOf(HOME, composer),
        provider: draft.provider,
        config,
        isolation,
        base: isolation === "worktree" ? draft.base : null,
        mcpOverrides: draft.mcpOverrides ?? {},
        instructions,
      }),
    );
    if (generation !== started) return;
    // Its events can arrive before this reply: keep the newer state they carried.
    useAgents.setState((s) => ({
      tasks: s.tasks.has(task.id) ? s.tasks : new Map(s.tasks).set(task.id, task),
      entries: new Map(s.entries).set(task.id, s.entries.get(task.id) ?? []),
    }));
    updateDraft({ projectRoot });
    remember(composer.text.trim());
    clearSubmittedComposer(HOME, composer, started);
    const closed = await editorService().closeInput?.(HOME_KEY);
    if (generation === started && closed !== false) openTask(task.id);
  } catch (e) {
    if (generation === started) throw e;
  }
}

/** Sessions on this machine that no task holds yet (a terminal, another editor: #312). */
export async function refreshExternalSessions() {
  const started = generation;
  try {
    const external = await call(commands.agentExternalSessions());
    if (generation === started) useAgents.setState({ external, externalError: null });
  } catch (e) {
    if (generation === started) useAgents.setState({ externalError: e instanceof Error ? e.message : String(e) });
  }
}

export const showImportSessions = () => useAgents.setState({ importOpen: true });
export const hideImportSessions = () => useAgents.setState({ importOpen: false });

export const externalKey = (provider: string, sessionId: string) => `${provider}:${sessionId}`;

function markImporting(keys: readonly string[], on: boolean) {
  useAgents.setState((s) => {
    const importing = new Set(s.importing);
    for (const key of keys) {
      if (on) importing.add(key);
      else importing.delete(key);
    }
    return { importing };
  });
}

async function importOne(provider: string, sessionId: string, open: boolean) {
  const started = generation;
  const task = await call(commands.agentImportSession(provider, sessionId));
  if (generation !== started) return task;
  useAgents.setState((s) => ({
    tasks: s.tasks.has(task.id) ? s.tasks : new Map(s.tasks).set(task.id, task),
    external: s.external.filter((e) => !(e.provider === provider && e.sessionId === sessionId)),
  }));
  if (open) openTask(task.id);
  return task;
}

/** Imports an external session as a task and opens it: its first turn loads it (#312). */
export async function importExternalSession(provider: string, sessionId: string) {
  const key = externalKey(provider, sessionId);
  if (useAgents.getState().importing.has(key)) throw new Error(tx("Already importing"));
  markImporting([key], true);
  try {
    return await importOne(provider, sessionId, true);
  } finally {
    markImporting([key], false);
  }
}

/**
 * Imports sessions one after another, all marked pending from the start; only a single one opens.
 * Sessions already being imported are skipped. Failures don't stop the rest and are reported
 * together at the end. A project switch ends the batch; an abort ends it after the import in
 * flight and frees the sessions it didn't reach.
 */
export async function importExternalSessions(
  sessions: readonly { provider: string; sessionId: string; title: string }[],
  onProgress?: (done: number) => void,
  signal?: AbortSignal,
) {
  const pending = useAgents.getState().importing;
  const batch = sessions.filter((s) => !pending.has(externalKey(s.provider, s.sessionId)));
  const keys = batch.map((s) => externalKey(s.provider, s.sessionId));
  markImporting(keys, true);
  const started = generation;
  const failures: string[] = [];
  let done = 0;
  for (const s of batch) {
    if (generation !== started) return;
    if (signal?.aborted) {
      markImporting(keys.slice(done), false);
      break;
    }
    try {
      await importOne(s.provider, s.sessionId, batch.length === 1);
    } catch (e) {
      failures.push(`${s.title}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (generation === started) markImporting([externalKey(s.provider, s.sessionId)], false);
    }
    onProgress?.(++done);
  }
  if (generation !== started || !failures.length) return;
  // Not awaited, so the caller's dialog closes instead of waiting behind the message.
  const title =
    failures.length === 1 ? tx("A session could not be imported") : tx("Some sessions could not be imported");
  void showError(title, failures.join("\n"));
}

export function setIdeContext(on: boolean) {
  useAgents.setState({ ideContext: on });
  save(IDE_CONTEXT_KEY, on);
}

/** The IDE context of each mounted composer, by draft key. */
const ideContexts = new Map<string, () => IdeContext | null>();

/** Registers what composer `key` sends as IDE context; returns the unregister. */
export function provideIdeContext(key: string, context: () => IdeContext | null): () => void {
  ideContexts.set(key, context);
  return () => {
    if (ideContexts.get(key) === context) ideContexts.delete(key);
  };
}

/** The prompt of composer `key`, with the IDE context when it is on. */
function promptOf(key: string, composer: ComposerDraft): AgentPrompt {
  const context = useAgents.getState().ideContext ? (ideContexts.get(key)?.() ?? null) : null;
  return toPrompt(withIdeContext(composer, context));
}

function remember(text: string) {
  if (!text) return;
  const history = [text, ...useAgents.getState().history.filter((h) => h !== text)].slice(0, HISTORY_SIZE);
  useAgents.setState({ history });
  save(HISTORY_KEY, history);
}

/** Sends the session composer's message: queued while the agent works, or with `now` interrupting it. */
export async function sendMessage(task: string, now: boolean): Promise<void> {
  const composer = composerDraft(task);
  if (!canSend(composer)) return;
  const started = generation;
  await call(commands.agentPrompt(task, promptOf(task, composer), now));
  clearSubmittedComposer(task, composer, started);
}

/** Moves the caret to the end of composer `key`. */
export function focusComposer(key: string) {
  useAgents.setState((s) => ({ focus: { key, seq: (s.focus?.seq ?? 0) + 1 } }));
}

/** Quotes `text` (a selection of the conversation) in the task's composer, to reply to it. */
export function quoteInComposer(task: string, text: string) {
  updateComposer(task, { text: withQuote(composerDraft(task).text, text) });
  focusComposer(task);
}

/** Copies the task's conversation into a new task (up to its first `turns` turns) and opens it. */
export async function forkTask(task: string, turns: number | null): Promise<void> {
  const started = generation;
  try {
    const copy = await call(commands.agentFork(task, turns));
    if (generation !== started) return;
    useAgents.setState((s) => ({
      tasks: s.tasks.has(copy.id) ? s.tasks : new Map(s.tasks).set(copy.id, copy),
    }));
    openTask(copy.id);
  } catch (e) {
    if (generation === started) throw e;
  }
}

/** Puts a message back in the task's composer, above anything typed meanwhile. */
function restoreComposer(task: string, text: string, images: AgentImage[]) {
  const current = composerDraft(task);
  updateComposer(task, {
    text: current.text ? `${text}\n${current.text}` : text,
    images: [...images, ...current.images],
  });
  focusComposer(task);
}

/** Waits until a running turn has stopped, so it can be dropped. */
async function stopForEdit(task: string) {
  const busy = () => isBusy(useAgents.getState().tasks.get(task)?.status ?? "ready");
  if (!busy()) return;
  await cancelTask(task);
  await settled(task);
  if (busy()) throw new Error(tx("The agent is still stopping. Try again once it has stopped."));
}

/**
 * Runs the conversation again from turn `turn` with `text` as its message: the agent is
 * stopped if it works, that turn and the later ones are dropped, then `text` is sent.
 * Whatever fails, the message is kept in the composer so it can be sent again.
 */
export async function rerunFrom(task: string, turn: number, text: string, images: AgentImage[] = []): Promise<boolean> {
  if (
    turn === 0 &&
    !(await confirm({
      title: "Start a Fresh Agent Session",
      message:
        "This clears the entire conversation and starts a fresh agent session with this message. Files the agent changed stay as they are.",
      ok: "Start Fresh",
      icon: "warning",
    }))
  )
    return false;
  try {
    await stopForEdit(task);
    await call(commands.agentRollback(task, turn));
    await call(commands.agentPrompt(task, { text, files: [], images }, false));
  } catch (e) {
    restoreComposer(task, text, images);
    throw e;
  }
  return true;
}

/** Drops `turn` and the later turns, and puts the message back in the composer to edit. */
export async function retractFrom(task: string, turn: number, text: string, images: AgentImage[] = []): Promise<void> {
  try {
    await stopForEdit(task);
    const prompt = await call(commands.agentRollback(task, turn));
    // The agent only hands back the text; the images come from the message itself.
    restoreComposer(task, prompt?.text ?? text, images);
  } catch (e) {
    restoreComposer(task, text, images);
    throw e;
  }
}

/** Resolves once the task's turn has ended (or after a while). */
function settled(task: string, timeoutMs = 15_000): Promise<void> {
  const done = () => !isBusy(useAgents.getState().tasks.get(task)?.status ?? "ready");
  if (done()) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      stop();
      clearTimeout(timer);
      resolve();
    };
    const stop = useAgents.subscribe(() => done() && finish());
    const timer = setTimeout(finish, timeoutMs);
  });
}

/** Sends an earlier message again (queued while the agent works). */
export const resendMessage = (task: string, text: string) =>
  call(commands.agentPrompt(task, { text, files: [], images: [] }, false));

/** Takes a queued message back into the composer to edit it. */
export async function editQueued(task: string, queued: string): Promise<void> {
  const item = await call(commands.agentUnqueue(task, queued));
  const current = composerDraft(task);
  const cwd = useAgents.getState().tasks.get(task)?.cwd ?? "";
  const files: FileRef[] = item.prompt.files.map((path) => {
    const rel = path.startsWith(`${cwd}/`) ? path.slice(cwd.length + 1) : path;
    return isMentioned(item.prompt.text, rel) ? { path, rel } : { path, rel: basename(path), attached: true };
  });
  updateComposer(task, {
    text: current.text ? `${item.prompt.text}\n${current.text}` : item.prompt.text,
    files: [...files, ...current.files],
    images: [...item.prompt.images, ...current.images],
  });
}

export const removeQueued = (task: string, queued: string) => call(commands.agentUnqueue(task, queued));
export const sendQueuedNow = (task: string, queued: string) => call(commands.agentSendQueuedNow(task, queued));
export const setTaskConfig = (task: string, option: string, value: string) =>
  call(commands.agentSetConfig(task, option, value));

export function setDraftMcpOverrides(mcpOverrides: Record<string, boolean>) {
  updateDraft({ mcpOverrides });
}

export async function setTaskMcpOverrides(task: string, overrides: Record<string, boolean>): Promise<void> {
  const prev = useAgents.getState().tasks.get(task);
  if (prev) {
    useAgents.setState((s) => ({
      tasks: new Map(s.tasks).set(task, { ...prev, mcpOverrides: overrides }),
    }));
  }
  const updated = await call(commands.agentSetMcpOverrides(task, overrides));
  useAgents.setState((s) => ({
    tasks: new Map(s.tasks).set(task, updated),
  }));
}

/** The composer the user is looking at: the Agents surface on show, else the one typed in last. */
function activeComposerKey(): string {
  const s = useAgents.getState();
  // The tool window shows one conversation at a time; its inline New Task page wins.
  if (s.sessionLocation === "toolWindow") {
    if (s.homeOpen) return HOME;
    if (s.docked && s.tasks.has(s.docked)) return s.docked;
  }
  const active = editorService().activeInput?.();
  if (active?.kind === HOME_KIND) return HOME;
  if (active?.kind === SESSION_KIND) {
    const task = (active.data as { task?: unknown } | undefined)?.task;
    if (typeof task === "string" && s.tasks.has(task)) return task;
  }
  // No agent tab has focus (the Project view has it): the one used last wins.
  for (const tab of editorService().openTabs?.() ?? []) {
    if (tab.input.kind === HOME_KIND) return HOME;
    if (tab.input.kind === SESSION_KIND) {
      const task = (tab.input.data as { task?: unknown } | undefined)?.task;
      if (typeof task === "string" && s.tasks.has(task)) return task;
    }
  }
  return s.lastComposer !== HOME && s.tasks.has(s.lastComposer) ? s.lastComposer : HOME;
}

/**
 * Adds `@file` references (with an optional line range) to the composer on show (else the one
 * typed in last) and shows it: IDEA-style "send this to the chat".
 */
export function addReferences(refs: Array<{ path: string; rel: string; mention: string }>) {
  const s = useAgents.getState();
  const key = activeComposerKey();
  const task = key === HOME ? null : s.tasks.get(key)!;
  const current = composerDraft(key);
  // A worktree task sees the same files under its own directory.
  const root = task?.isolation === "worktree" ? task.cwd : null;
  const files: FileRef[] = refs.map((r) => ({
    path: root ? `${root}/${r.rel}` : r.path,
    rel: r.rel,
  }));
  const mentions = refs.map((r) => r.mention).join(" ");
  const text =
    current.text && !/\s$/.test(current.text) ? `${current.text} ${mentions} ` : `${current.text}${mentions} `;
  updateComposer(key, { text, files: [...current.files, ...files] });
  if (task) openTask(task.id);
  else openHome();
}

/** Stops the task's turn, or with `subagent` only that subagent's work. */
export const cancelTask = (task: string, subagent: string | null = null) => call(commands.agentCancel(task, subagent));
export const stopBackgroundTask = (task: string, background: string) =>
  call(commands.agentStopBackground(task, background));
export const respond = (task: string, permission: number, option: string | null) =>
  call(commands.agentRespond(task, permission, option));
export const unarchiveTask = (task: string) => call(commands.agentUnarchive(task));
export const renameTask = (task: string, title: string) => call(commands.agentRename(task, title));
export const archiveTask = (task: string) => call(commands.agentArchive(task));
export const deleteTask = (task: string, removeWorktree: boolean) => call(commands.agentDelete(task, removeWorktree));

/** Applies `change` to the saved arrange state of the project the tasks belong to. */
function changeOrganize(change: (organize: TaskOrganize) => TaskOrganize) {
  const s = useAgents.getState();
  const organize = change(s.organize);
  useAgents.setState({ organize });
  saveOrganize(s.organizeRoot, organize);
}

/** Pins or unpins the tasks: pinned ones sit above every group, and keep their group meanwhile. */
export function pinTasks(tasks: readonly string[], pinned: boolean) {
  changeOrganize((organize) => {
    const next = new Set(organize.pinned);
    for (const task of tasks) {
      if (pinned) next.add(task);
      else next.delete(task);
    }
    return { ...organize, pinned: [...next] };
  });
}

/** The user's groups, in the order the tool window shows them. */
export const taskGroups = (): OrganizeGroup[] => useAgents.getState().organize.groups;

/** Adds a group and puts `tasks` in it; returns the new group. */
export function newTaskGroup(name: string, tasks: readonly string[] = []): OrganizeGroup {
  const group: OrganizeGroup = {
    id: `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name: name.trim(),
  };
  changeOrganize((organize) => ({
    ...organize,
    groups: [...organize.groups, group],
    groupOf: tasks.length
      ? { ...organize.groupOf, ...Object.fromEntries(tasks.map((task) => [task, group.id])) }
      : organize.groupOf,
  }));
  return group;
}

export function renameTaskGroup(group: string, name: string) {
  changeOrganize((organize) => ({
    ...organize,
    groups: organize.groups.map((g) => (g.id === group ? { ...g, name: name.trim() } : g)),
  }));
}

/** Removes a group; its tasks go back to the status groups. */
export function deleteTaskGroup(group: string) {
  changeOrganize((organize) => ({
    ...organize,
    groups: organize.groups.filter((g) => g.id !== group),
    groupOf: Object.fromEntries(Object.entries(organize.groupOf).filter(([, g]) => g !== group)),
  }));
}

/** Moves the tasks into `group`, out of the pinned section; `null` puts them back among the status groups. */
export function moveTasksToGroup(tasks: readonly string[], group: string | null) {
  changeOrganize((organize) => {
    const groupOf = { ...organize.groupOf };
    for (const task of tasks) {
      if (group) groupOf[task] = group;
      else delete groupOf[task];
    }
    const moved = new Set(tasks);
    return { ...organize, groupOf, pinned: group ? organize.pinned.filter((id) => !moved.has(id)) : organize.pinned };
  });
}
