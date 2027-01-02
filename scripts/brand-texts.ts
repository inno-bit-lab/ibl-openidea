/**
 * IBLOpenIdea fork: names the app IBLOpenIdea in every catalog of `src/platform/locales`. The
 * source texts in `src/` keep upstream's name, because they are the keys of the catalogs and a
 * change there would conflict at every merge; only the values change. Run it after each merge of
 * upstream (`brandTexts.test.ts` fails until then); a second run changes nothing:
 *
 *   pnpm gen:brand-texts
 *
 * English shows the source texts, so it gets a table of its own, `locales/brand/en.json`, with the
 * ones that name the app. `locales/text/en.json` stays as upstream wrote it: its values are the keys.
 *
 * It prints the texts that enter the table for the first time: one about a thing of upstream's own
 * belongs in `UPSTREAM_TEXTS` instead. The name alone is in no catalog, because a project can be
 * called OpenIDEA too: where `src/` shows the app's name alone, the source itself says IBLOpenIdea.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const UPSTREAM = "OpenIDEA";
export const APP = "IBLOpenIdea";

const UNITY = "the Unity package com.openidea.ide and the name it registers in Unity are upstream's";
const PHONE = "the phone app is OpenIDEA Mobile, upstream's on TestFlight; the fork builds none";

/**
 * Entries (source text, or key of a keyed catalog) whose OpenIDEA is upstream's own thing, and why:
 * they say OpenIDEA in every language.
 */
export const UPSTREAM_TEXTS: Record<string, string> = {
  "app.about.copyright": "the copyright of upstream's contributors",
  "Add or Update OpenIDEA Package": UNITY,
  "Adds the OpenIDEA package to the Unity project's manifest, or raises its version": UNITY,
  "OpenIDEA package added": UNITY,
  "OpenIDEA package updated": UNITY,
  "Switch to Unity to install it. Then select OpenIDEA as the external script editor in Preferences > External Tools and regenerate the project files.":
    UNITY,
  "This project does not have the OpenIDEA package for Unity. The package generates the C# project files and lets the IDE refresh, play, pause and step the Unity Editor.":
    UNITY,
  "This project has an older version of the OpenIDEA package for Unity. Update it to get the latest fixes. Refreshing, playing, pausing and stepping the Unity Editor need 1.1.0 or later.":
    UNITY,
  "Unity does not answer. Install version 1.1.0 or later of the OpenIDEA package and select OpenIDEA as Unity's external script editor.":
    UNITY,
  "Open OpenIDEA on your phone and scan this code.": PHONE,
  "Shows a QR code to scan with OpenIDEA on a phone, and the phones paired with this computer.": PHONE,
  "OpenIDEA receives your public GitHub name and picture, and stores this computer's name with the sign-in. It gets no access to your repositories.":
    "the account service that receives the sign-in is upstream's",
  "For this window's project. Other projects: the X-OpenIDEA-Project header or ?project= query.":
    "the name of an HTTP header the MCP server reads",
};

const isUpstream = (key: string) => Object.hasOwn(UPSTREAM_TEXTS, key);

const ENTRY = /("(?:[^"\\]|\\.)*")(\s*:\s*)("(?:[^"\\]|\\.)*")/g;

/** The text of a catalog file with the right name in its values; every other byte stays. */
export function brandValues(json: string): string {
  return json.replace(ENTRY, (_, key: string, colon: string, value: string) => {
    const named = isUpstream(JSON.parse(key) as string)
      ? value.replaceAll(APP, UPSTREAM)
      : value.replaceAll(UPSTREAM, APP);
    return key + colon + named;
  });
}

type Catalog = Record<string, string>;

/** The source texts of the catalogs that name the app, each with the text English shows for it. */
export function englishTexts(catalogs: Catalog[]): Catalog {
  const named = catalogs.flatMap(Object.keys).filter((text) => text.includes(UPSTREAM) && !isUpstream(text));
  return Object.fromEntries(named.map((text) => [text, text.replaceAll(UPSTREAM, APP)]));
}

/** The text of `locales/brand/en.json`. */
export const englishTable = (catalogs: Catalog[]) => `${JSON.stringify(englishTexts(catalogs), null, 2)}\n`;

/** What to tell about the texts of the English table `after` that `before` did not have. */
export function firstNamed(before: Catalog, after: Catalog): string[] {
  const added = Object.keys(after).filter((text) => !Object.hasOwn(before, text));
  if (!added.length) return [];
  return [
    `New texts that now say ${APP}. Add those about upstream's own things to UPSTREAM_TEXTS in scripts/brand-texts.ts and run this again:`,
    ...added.map((text) => `  ${text}`),
  ];
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../src/platform/locales");
  const write = (path: string, before: string, after: string) => {
    if (before === after) return;
    mkdirSync(dirname(resolve(root, path)), { recursive: true });
    writeFileSync(resolve(root, path), after);
    console.log(`changed ${path}`);
  };
  for (const dir of ["", "text/"])
    for (const file of readdirSync(resolve(root, dir)).filter((name) => name.endsWith(".json"))) {
      const path = dir + file;
      if (path === "text/en.json") continue;
      const before = readFileSync(resolve(root, path), "utf8");
      write(path, before, brandValues(before));
    }
  // `text/en.json` has only part of the source texts. Upstream keeps Chinese complete, the fork Italian,
  // which lacks the new texts right after a merge.
  const parse = (path: string) => JSON.parse(readFileSync(resolve(root, path), "utf8")) as Catalog;
  const complete = ["text/it.json", "text/zh.json"].map(parse);
  const english = resolve(root, "brand/en.json");
  const before = existsSync(english) ? readFileSync(english, "utf8") : "{}";
  write("brand/en.json", before, englishTable(complete));
  for (const line of firstNamed(JSON.parse(before) as Catalog, englishTexts(complete))) console.log(line);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
