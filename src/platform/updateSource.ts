import { resolveLocale } from "@/platform/i18n";
import type { UpdateSource } from "@/platform/ipc";
import { useProject } from "@/platform/project";

/** `general.updateSource`; `auto` picks upstream's CNB mirror for the Chinese UI. Fork: no row sets it, and the host ignores it. */
export function updateSource(): UpdateSource {
  const { settings } = useProject.getState();
  const chosen = settings?.general?.updateSource;
  if (chosen === "github" || chosen === "cnb") return chosen;
  // Matches the backend's UpdateSource::resolve, which picks CNB for every `zh*` tag.
  return resolveLocale(settings?.appearance?.locale).startsWith("zh") ? "cnb" : "github";
}
