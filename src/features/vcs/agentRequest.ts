/**
 * One-shot requests to the agent of Settings › Version Control › Commit: one text goes out and one comes
 * back. An agent answers in a throwaway read-only session without the project's files, a provider's model
 * chosen in its place is asked directly. The host refuses both in Restricted Mode.
 */
import type { AgentConfigChoice, AiProtocol } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import {
  commitModelOf,
  commitProviderOf,
  workflowSettings,
  type CommitSettingsValid,
} from "@/platform/workflowSettings";

/** A model of a provider in Settings › Agents › Providers, asked without an agent. */
interface DirectModel {
  service: string;
  model: string;
  protocol: AiProtocol;
}

const PROTOCOLS: Record<AiProtocol, true> = {
  anthropic: true,
  anthropicBearer: true,
  responses: true,
  chatCompletions: true,
  gemini: true,
};

/** Who answers a request. */
export interface CommitAgent {
  /** Id of the agent. */
  agent: string;
  /** Optional model override (`model` session config option). */
  model?: string;
  /** Optional thinking effort override (`thought_level` session config option). */
  thinking?: string;
  /** Answers instead of the agent when set. */
  direct: DirectModel | null;
}

/** No agent or model is chosen in the commit settings. */
export class NoAgentError extends Error {
  constructor() {
    super(tx("Choose an agent in the Commit settings."));
    this.name = "NoAgentError";
  }
}

/** The provider's model the commit settings name in place of an agent; `null` when they name an agent or none. */
function directModelOf(commit: CommitSettingsValid): DirectModel | null {
  const service = commitProviderOf(commit.suggestAgent);
  if (service === null) return null;
  const { id, protocol } = commitModelOf(commit.suggestModel);
  return { service, model: id, protocol };
}

export function commitAgentOf(commit: CommitSettingsValid): CommitAgent {
  return {
    agent: commit.suggestAgent,
    model: commit.suggestModel,
    thinking: commit.suggestThinking,
    direct: directModelOf(commit),
  };
}

/** Whether the commit settings name an agent or model; the project's trust is the caller's to check. */
export const commitAgentReady = (): boolean => !!workflowSettings().vcs.commit.suggestAgent;

/** The answer of the agent or model in the commit settings to `prompt`, as it was written. */
export async function askCommitAgent(prompt: string): Promise<string> {
  if (!commitAgentReady()) throw new NoAgentError();
  return requestAnswer(commitAgentOf(workflowSettings().vcs.commit), prompt);
}

/** The answer of `who` to `prompt`, as it was written; a failure rejects with a text for the user. */
export async function requestAnswer(who: CommitAgent, prompt: string): Promise<string> {
  const { direct } = who;
  // v0.5.0 offers no model ("Default") for a provider, which it takes for an agent.
  if (direct && !(direct.model && Object.hasOwn(PROTOCOLS, direct.protocol))) {
    throw new Error(tx("Choose a model in the Commit settings."));
  }
  try {
    return await call(
      direct
        ? commands.agentCompletePrompt(direct.service, direct.model, direct.protocol, prompt)
        : commands.agentComplete(who.agent, prompt, buildSuggestConfig(who.model, who.thinking)),
    );
  } catch (error) {
    throw new Error(translateSuggestError(error), { cause: error });
  }
}

const FENCE = "```";

/** `text` without one fence around all of it; `undefined` when a fence does not cover the whole of it. */
export function unfence(text: string): string | undefined {
  if (!text.startsWith(FENCE)) return text;
  const lines = text.split("\n");
  if (lines.length < 3 || (lines[0] !== FENCE && lines[0] !== `${FENCE}json`) || lines.at(-1) !== FENCE) {
    return undefined;
  }
  return lines.slice(1, -1).join("\n").trim();
}

