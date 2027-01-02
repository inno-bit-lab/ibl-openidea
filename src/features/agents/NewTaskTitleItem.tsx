import { useRef, useState } from "react";
import { BarButton, Icon, IconButton, Menu, type MenuItem } from "@/ui";
import { executeAction } from "@/platform/actions";
import { useTx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { useChromeIconSize } from "@/ui/density";
import { providerLogo } from "./model";
import { draftAgentIcon, openHome, selectAgent, useAgents, useVisibleProviders } from "./store";
import styles from "./NewTaskTitleItem.module.css";

/** Main toolbar: New Agent Task with the selected agent, and ▾ to start one with another agent. */
export function NewTaskTitleItem() {
  const tx = useTx();
  const iconSize = useChromeIconSize();
  const selectedId = useAgents((s) => s.draft.provider);
  // Fork: the button shows the draft's agent even when it is hidden (a preset's); the menu doesn't list it.
  const providers = useVisibleProviders(selectedId);
  const hidden = useAgents((s) => s.hiddenProviders);
  const presetId = useAgents((s) => s.draft.presetId);
  const [open, setOpen] = useState(false);
  const chevron = useRef<HTMLButtonElement>(null);
  const installed = providers.filter((p) => p.installed && !hidden.includes(p.id));
  const selected = providers.find((p) => p.id === selectedId) ?? providers[0];

  const items: MenuItem[] = [
    ...installed.map((p) => ({
      id: p.id,
      label: p.name,
      verbatim: true,
      icon: providerLogo(p),
      checked: p.id === selected?.id,
      run: () => {
        // Fork: as on the New Task page, picking an agent leaves the preset.
        if (p.id !== selectedId || presetId) selectAgent(p.id);
        openHome();
      },
    })),
    ...(installed.length ? [{ kind: "separator" } as const] : []),
    { kind: "action", action: "agents.addAgent" },
  ];

  return (
    <div className={styles.root}>
      <BarButton
        variant="title"
        className={styles.main}
        tooltip={selected ? tx`New Agent Task with ${selected.name}` : tx("New Agent Task")}
        shortcut={shortcutLabel("agents.newTask")}
        onClick={() => void executeAction("agents.newTask")}
      >
        <Icon name={draftAgentIcon(providers, selectedId)} size={iconSize} />
        <span className={styles.label} data-toolbar-label="">
          {tx("New Task")}
        </span>
      </BarButton>
      <IconButton
        ref={chevron}
        icon="chevron-down"
        className={styles.chevron}
        title="Choose Agent"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      />
      <Menu open={open} onClose={() => setOpen(false)} anchor={chevron} items={items} aria-label="Choose Agent" />
    </div>
  );
}
