import "server-only";

import { IntegrationProviderError, type IntegrationAdapter, type IntegrationCallContext, type IntegrationColumn, type IntegrationRowWrite } from "@/lib/integrations/adapter";
import { GOOGLE_SHEETS_START_PATH, loadGoogleSheetsConfig } from "@/lib/integrations/google/config";
import { GOOGLE_SHEETS_API, googleFetch, sheetsApiError, TARGET_MISSING_MESSAGE } from "@/lib/integrations/google/http";
import { googleNeedsRefresh, refreshGoogleCredentials, revokeGoogleGrant } from "@/lib/integrations/google/oauth";

/*
 * The Google Sheets adapter of the integrations framework
 * (docs/INTEGRATIONS.md, "Google Sheets"). Each sync gets its own spreadsheet,
 * created by Yuyu in the connected account's Drive (the drive.file scope
 * reaches only files Yuyu created), with one tab, "Registrations":
 *
 * - Row 1 is the header, frozen and bold.
 * - Column A, hidden, holds the row's key: the IntegrationSyncRow id, an
 *   opaque random id that is neither a registration id nor a user id. Rows
 *   are found by that key at the start of every write, so sorting, filtering
 *   or inserting rows by hand between passes does not make Yuyu overwrite
 *   the wrong registration. (A write reads the keys and then writes by row
 *   index in a second request, so a hand edit in the second between the two
 *   can still land on the wrong row; Resync rewrites the tab.)
 * - Values are written with `stringValue` (literal text, never a formula),
 *   through the Sheets REST API `batchUpdate` only.
 *
 * Every request is to sheets.googleapis.com (or Google's OAuth host for a
 * token refresh), honours the worker's AbortSignal and sends the access token
 * only in the Authorization header.
 */

/** The tab's fixed id in every spreadsheet Yuyu creates. */
export const REGISTRATIONS_SHEET_ID = 0;
export const REGISTRATIONS_SHEET_TITLE = "Registrations";
export const KEY_COLUMN_HEADER = "Yuyu row";
/** Rows one batchUpdate carries; also the framework's quota unit. */
export const SHEETS_ROWS_PER_REQUEST = 50;
/** Most characters of JSON one batchUpdate carries (Google recommends staying near 2 MB). */
const MAX_REQUEST_CHARS = 2_000_000;
const SPREADSHEET_ID = /^[A-Za-z0-9_-]{20,128}$/;

/**
 * Per-minute budgets. Google allows 60 read and 60 write requests per minute
 * per account and 300 of each per project; an adapter call makes at most one
 * read and one write per quota unit, so these stay below both.
 */
export const GOOGLE_SHEETS_QUOTA = { perConnection: 40, perInstance: 200, rowsPerRequest: SHEETS_ROWS_PER_REQUEST } as const;

type CellData = { userEnteredValue?: { stringValue: string }; userEnteredFormat?: { textFormat: { bold: boolean } } };
type RowData = { values: CellData[] };
type SheetRequest = Record<string, unknown>;