/** Session config choices for commit message generation (model + thinking effort). */
export function buildSuggestConfig(model?: string, thinking?: string): AgentConfigChoice[] {
  const choices: AgentConfigChoice[] = [];
  const m = model?.trim();
  const t = thinking?.trim();
  if (m) choices.push({ id: "model", value: m });
  if (t) choices.push({ id: "thought_level", value: t });
  return choices;
}

/** Translates errors returned by the agent engine, a provider or the IPC layer into a localized message. */
export function translateSuggestError(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
  const message = raw.trim();
  if (!message) return tx("An unknown error occurred while suggesting a commit message.");

  let m = /^(.+?) refused to answer\.$/.exec(message);
  if (m) {
    const name = m[1]!;
    return tx`${name} refused to answer.`;
  }

  m = /^(.+?) stopped before answering\.$/.exec(message);
  if (m) {
    const name = m[1]!;
    return tx`${name} stopped before answering.`;
  }

  m = /^(.+?) stopped before its answer was complete\.$/.exec(message);
  if (m) {
    const name = m[1]!;
    return tx`${name} stopped before its answer was complete.`;
  }

  m = /^(.+?) could not finish its answer\.$/.exec(message);
  if (m) {
    const name = m[1]!;
    return tx`${name} could not finish its answer.`;
  }

  m = /^(.+?) sent an answer without a stop reason\.$/.exec(message);
  if (m) {
    const name = m[1]!;
    return tx`${name} sent an answer without a stop reason.`;
  }

  m = /^(.+?) returned no text\.$/.exec(message);
  if (m) {
    const name = m[1]!;
    return tx`${name} returned no text.`;
  }

  m = /^(.+?) didn't answer within (\d+) seconds\.$/.exec(message);
  if (m) {
    const name = m[1]!;
    const seconds = m[2]!;
    return tx`${name} didn't answer within ${seconds} seconds.`;
  }

  function translateHint(hint: string): string {
    let m = /^Run [`'](.+?)[`'] in a terminal and sign in\.$/i.exec(hint);
    if (m) {
      const command = m[1]!;
      return tx`Run \`${command}\` in a terminal and sign in.`;
    }
    m = /^Run [`'](.+?)[`'] in a terminal\.$/i.exec(hint);
    if (m) {
      const command = m[1]!;
      return tx`Run \`${command}\` in a terminal.`;
    }
    if (/^Sign in with the agent's own command line first\.$/i.test(hint)) {
      return tx("Sign in with the agent's own command line first.");
    }
    return hint;
  }

  m = /^(.+?) needs you to sign in\.(?:\s+(.+))?$/.exec(message);
  if (m) {
    const name = m[1]!;
    const rawHint = m[2];
    if (!rawHint) return tx`${name} needs you to sign in.`;
    const hint = translateHint(rawHint);
    return tx`${name} needs you to sign in. ${hint}`;
  }

  m = /^unknown agent (.+)$/.exec(message);
  if (m) {
    const agent = m[1]!;
    return tx`unknown agent ${agent}`;
  }

  if (message === "Project is in Restricted Mode. Trust the project to enable execution.") {
    return tx("Project is in Restricted Mode. Trust the project to enable execution.");
  }

  // A provider's model asked directly: the host passes on the status of the provider's answer.
  m = /^HTTP (\d{3})$/.exec(message);
  if (m) {
    const code = m[1]!;
    if (code === "401" || code === "403") {
      return tx`The provider refused the request (HTTP ${code}). Check its API key in Settings › Agents › Providers.`;
    }
    if (code === "429") return tx`The provider's usage limit was reached (HTTP ${code}). Try again later.`;
    return tx`The provider answered with an error (HTTP ${code}).`;
  }

  m = /^Couldn't start (.+?) \(`(.+?)`\): (.+)$/.exec(message);
  if (m) {
    const name = m[1]!;
    const command = m[2]!;
    const detail = m[3]!;
    return tx`Couldn't start ${name} (\`${command}\`): ${detail}`;
  }

  return tx(message);
}
