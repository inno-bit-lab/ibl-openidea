import { useEffect, useId, useState } from "react";
import type { AgentProvider, AiModel, AiService } from "@/bindings";
import { call, commands, isTauri } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { commitModelOf, commitModelValue, commitProviderOf, commitProviderValue } from "@/platform/workflowSettings";
import { T, type SelectOption } from "@/ui";
import { modelServices, protocolLabels } from "@/workbench/modelServices";
import { Row, Select } from "../components/Form";
import { useSetting } from "../components/context";
import type { SectionSpec } from "./spec";
import styles from "./Workflow.module.css";

/**
 * The providers with an enabled model, once they are loaded, or why they cannot be: the host
 * reads them only for a trusted project.
 */
function useModelProviders(): { services?: AiService[]; unread?: string } {
  const trusted = useProject((s) => s.project?.trusted);
  const [state, setState] = useState<{ services?: AiService[]; unread?: string }>({});
  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    modelServices.load().then(
      (catalog) => live && setState({ services: catalog.services.filter((s) => s.models.some((m) => m.enabled)) }),
      () =>
        live &&
        setState({
          unread: trusted
            ? "Could not load providers."
            : trusted === false
              ? "Trust the project to list the providers' models."
              : "Open a project to list the providers' models.",
        }),
    );
    return () => {
      live = false;
    };
  }, [trusted]);
  return state;
}

/** A provider's enabled models, naming the protocol of those it offers over several, and keeping a saved one it dropped. */
function providerModelOptions(models: readonly AiModel[], saved: string): SelectOption<string>[] {
  const enabled = models.filter((m) => m.enabled);
  const options: SelectOption<string>[] = enabled.map((m) => ({
    value: commitModelValue(m),
    label: m.id,
    verbatim: true,
    detail: enabled.some((o) => o !== m && o.id === m.id) ? protocolLabels[m.protocol] : undefined,
  }));
  return saved && !options.some((o) => o.value === saved)
    ? [...options, { value: saved, verbatim: true, label: commitModelOf(saved).id }]
    : options;
}

/**
 * Who writes suggested commit messages (an agent with its model/thinking effort, or a provider's
 * model asked directly), and the rules it is given.
 */
