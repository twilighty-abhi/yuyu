/**
 * An in-memory stand-in for the Google endpoints Google Sheets sync calls
 * (docs/INTEGRATIONS.md, "Google Sheets"): the OAuth token and revoke
 * endpoints, Drive "about", and the Sheets REST calls the adapter makes
 * (create, get, getByDataFilter, batchUpdate). Install it with
 * `vi.stubGlobal("fetch", google.fetch)`. It enforces what real Sheets does
 * where the adapter depends on it: bearer tokens, grid limits, appendCells
 * after the last row with data, and refusing to delete every row below a
 * frozen header.
 */

export type FakeSheet = { title: string; rowCount: number; columnCount: number; frozenRowCount: number; hiddenColumns: Set<number>; cells: string[][]; boldRows: Set<number> };
export type FakeSpreadsheet = { title: string; sheets: Map<number, FakeSheet>; owner: string };
export type FakeRequest = { method: string; url: string; authorization: string | null; body: string };

type CellIn = { userEnteredValue?: { stringValue?: string; formulaValue?: string } };
type RowIn = { values: CellIn[] };
type GridRangeIn = { sheetId: number; dimension?: "ROWS" | "COLUMNS"; startIndex: number; endIndex: number };
/** The batchUpdate requests the adapter sends, as far as the fake models them. */
type SheetRequestIn = {
  updateCells?: { range?: { sheetId: number }; start: { sheetId: number; rowIndex: number; columnIndex: number }; rows?: RowIn[]; fields: string };
  appendCells?: { sheetId: number; rows: RowIn[]; fields: string };
  appendDimension?: { sheetId: number; dimension: "ROWS" | "COLUMNS"; length: number };
  deleteDimension?: { range: GridRangeIn };
  updateSheetProperties?: { properties: { sheetId: number; gridProperties: { frozenRowCount: number } } };
  updateDimensionProperties?: { range: GridRangeIn };
};

type Failure = { match: (request: FakeRequest) => boolean; status: number; body: unknown; headers?: Record<string, string>; times: number };

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function gridError(message: string) {
  return json(400, { error: { code: 400, status: "INVALID_ARGUMENT", message } });
}

