/**
 * IBLOpenIdea fork: English shows its source texts, except those of `locales/brand/en.json`, which
 * name the app (`scripts/brand-texts.ts` writes them).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  _resetI18nForTests,
  type Catalog,
  setLocale,
  tx,
  txPart,
  txTemplate,
  useGivenTx,
  useI18n,
  useTx,
  VerbatimTextContext,
} from "./i18n";

afterEach(() => _resetI18nForTests());

it("names the app in a plain text, however it is looked up", async () => {
  await setLocale("en");
  expect(tx("Built into OpenIDEA")).toBe("Built into IBLOpenIdea");
  expect(tx`Built into OpenIDEA`).toBe("Built into IBLOpenIdea");
  expect(txTemplate("Built into OpenIDEA")).toBe("Built into IBLOpenIdea");
  expect(tx`${txPart("Built into OpenIDEA")} failed`).toBe("Built into IBLOpenIdea failed");
});

it("keeps upstream's name for what is upstream's", async () => {
  await setLocale("en");
  const phone = "Open OpenIDEA on your phone and scan this code.";
  expect(tx(phone)).toBe(phone);
  expect(tx("OpenIDEA package added")).toBe("OpenIDEA package added");
});

it("names the app in a template and leaves its values as the user wrote them", async () => {
  await setLocale("en");
  const built = tx`Install ${"OpenIDEA"} in OpenIDEA`;
  expect(built).toBe("Install OpenIDEA in IBLOpenIdea");
  // The UI primitives pass what they are given through `tx` again.
  expect(tx(built)).toBe(built);
  expect(txTemplate(built)).toBe(built);
  expect(tx`Cannot open ${"OpenIDEA"}`).toBe("Cannot open OpenIDEA");
  expect(tx(tx`Cannot open ${"OpenIDEA"}`)).toBe("Cannot open OpenIDEA");
  expect(tx`Remove '${"OpenIDEA"}' from the list of recent projects?`).toBe(
    "Remove 'OpenIDEA' from the list of recent projects?",
  );
});

it.each(["es", "it", "zh"])("leaves a name that fills a template as the user wrote it in %s", async (locale) => {
  await setLocale(locale);
  for (const name of ["OpenIDEA", "constructor"]) {
    const failed = txTemplate(`${name} failed`);
    expect(failed).toContain(name);
    expect(failed).not.toBe(`${name} failed`);
  }
});

it("formats the numbers of a template as English did without the table", async () => {
  const text = () => tx`Inspections without an equivalent in OpenIDEA (${1234}): ${"a, {b}"}.`;
  const before = text();
  expect(before).toBe("Inspections without an equivalent in OpenIDEA (1234): a, {b}.");
  await setLocale("en");
  expect(text()).toBe(before.replace("OpenIDEA", "IBLOpenIdea"));
  expect(tx`${1} files`).toBe("1 files");
});

it("leaves every text that is not in the table as it is written", async () => {
  await setLocale("en");
  for (const text of [
    "Sync with OS",
    "OpenIDEA",
    "OpenIDEA is my project",
    "feature/OpenIDEA",
    "src/OpenIDEA.ts",
    "constructor",
  ]) {
    expect(tx(text)).toBe(text);
    expect(txTemplate(text)).toBe(text);
  }
  expect(txTemplate("Run constructor")).toBe("Run constructor");
  expect(tx`${txPart("constructor")} failed`).toBe("constructor failed");
  expect(tx(undefined)).toBeUndefined();
  expect(tx("")).toBe("");
});

it("keeps the names right through a language change and back", async () => {
  await setLocale("en");
  const built = tx`Install ${"OpenIDEA"} in OpenIDEA`;
  await setLocale("it");
  expect(tx("Built into OpenIDEA")).toBe("Integrato in IBLOpenIdea");
  expect(tx(built)).toBe("Installa OpenIDEA in IBLOpenIdea");
  const italian = tx`Install ${"ruff"} in OpenIDEA`;
  await setLocale("en");
  expect(useI18n.getState().locale).toBe("en");
  expect(tx("Built into OpenIDEA")).toBe("Built into IBLOpenIdea");
  expect(tx(built)).toBe("Install OpenIDEA in IBLOpenIdea");
  expect(tx(italian)).toBe("Install ruff in IBLOpenIdea");
  // The English source texts are loaded by now: what the table lacks still shows as written.
  expect(tx("OpenIDEA package added")).toBe("OpenIDEA package added");
  expect(txTemplate("Push failed")).toBe("Push failed");
});

it("names the app in the English text a language shows for what it does not translate", async () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "locales", path), "utf8")) as Catalog;
  const [spanish, english] = [read("text/es.json"), read("brand/en.json")];
  const lacks = Object.keys(english).filter((text) => !Object.hasOwn(spanish, text));
  expect(lacks).toContain("Install {0} in OpenIDEA");
  await setLocale("es");
  for (const text of lacks) expect(tx(text)).toBe(english[text]);
  const built = tx`Install ${"OpenIDEA"} in OpenIDEA`;
  expect(built).toBe("Install OpenIDEA in IBLOpenIdea");
  expect(txTemplate(built)).toBe(built);
  // What Spanish does translate stays Spanish, and the same catalog is used again.
  expect(tx("Cancel")).toBe("Cancelar");
  const { texts } = useI18n.getState();
  await setLocale("es");
  expect(useI18n.getState().texts).toBe(texts);
});

it("renders a component again once the table has loaded, and never a plugin's own text", async () => {
  const own = renderHook(() => useTx()("Built into OpenIDEA"));
  const given = renderHook(() => useGivenTx()("Built into OpenIDEA"));
  const plugin = renderHook(() => useGivenTx()("Built into OpenIDEA"), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(VerbatimTextContext.Provider, { value: true }, children),
  });
  expect(own.result.current).toBe("Built into OpenIDEA");
  await act(async () => void (await setLocale("en")));
  expect(own.result.current).toBe("Built into IBLOpenIdea");
  expect(given.result.current).toBe("Built into IBLOpenIdea");
  expect(plugin.result.current).toBe("Built into OpenIDEA");
});

it("shows the source texts when the table cannot be loaded", async () => {
  vi.resetModules();
  vi.doMock("./locales/brand/en.json", () => {
    throw new Error("offline");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const i18n = await import("./i18n");
    await expect(i18n.setLocale("en")).resolves.toBe("en");
    expect(warn).toHaveBeenCalledWith("cannot load locale en", expect.anything());
    expect(i18n.useI18n.getState().locale).toBe("en");
    expect(i18n.tx("Built into OpenIDEA")).toBe("Built into OpenIDEA");
    expect(i18n.tx`Install ${"ruff"} in OpenIDEA`).toBe("Install ruff in OpenIDEA");
    expect(i18n.t("common.cancel")).toBe("Cancel");
    await i18n.setLocale("it");
    expect(i18n.tx("Built into OpenIDEA")).toBe("Integrato in IBLOpenIdea");
    await i18n.setLocale("es");
    expect(i18n.tx("Cancel")).toBe("Cancelar");
    expect(i18n.tx`Install ${"ruff"} in OpenIDEA`).toBe("Install ruff in OpenIDEA");
  } finally {
    warn.mockRestore();
    vi.doUnmock("./locales/brand/en.json");
    vi.resetModules();
  }
});