function MessageSuggestion() {
  const [agent, setAgent] = useSetting<string>("vcs.commit.suggestAgent");
  const [model, setModel] = useSetting<string>("vcs.commit.suggestModel");
  const [thinking, setThinking] = useSetting<string>("vcs.commit.suggestThinking");
  const [rules, setRules] = useSetting<string>("vcs.commit.suggestRules");
  const [providers, setProviders] = useState<AgentProvider[]>([]);
  const { services, unread } = useModelProviders();
  const providerId = commitProviderOf(agent);
  const provider = services?.find((s) => s.id === providerId);
  const rulesId = useId();
  useEffect(() => {
    if (!isTauri()) return;
    void call(commands.agentProviders()).then(setProviders, () => undefined);
  }, []);
  const options: SelectOption[] = [
    { value: "", label: "None" },
    ...providers
      .filter((p) => p.installed || p.id === agent)
      .map((p) => ({ value: p.id, label: p.installed ? p.name : tx`${p.name} (not installed)` })),
  ];
  if (agent && providerId === null && !options.some((o) => o.value === agent)) {
    options.push({ value: agent, label: agent });
  }
  // After the agents, each provider's models: the provider is stored in the agent's place.
  const directValue = (owner: string, id: string) => JSON.stringify([owner, id]);
  const direct = new Map<string, { agent: string; model: string }>();
  for (const service of services ?? []) {
    const owner = commitProviderValue(service.id);
    options.push({ value: owner, verbatim: true, label: service.name, section: true });
    for (const option of providerModelOptions(service.models, "")) {
      const value = directValue(owner, option.value);
      direct.set(value, { agent: owner, model: option.value });
      options.push({ ...option, value, keywords: service.name });
    }
  }
  if (unread) options.push({ value: "unread", label: unread, disabled: true });
  // The name of a provider that cannot be read is not known, its saved model's is.
  const providerLabel = () =>
    provider?.name ??
    (unread ? commitModelOf(model).id || tx("Provider") : tx(services ? "Unavailable provider" : "Loading…"));

  const selectedProvider = providers.find((p) => p.id === agent);
  const modelOpt = selectedProvider?.config.find((c) => c.category === "model" || c.id === "model");
  const thinkingOpt = selectedProvider?.config.find((c) => c.category === "thought_level" || c.id === "thought_level");

  // One catalog entry with the Agent Setup page's "Default ({fallback})".
  const defaultLabel = (fallback: string) => tx`Default (${fallback})`;
  const modelOptions: SelectOption[] =
    providerId !== null
      ? providerModelOptions(provider?.models ?? [], model)
      : [
          {
            value: "",
            label: modelOpt?.current
              ? defaultLabel(modelOpt.values.find((v) => v.value === modelOpt.current)?.name ?? modelOpt.current)
              : "Default",
          },
          ...(modelOpt?.values ?? []).map((v) => ({ value: v.value, label: v.name || v.value })),
        ];
  if (model && !modelOptions.some((o) => o.value === model)) modelOptions.push({ value: model, label: model });

  const fallbackThinking = [
    { value: "low", label: "Low" },
    { value: "medium", label: "Medium" },
    { value: "high", label: "High" },
    { value: "xhigh", label: "Extra High" },
  ];
  const thinkingOptions: SelectOption[] = [
    {
      value: "",
      label: thinkingOpt?.current
        ? defaultLabel(thinkingOpt.values.find((v) => v.value === thinkingOpt.current)?.name ?? thinkingOpt.current)
        : "Default",
    },
    ...(thinkingOpt?.values.length
      ? thinkingOpt.values.map((v) => ({ value: v.value, label: v.name || v.value }))
      : fallbackThinking),
  ];
  if (thinking && !thinkingOptions.some((o) => o.value === thinking)) {
    thinkingOptions.push({ value: thinking, label: thinking });
  }

  return (
    <>
      <Row
        label="Suggest with"
        hint={
          providerId === null ? (
            "The agent runs read-only in an empty temporary folder. Only agents with a read-only or default permission mode can be used."
          ) : (
            <>
              <T>The changes are sent straight to the provider's model, without starting an agent.</T>
              {unread && (
                <>
                  {" "}
                  <T>{unread}</T>
                </>
              )}
            </>
          )
        }
      >
        <Select
          value={providerId === null ? agent : directValue(agent, model)}
          options={options}
          renderValue={providerId === null ? undefined : providerLabel}
          searchable={!!services?.length}
          onChange={(next) => {
            const chosen = direct.get(next);
            setAgent(chosen?.agent ?? next);
            if (chosen || next !== agent) {
              setModel(chosen?.model ?? "");
              setThinking("");
            }
          }}
          aria-label={tx("Suggest with")}
        />
      </Row>
      <Row
        label="Model"
        hint={
          providerId === null
            ? "Model used by the selected agent when generating commit message suggestions."
            : undefined
        }
      >
        <Select
          value={model}
          options={modelOptions}
          disabled={!agent}
          onChange={setModel}
          aria-label={tx("Model for commit message suggestions")}
        />
      </Row>
      <Row label="Thinking" hint="Reasoning effort (thinking level) used when generating commit message suggestions.">
        <Select
          value={thinking}
          options={thinkingOptions}
          disabled={!agent || providerId !== null}
          onChange={setThinking}
          aria-label={tx("Thinking effort for commit message suggestions")}
        />
      </Row>
      <Row
        label="Rules"
        htmlFor={rulesId}
        stacked
        hint="Sent as they are, with the changes: naming convention, wording to avoid, language. Leave empty for a short subject in the imperative mood."
      >
        <textarea
          id={rulesId}
          className={styles.rules}
          value={rules}
          spellCheck={false}
          placeholder={tx(
            "Subject: <type>(<scope>): <summary>\nTake the ticket id from the branch name.\nNever mention tools or assistants.",
          )}
          onChange={(e) => setRules(e.target.value)}
        />
      </Row>
    </>
  );
}

export const MESSAGE_SUGGESTION_SECTION: SectionSpec = {
  title: "Commit Message Suggestion",
  options: [
    {
      kind: "custom",
      label: "Suggest with",
      keywords: [
        "suggest commit message",
        "generate",
        "AI",
        "agent",
        "model",
        "provider",
        "effort",
        "thinking",
        "prompt",
        "rules",
        "naming convention",
      ],
      component: MessageSuggestion,
    },
  ],
};