export function createFakeGoogleSheets(options: { clientId?: string; clientSecret?: string } = {}) {
  const clientId = options.clientId ?? "fake-client.apps.googleusercontent.test";
  const clientSecret = options.clientSecret ?? "fake-client-secret";
  const spreadsheets = new Map<string, FakeSpreadsheet>();
  /** access token → account email */
  const accessTokens = new Map<string, string>();
  /** refresh token → account email */
  const refreshTokens = new Map<string, string>();
  /** authorisation code → { email, challenge, scope } */
  const codes = new Map<string, { email: string; challenge: string; scope: string; refresh: boolean }>();
  const requests: FakeRequest[] = [];
  const failures: Failure[] = [];
  const revoked: string[] = [];
  let counter = 0;
  const id = (prefix: string) => `${prefix}${(++counter).toString().padStart(4, "0")}${"x".repeat(36)}`.slice(0, 44);

  function issueAccess(email: string) {
    const token = `ya29.fake-${++counter}`;
    accessTokens.set(token, email);
    return token;
  }

  function lastDataRow(sheet: FakeSheet) {
    for (let row = sheet.cells.length - 1; row >= 0; row -= 1) if ((sheet.cells[row] ?? []).some((value) => value !== "")) return row;
    return -1;
  }

  function writeRow(sheet: FakeSheet, rowIndex: number, values: CellIn[], bold = false) {
    if (rowIndex >= sheet.rowCount) throw gridError(`Range exceeds grid limits. Max rows: ${sheet.rowCount}`);
    if (values.length > sheet.columnCount) throw gridError(`Range exceeds grid limits. Max columns: ${sheet.columnCount}`);
    const row = sheet.cells[rowIndex] ?? [];
    values.forEach((value, column) => {
      if (value.userEnteredValue?.formulaValue !== undefined) throw new Error("The adapter must never write a formula");
      row[column] = value.userEnteredValue?.stringValue ?? "";
    });
    sheet.cells[rowIndex] = row;
    if (bold) sheet.boldRows.add(rowIndex);
  }

  function applyRequest(spreadsheet: FakeSpreadsheet, request: SheetRequestIn) {
    const sheetOf = (sheetId: number) => {
      const sheet = spreadsheet.sheets.get(sheetId ?? 0);
      if (!sheet) throw gridError(`No grid with id: ${sheetId}`);
      return sheet;
    };
    if (request.updateCells) {
      const update = request.updateCells;
      if (update.range) {
        const sheet = sheetOf(update.range.sheetId);
        if (update.rows) throw new Error("fake: range with rows is not modelled");
        sheet.cells = [];
        sheet.boldRows.clear();
        return;
      }
      const sheet = sheetOf(update.start.sheetId);
      if (update.start.columnIndex !== 0) throw new Error("fake: only column 0 starts are modelled");
      (update.rows ?? []).forEach((row, offset) => writeRow(sheet, update.start.rowIndex + offset, row.values, String(update.fields).includes("bold")));
      return;
    }
    if (request.appendCells) {
      const sheet = sheetOf(request.appendCells.sheetId);
      for (const row of request.appendCells.rows) {
        const at = lastDataRow(sheet) + 1;
        if (at >= sheet.rowCount) sheet.rowCount = at + 1;
        writeRow(sheet, at, row.values);
      }
      return;
    }
    if (request.appendDimension) {
      const sheet = sheetOf(request.appendDimension.sheetId);
      if (request.appendDimension.dimension === "ROWS") sheet.rowCount += request.appendDimension.length;
      else sheet.columnCount += request.appendDimension.length;
      return;
    }
    if (request.deleteDimension) {
      const range = request.deleteDimension.range;
      const sheet = sheetOf(range.sheetId);
      if (range.dimension !== "ROWS") throw new Error("fake: only row deletion is modelled");
      const count = range.endIndex - range.startIndex;
      if (sheet.rowCount - count <= sheet.frozenRowCount) throw gridError("Sorry, it is not possible to delete all non-frozen rows.");
      sheet.cells.splice(range.startIndex, count);
      sheet.rowCount -= count;
      return;
    }
    if (request.updateSheetProperties) {
      const sheet = sheetOf(request.updateSheetProperties.properties.sheetId);
      sheet.frozenRowCount = request.updateSheetProperties.properties.gridProperties.frozenRowCount;
      return;
    }
    if (request.updateDimensionProperties) {
      const range = request.updateDimensionProperties.range;
      const sheet = sheetOf(range.sheetId);
      for (let column = range.startIndex; column < range.endIndex; column += 1) sheet.hiddenColumns.add(column);
      return;
    }
    throw new Error(`fake: request ${Object.keys(request).join(",")} is not modelled`);
  }

  function sheetJson(sheetId: number, sheet: FakeSheet) {
    return { properties: { ...(sheetId === 0 ? {} : { sheetId }), title: sheet.title, gridProperties: { rowCount: sheet.rowCount, columnCount: sheet.columnCount } } };
  }

  async function handle(request: FakeRequest): Promise<Response> {
    const url = new URL(request.url);
    const failure = failures.find((item) => item.times > 0 && item.match(request));
    if (failure) {
      failure.times -= 1;
      return json(failure.status, failure.body, failure.headers);
    }

    if (url.host === "oauth2.googleapis.com" && url.pathname === "/token") {
      const form = new URLSearchParams(request.body);
      if (form.get("client_id") !== clientId || form.get("client_secret") !== clientSecret) return json(401, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code") {
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (!code) return json(400, { error: "invalid_grant" });
        const { createHash } = await import("node:crypto");
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (challenge !== code.challenge) return json(400, { error: "invalid_grant" });
        const refresh = code.refresh ? `1//fake-refresh-${++counter}` : undefined;
        if (refresh) refreshTokens.set(refresh, code.email);
        return json(200, { access_token: issueAccess(code.email), expires_in: 3599, scope: code.scope, token_type: "Bearer", ...(refresh ? { refresh_token: refresh } : {}) });
      }
      if (form.get("grant_type") === "refresh_token") {
        const email = refreshTokens.get(form.get("refresh_token") ?? "");
        if (!email) return json(400, { error: "invalid_grant" });
        return json(200, { access_token: issueAccess(email), expires_in: 3599, scope: "https://www.googleapis.com/auth/drive.file", token_type: "Bearer" });
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.host === "oauth2.googleapis.com" && url.pathname === "/revoke") {
      const token = new URLSearchParams(request.body).get("token") ?? "";
      const email = refreshTokens.get(token) ?? accessTokens.get(token);
      if (!email) return json(400, { error: "invalid_token" });
      revoked.push(token);
      // A revoked grant ends every token of the account.
      for (const [key, value] of [...refreshTokens]) if (value === email) refreshTokens.delete(key);
      for (const [key, value] of [...accessTokens]) if (value === email) accessTokens.delete(key);
      return new Response(null, { status: 200 });
    }

    const bearer = request.authorization?.startsWith("Bearer ") ? request.authorization.slice(7) : "";
    const account = accessTokens.get(bearer);
    if (!account) return json(401, { error: { code: 401, status: "UNAUTHENTICATED", message: "Request had invalid authentication credentials." } });

    if (url.host === "www.googleapis.com" && url.pathname === "/drive/v3/about") {
      return json(200, { user: { emailAddress: account, displayName: "Fake Account" } });
    }
    if (url.host !== "sheets.googleapis.com") return json(404, { error: { code: 404, message: "Not found" } });

    if (url.pathname === "/v4/spreadsheets" && request.method === "POST") {
      const body = JSON.parse(request.body);
      const spreadsheetId = id("sp");
      const sheets = new Map<number, FakeSheet>();
      for (const sheet of body.sheets ?? [{ properties: { sheetId: 0, title: "Sheet1" } }]) {
        const grid = sheet.properties.gridProperties ?? {};
        sheets.set(sheet.properties.sheetId ?? 0, { title: sheet.properties.title, rowCount: grid.rowCount ?? 1000, columnCount: grid.columnCount ?? 26, frozenRowCount: grid.frozenRowCount ?? 0, hiddenColumns: new Set(), cells: [], boldRows: new Set() });
      }
      spreadsheets.set(spreadsheetId, { title: body.properties?.title ?? "Untitled", sheets, owner: account });
      return json(200, { spreadsheetId, properties: { title: body.properties?.title } });
    }
    const match = /^\/v4\/spreadsheets\/([^/:]+)(?::(getByDataFilter|batchUpdate))?$/.exec(url.pathname);
    if (!match) return json(404, { error: { code: 404, message: "Not found" } });
    const spreadsheet = spreadsheets.get(decodeURIComponent(match[1]!));
    if (!spreadsheet) return json(404, { error: { code: 404, status: "NOT_FOUND", message: "Requested entity was not found." } });
    if (spreadsheet.owner !== account) return json(403, { error: { code: 403, status: "PERMISSION_DENIED", message: "The caller does not have permission" } });

    if (!match[2] && request.method === "GET") {
      return json(200, { spreadsheetId: match[1], properties: { title: spreadsheet.title }, sheets: [...spreadsheet.sheets].map(([sheetId, sheet]) => sheetJson(sheetId, sheet)) });
    }
    if (match[2] === "getByDataFilter") {
      const body = JSON.parse(request.body);
      const range = body.dataFilters[0].gridRange;
      const sheet = spreadsheet.sheets.get(range.sheetId ?? 0);
      if (!sheet) return gridError(`No grid with id: ${range.sheetId}`);
      const rows = sheet.cells.slice(range.startRowIndex ?? 0, lastDataRow(sheet) + 1);
      return json(200, {
        sheets: [...spreadsheet.sheets].map(([sheetId, item]) => ({
          ...sheetJson(sheetId, item),
          ...(item === sheet
            ? { data: [{ startRow: range.startRowIndex, rowData: Array.from(rows, (row) => (row?.[0] ? { values: [{ userEnteredValue: { stringValue: row[0] } }] } : {})) }] }
            : {}),
        })),
      });
    }
    if (match[2] === "batchUpdate") {
      const body = JSON.parse(request.body);
      // All or nothing, like Google.
      const snapshot = structuredClone([...spreadsheet.sheets]);
      try {
        for (const item of body.requests) applyRequest(spreadsheet, item);
      } catch (error) {
        spreadsheet.sheets = new Map(snapshot);
        if (error instanceof Response) return error;
        throw error;
      }
      return json(200, { spreadsheetId: match[1] });
    }
    return json(404, { error: { code: 404, message: "Not found" } });
  }

  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (init.redirect !== "error") throw new Error("Google requests must refuse redirects");
    if (init.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const headers = new Headers(init.headers);
    const request: FakeRequest = { method: init.method ?? "GET", url, authorization: headers.get("authorization"), body: typeof init.body === "string" ? init.body : "" };
    requests.push(request);
    return handle(request);
  };

  return {
    clientId,
    clientSecret,
    fetch: fetchImpl,
    spreadsheets,
    requests,
    revoked,
    accessTokens,
    refreshTokens,
    /** Google's consent screen granting a code for `email` with this PKCE challenge. */
    grantCode(email: string, challenge: string, grant: { scope?: string; refresh?: boolean } = {}) {
      const code = `4/fake-code-${++counter}`;
      codes.set(code, { email, challenge, scope: grant.scope ?? "https://www.googleapis.com/auth/drive.file", refresh: grant.refresh ?? true });
      return code;
    },
    /** Credentials as if a connection had just been made. */
    connect(email: string) {
      const refresh = `1//fake-refresh-${++counter}`;
      refreshTokens.set(refresh, email);
      return { accessToken: issueAccess(email), refreshToken: refresh, expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    },
    /** Make the next `times` requests matching `match` answer with this status and body. */
    failNext(match: (request: FakeRequest) => boolean, status: number, body: unknown, options: { times?: number; headers?: Record<string, string> } = {}) {
      failures.push({ match, status, body, headers: options.headers, times: options.times ?? 1 });
    },
    /** Rows below the header of a spreadsheet's Registrations tab, as arrays of cell text. */
    rows(spreadsheetId: string) {
      const sheet = spreadsheets.get(spreadsheetId)?.sheets.get(0);
      if (!sheet) return [];
      return Array.from(sheet.cells.slice(1), (row) => Array.from(row ?? [], (value) => value ?? "")).filter((row) => row.some((value) => value !== ""));
    },
    header(spreadsheetId: string) {
      return spreadsheets.get(spreadsheetId)?.sheets.get(0)?.cells[0] ?? [];
    },
    sheet(spreadsheetId: string) {
      return spreadsheets.get(spreadsheetId)?.sheets.get(0);
    },
  };
}

export type FakeGoogleSheets = ReturnType<typeof createFakeGoogleSheets>;
