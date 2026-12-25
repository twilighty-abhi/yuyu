import type { IntegrationColumn } from "@/lib/integrations/adapter";

/*
 * The shape of a synced Notion database (docs/INTEGRATIONS.md, "Notion").
 * Pure, for the adapter and its unit tests.
 *
 * Every database has exactly one title property. The first chosen column
 * (columns are stored in the event's display order, so Name when it is
 * chosen) is the title; every other column is a plain text (`rich_text`)
 * property named after its header. Values are written as plain text
 * objects, so nothing in them is read as a mention, a link or markup.
 */

export const NOTION_PROPERTY_NAME_MAX = 100;
export const NOTION_TEXT_MAX = 2000;
export const NOTION_TITLE_MAX = 200;

export type NotionPropertyInfo = { id: string; name: string; type: string };

/** Property names for the columns: trimmed, never empty, at most 100 characters, unique ignoring case. */
export function notionPropertyNames(columns: readonly IntegrationColumn[]): string[] {
  const used = new Set<string>();
  return columns.map((column, index) => {
    const base = (column.header.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim() || `Column ${index + 1}`).slice(0, NOTION_PROPERTY_NAME_MAX);
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n += 1) {
      const suffix = ` (${n})`;
      name = `${base.slice(0, NOTION_PROPERTY_NAME_MAX - suffix.length)}${suffix}`;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

/** A database title as Notion expects it. */
export function notionTitle(text: string) {
  const content = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, NOTION_TITLE_MAX) || "Registrations";
  return [{ type: "text", text: { content } }];
}

/** The properties of a new database for these names. */
export function newDatabaseProperties(names: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(names.map((name, index) => [name, index === 0 ? { title: {} } : { rich_text: {} }]));
}

function text(value: string | undefined) {
  const content = (value ?? "").slice(0, NOTION_TEXT_MAX);
  return content ? [{ type: "text", text: { content } }] : [];
}

/** One page's property values, by property name. A missing value clears the cell. */
export function notionPageProperties(names: readonly string[], columns: readonly IntegrationColumn[], values: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(names.map((name, index) => [name, index === 0 ? { title: text(values[columns[index]!.key]) } : { rich_text: text(values[columns[index]!.key]) }]));
}

/**
 * The changes (one or two `PATCH /v1/databases/:id` property maps, in order)
 * that bring a database's properties in line with `names`:
 * - the title property is renamed to the first name;
 * - a property named like another column but of a different type becomes
 *   plain text again, and a missing one is added;
 * - a non-title property already holding the new title's name is removed,
 *   since names must be unique;
 * - with `reset` (Resync, which rewrites every page), every other property is
 *   removed; without it they are left alone, so a renamed question's old
 *   values stay until the next Resync.
 * Changes that depend on each other go in separate requests, in order: the
 * removal of a property holding the new title's name, then the rest, then
 * adding a property under the name the title gave up.
 */
export function planNotionSchema(existing: readonly NotionPropertyInfo[], names: readonly string[], reset: boolean): Array<Record<string, unknown>> {
  if (names.length === 0) return [];
  const [titleName, ...textNames] = names as [string, ...string[]];
  const wantedText = new Set(textNames);
  const title = existing.find((property) => property.type === "title");
  const conflict: Record<string, unknown> = {};
  const first: Record<string, unknown> = {};
  const remaining = new Set<string>();

  for (const property of existing) {
    if (property === title) continue;
    if (property.name === titleName) {
      conflict[property.id] = null;
    } else if (wantedText.has(property.name)) {
      if (property.type !== "rich_text") first[property.id] = { rich_text: {} };
      remaining.add(property.name);
    } else if (reset) {
      first[property.id] = null;
    } else {
      remaining.add(property.name);
    }
  }
  let freed: string | null = null;
  if (title && title.name !== titleName) {
    first[title.id] = { name: titleName };
    freed = title.name;
  }
  remaining.add(titleName);

  const additions: Record<string, unknown> = {};
  for (const name of textNames) {
    if (!remaining.has(name)) additions[name] = { rich_text: {} };
  }
  const needsOrder = freed !== null && Object.hasOwn(additions, freed);
  const steps: Array<Record<string, unknown>> = [conflict];
  if (needsOrder) {
    steps.push(first);
    steps.push(additions);
  } else {
    const merged = { ...first, ...additions };
    if (Object.keys(merged).length > 0) steps.push(merged);
  }
  return steps.filter((step) => Object.keys(step).length > 0);
}

/** A fingerprint of the names, to know whether a database was already brought in line with them. */
export function notionSchemaSignature(names: readonly string[]) {
  return names.join("\u0001");
}
