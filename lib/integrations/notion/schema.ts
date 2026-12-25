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

/** Most property ids kept in a sync's target state; a database has at most 50 chosen columns. */
const MANAGED_IDS_MAX = 120;
const MANAGED_ID_MAX_LENGTH = 60;

/**
 * The adapter's stored state for a database (`IntegrationSync.targetState`):
 * the ids of the non-title properties Yuyu created or adopted for its
 * columns. Only these are ever removed or retyped; anything the organiser
 * added in Notion is left alone.
 */
export function readNotionManagedIds(state: string | null | undefined): Set<string> {
  if (!state) return new Set();
  try {
    const parsed = JSON.parse(state) as { notionProperties?: unknown };
    if (!Array.isArray(parsed.notionProperties)) return new Set();
    return new Set(parsed.notionProperties.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= MANAGED_ID_MAX_LENGTH).slice(0, MANAGED_IDS_MAX));
  } catch {
    return new Set();
  }
}

export function writeNotionManagedIds(ids: Iterable<string>): string {
  const kept = [...new Set(ids)].filter((id) => id.length > 0 && id.length <= MANAGED_ID_MAX_LENGTH).slice(0, MANAGED_IDS_MAX);
  return JSON.stringify({ notionProperties: kept });
}

/**
 * Which properties Yuyu manages after the database was brought in line with
 * `names`: the non-title text properties named like a chosen column, and
 * the ones it managed before that still exist as text.
 */
export function managedNotionPropertyIds(properties: readonly NotionPropertyInfo[], names: readonly string[], previous: ReadonlySet<string>): string[] {
  const wantedText = new Set(names.slice(1));
  return properties.filter((property) => property.type === "rich_text" && (wantedText.has(property.name) || previous.has(property.id))).map((property) => property.id);
}

/** A name not yet used (ignoring case) for a property the organiser added that stands in the way of a column. */
function asideName(name: string, used: Set<string>) {
  for (let n = 2; ; n += 1) {
    const suffix = ` (${n})`;
    const candidate = `${name.slice(0, NOTION_PROPERTY_NAME_MAX - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

/**
 * The changes (one to three `PATCH /v1/databases/:id` property maps, in
 * order) that bring a database's properties in line with `names`. Only the
 * title property and the properties in `managed` (created or adopted by
 * Yuyu) are Yuyu's; every other property was added in Notion and is never
 * removed or retyped, and its values stay:
 * - the title property is renamed to the first name;
 * - a text property named like a column is used (and becomes managed);
 * - a managed property named like a column but changed to another type in
 *   Notion becomes plain text again; an organiser's property of another type
 *   under a column's name, or under the title's name, is renamed aside
 *   ("Status (2)") and a text property is added for the column;
 * - a managed property holding the new title's name is removed, since names
 *   must be unique;
 * - with `reset` (Resync and column changes, which rewrite every page),
 *   managed text properties that are no longer chosen are removed; without
 *   it they are left alone, so a renamed question's old values stay until
 *   then. A managed property the organiser turned into another type is left
 *   alone too.
 * Changes that depend on each other go in separate requests, in order: the
 * properties moved out of the way, then the rest, then adding a property
 * under the name the title gave up.
 */
export function planNotionSchema(
  existing: readonly NotionPropertyInfo[],
  names: readonly string[],
  options: { reset: boolean; managed: ReadonlySet<string> },
): Array<Record<string, unknown>> {
  if (names.length === 0) return [];
  const { reset, managed } = options;
  const [titleName, ...textNames] = names as [string, ...string[]];
  const wantedText = new Set(textNames);
  const title = existing.find((property) => property.type === "title");
  const used = new Set([...existing.map((property) => property.name), ...names].map((name) => name.toLowerCase()));
  const conflict: Record<string, unknown> = {};
  const first: Record<string, unknown> = {};
  const remaining = new Set<string>();

  for (const property of existing) {
    if (property === title) continue;
    const ours = managed.has(property.id);
    if (property.name === titleName) {
      conflict[property.id] = ours ? null : { name: asideName(property.name, used) };
    } else if (wantedText.has(property.name)) {
      if (property.type === "rich_text") {
        remaining.add(property.name);
      } else if (ours) {
        first[property.id] = { rich_text: {} };
        remaining.add(property.name);
      } else {
        conflict[property.id] = { name: asideName(property.name, used) };
      }
    } else if (reset && ours && property.type === "rich_text") {
      first[property.id] = null;
    }
  }
  let freed: string | null = null;
  if (title && title.name !== titleName) {
    first[title.id] = { name: titleName };
    freed = title.name;
  }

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