export function spreadsheetUrl(spreadsheetId: string) {
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`;
}

function cell(value: string): CellData {
  // An empty value clears the cell (the field mask includes userEnteredValue).
  return value === "" ? {} : { userEnteredValue: { stringValue: value } };
}

export function sheetRow(rowKey: string, columns: readonly IntegrationColumn[], values: Record<string, string>): RowData {
  return { values: [cell(rowKey), ...columns.map((column) => cell(values[column.key] ?? ""))] };
}

export function headerRow(columns: readonly IntegrationColumn[]): RowData {
  return {
    values: [KEY_COLUMN_HEADER, ...columns.map((column) => column.header)].map((header) => ({
      ...cell(header),
      userEnteredFormat: { textFormat: { bold: true } },
    })),
  };
}

function authHeaders(context: IntegrationCallContext) {
  return { Authorization: `Bearer ${context.credentials.accessToken}`, Accept: "application/json" };
}

function checkedId(targetId: string) {
  if (!SPREADSHEET_ID.test(targetId)) throw new IntegrationProviderError("target_missing", TARGET_MISSING_MESSAGE);
  return encodeURIComponent(targetId);
}

async function sheetsJson<T>(response: Response, options: { creating?: boolean } = {}): Promise<T> {
  if (!response.ok) throw await sheetsApiError(response, options);
  try {
    return (await response.json()) as T;
  } catch {
    throw new IntegrationProviderError("transient", "Google Sheets sent an unexpected answer; Yuyu will try again");
  }
}

type SheetProperties = { sheetId?: number; gridProperties?: { rowCount?: number; columnCount?: number; frozenRowCount?: number } };
type SpreadsheetMeta = { spreadsheetId?: string; properties?: { title?: string }; sheets?: Array<{ properties?: SheetProperties; data?: Array<{ startRow?: number; rowData?: Array<{ values?: Array<{ userEnteredValue?: { stringValue?: unknown } }> }> }> }> };

export type RegistrationsSheet = { title: string; rowCount: number; columnCount: number };

function registrationsSheet(meta: SpreadsheetMeta) {
  return meta.sheets?.find((sheet) => (sheet.properties?.sheetId ?? 0) === REGISTRATIONS_SHEET_ID && sheet.properties?.gridProperties);
}

/** The spreadsheet's title and the Registrations tab's size; target_missing without that tab. */
export async function getRegistrationsSheet(context: IntegrationCallContext, targetId: string): Promise<RegistrationsSheet> {
  const url = new URL(`${GOOGLE_SHEETS_API}/${checkedId(targetId)}`);
  url.searchParams.set("fields", "spreadsheetId,properties.title,sheets.properties(sheetId,gridProperties(rowCount,columnCount))");
  const meta = await sheetsJson<SpreadsheetMeta>(await googleFetch(url.toString(), { method: "GET", headers: authHeaders(context), signal: context.signal }));
  const sheet = registrationsSheet(meta);
  if (!sheet) throw new IntegrationProviderError("target_missing", "The Registrations tab was deleted. Choose Resync to start a new spreadsheet.");
  return {
    title: (meta.properties?.title ?? "").slice(0, 200),
    rowCount: sheet.properties?.gridProperties?.rowCount ?? 0,
    columnCount: sheet.properties?.gridProperties?.columnCount ?? 0,
  };
}

/**
 * The key column of the Registrations tab: `keys[i]` is the key in grid row
 * i + 1 (row 0 is the header), "" for a row without one.
 */
export async function readRowKeys(context: IntegrationCallContext, targetId: string): Promise<{ rowCount: number; columnCount: number; keys: string[] }> {
  const url = new URL(`${GOOGLE_SHEETS_API}/${checkedId(targetId)}:getByDataFilter`);
  url.searchParams.set("fields", "sheets(properties(sheetId,gridProperties(rowCount,columnCount)),data(startRow,rowData(values(userEnteredValue))))");
  const meta = await sheetsJson<SpreadsheetMeta>(
    await googleFetch(url.toString(), {
      method: "POST",
      headers: { ...authHeaders(context), "Content-Type": "application/json" },
      body: JSON.stringify({
        includeGridData: true,
        dataFilters: [{ gridRange: { sheetId: REGISTRATIONS_SHEET_ID, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 } }],
      }),
      signal: context.signal,
    }),
  );
  const sheet = registrationsSheet(meta);
  if (!sheet) throw new IntegrationProviderError("target_missing", "The Registrations tab was deleted. Choose Resync to start a new spreadsheet.");
  const keys: string[] = [];
  for (const data of sheet.data ?? []) {
    const start = Math.max(1, data.startRow ?? 1);
    (data.rowData ?? []).forEach((row, index) => {
      const value = row.values?.[0]?.userEnteredValue?.stringValue;
      keys[start - 1 + index] = typeof value === "string" ? value : "";
    });
  }
  for (let index = 0; index < keys.length; index += 1) keys[index] ??= "";
  return { rowCount: sheet.properties?.gridProperties?.rowCount ?? keys.length + 1, columnCount: sheet.properties?.gridProperties?.columnCount ?? 0, keys };
}

async function batchUpdate(context: IntegrationCallContext, targetId: string, requests: SheetRequest[]) {
  if (requests.length === 0) return;
  const url = new URL(`${GOOGLE_SHEETS_API}/${checkedId(targetId)}:batchUpdate`);
  url.searchParams.set("fields", "spreadsheetId");
  const response = await googleFetch(url.toString(), {
    method: "POST",
    headers: { ...authHeaders(context), "Content-Type": "application/json" },
    body: JSON.stringify({ requests }),
    signal: context.signal,
  });
  if (!response.ok) throw await sheetsApiError(response);
  await response.body?.cancel().catch(() => undefined);
}

function widenColumns(columnCount: number, needed: number): SheetRequest[] {
  return columnCount < needed ? [{ appendDimension: { sheetId: REGISTRATIONS_SHEET_ID, dimension: "COLUMNS", length: needed - columnCount } }] : [];
}

/** Split row writes into batchUpdates of at most SHEETS_ROWS_PER_REQUEST rows and MAX_REQUEST_CHARS. */
export function chunkRowRequests(items: Array<{ request: SheetRequest; rows: number }>): SheetRequest[][] {
  const chunks: SheetRequest[][] = [];
  let current: SheetRequest[] = [];
  let rows = 0;
  let chars = 0;
  for (const item of items) {
    const size = JSON.stringify(item.request).length;
    if (current.length > 0 && (rows + item.rows > SHEETS_ROWS_PER_REQUEST || chars + size > MAX_REQUEST_CHARS)) {
      chunks.push(current);
      current = [];
      rows = 0;
      chars = 0;
    }
    current.push(item.request);
    rows += item.rows;
    chars += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Plan the writes for `rows` given the tab's current keys: update rows found by key, append the rest. */
export function planUpserts(keys: readonly string[], rows: readonly IntegrationRowWrite[], columns: readonly IntegrationColumn[]) {
  const rowIndexByKey = new Map<string, number>();
  keys.forEach((key, index) => {
    if (key && !rowIndexByKey.has(key)) rowIndexByKey.set(key, index + 1);
  });
  const items: Array<{ request: SheetRequest; rows: number }> = [];
  const appends: RowData[] = [];
  for (const row of rows) {
    const data = sheetRow(row.rowKey, columns, row.values);
    const rowIndex = rowIndexByKey.get(row.rowKey);
    if (rowIndex === undefined) appends.push(data);
    else items.push({ request: { updateCells: { start: { sheetId: REGISTRATIONS_SHEET_ID, rowIndex, columnIndex: 0 }, rows: [data], fields: "userEnteredValue" } }, rows: 1 });
  }
  // One appendCells per row keeps chunking simple; Google applies a batch's requests in order.
  for (const data of appends) items.push({ request: { appendCells: { sheetId: REGISTRATIONS_SHEET_ID, rows: [data], fields: "userEnteredValue" } }, rows: 1 });
  return items;
}

/** deleteDimension requests for every row holding one of `keys`, bottom-up so indexes stay valid. */
export function planDeletes(keys: readonly string[], rowCount: number, remove: ReadonlySet<string>): SheetRequest[] {
  const indexes = keys.flatMap((key, index) => (key && remove.has(key) ? [index + 1] : [])).sort((a, b) => b - a);
  if (indexes.length === 0) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const index of indexes) {
    const last = ranges[ranges.length - 1];
    if (last && last.start === index + 1) last.start = index;
    else ranges.push({ start: index, end: index + 1 });
  }
  const requests: SheetRequest[] = [];
  // Google refuses to delete every row below a frozen header: keep one blank row.
  if (indexes.length >= rowCount - 1) requests.push({ appendDimension: { sheetId: REGISTRATIONS_SHEET_ID, dimension: "ROWS", length: 1 } });
  for (const range of ranges) {
    requests.push({ deleteDimension: { range: { sheetId: REGISTRATIONS_SHEET_ID, dimension: "ROWS", startIndex: range.start, endIndex: range.end } } });
  }
  return requests;
}

async function createSpreadsheet(context: IntegrationCallContext, title: string, columns: readonly IntegrationColumn[]) {
  const url = new URL(GOOGLE_SHEETS_API);
  url.searchParams.set("fields", "spreadsheetId,properties.title");
  const created = await sheetsJson<SpreadsheetMeta>(
    await googleFetch(url.toString(), {
      method: "POST",
      headers: { ...authHeaders(context), "Content-Type": "application/json" },
      body: JSON.stringify({
        properties: { title },
        sheets: [
          {
            properties: {
              sheetId: REGISTRATIONS_SHEET_ID,
              title: REGISTRATIONS_SHEET_TITLE,
              gridProperties: { rowCount: 1000, columnCount: Math.max(26, columns.length + 1), frozenRowCount: 1 },
            },
          },
        ],
      }),
      signal: context.signal,
    }),
    { creating: true },
  );
  const spreadsheetId = created.spreadsheetId ?? "";
  if (!SPREADSHEET_ID.test(spreadsheetId)) throw new IntegrationProviderError("transient", "Google Sheets sent an unexpected answer; Yuyu will try again");
  return { targetId: spreadsheetId, targetLabel: (created.properties?.title ?? title).slice(0, 200), targetUrl: spreadsheetUrl(spreadsheetId) };
}

async function configOrThrow() {
  const config = await loadGoogleSheetsConfig();
  if (!config) throw new IntegrationProviderError("transient", "Google Sheets sync is turned off on this server");
  return config;
}

export const googleSheetsAdapter: IntegrationAdapter = {
  provider: "GOOGLE_SHEETS",
  isConfigured: async () => (await loadGoogleSheetsConfig()) !== null,
  connectPath(organisationSlug, reconnectId) {
    const params = new URLSearchParams({ organisation: organisationSlug });
    if (reconnectId) params.set("reconnect", reconnectId);
    return `${GOOGLE_SHEETS_START_PATH}?${params.toString()}`;
  },
  quota: GOOGLE_SHEETS_QUOTA,
  // The key in column A is the IntegrationSyncRow id: known before any write.
  externalIdIsRowKey: true,
  needsRefresh: googleNeedsRefresh,
  async refreshCredentials({ credentials, signal }) {
    return refreshGoogleCredentials(await configOrThrow(), credentials, signal);
  },
  async ensureTarget(context) {
    if (context.targetId) {
      try {
        const sheet = await getRegistrationsSheet(context, context.targetId);
        return { targetId: context.targetId, targetLabel: sheet.title || context.title, targetUrl: spreadsheetUrl(context.targetId) };
      } catch (error) {
        // Resync after the spreadsheet (or its tab) was deleted or unshared: start a new one.
        if (!(error instanceof IntegrationProviderError && error.kind === "target_missing")) throw error;
      }
    }
    return createSpreadsheet(context, context.title, context.columns);
  },
  async prepareTarget(context) {
    const sheet = await getRegistrationsSheet(context, context.targetId);
    const requests: SheetRequest[] = [];
    // Resync: clear the whole tab, so a removed column or a deleted guest leaves nothing behind.
    if (context.reset) requests.push({ updateCells: { range: { sheetId: REGISTRATIONS_SHEET_ID }, fields: "userEnteredValue,userEnteredFormat" } });
    requests.push(...widenColumns(sheet.columnCount, context.columns.length + 1));
    requests.push({ updateCells: { start: { sheetId: REGISTRATIONS_SHEET_ID, rowIndex: 0, columnIndex: 0 }, rows: [headerRow(context.columns)], fields: "userEnteredValue,userEnteredFormat.textFormat.bold" } });
    requests.push({ updateSheetProperties: { properties: { sheetId: REGISTRATIONS_SHEET_ID, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount" } });
    requests.push({ updateDimensionProperties: { range: { sheetId: REGISTRATIONS_SHEET_ID, dimension: "COLUMNS", startIndex: 0, endIndex: 1 }, properties: { hiddenByUser: true }, fields: "hiddenByUser" } });
    await batchUpdate(context, context.targetId, requests);
    // A cleared tab has no rows left: every registration is written again as new.
    return { externalIdsValid: !context.reset };
  },
  async upsertRows(context) {
    if (context.rows.length === 0) return [];
    const sheet = await readRowKeys(context, context.targetId);
    const chunks = chunkRowRequests(planUpserts(sheet.keys, context.rows, context.columns));
    chunks[0]!.unshift(...widenColumns(sheet.columnCount, context.columns.length + 1));
    for (const requests of chunks) await batchUpdate(context, context.targetId, requests);
    // The key is the row's identity in the sheet.
    return context.rows.map((row) => ({ rowKey: row.rowKey, externalId: row.rowKey }));
  },
  async deleteRows(context) {
    if (context.externalIds.length === 0) return;
    const sheet = await readRowKeys(context, context.targetId);
    await batchUpdate(context, context.targetId, planDeletes(sheet.keys, sheet.rowCount, new Set(context.externalIds)));
  },
  async revoke({ credentials, signal }) {
    await revokeGoogleGrant(credentials, signal);
  },
};
