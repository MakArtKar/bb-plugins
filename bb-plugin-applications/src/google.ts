// Google APIs for the plugin: OAuth 2.0 (web client), Gmail (search, read
// metadata, drafts) and Calendar (events for deadlines and interviews).
//
// The OAuth client (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET) lives in a dotenv
// file that `bb secret request` writes; the refresh token lives in the
// plugin's storage. Nothing here logs a token.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.events",
];

export interface ClientCredentials {
  clientId: string;
  clientSecret: string;
}

export interface StoredToken {
  refreshToken: string;
  email?: string;
  scope: string;
  connectedAt: string;
}

export function envFilePath(configured: string): string {
  if (configured.trim()) return configured.trim().replace(/^~/, homedir());
  return join(homedir(), ".config", "bb-applications", "google.env");
}

/** Reads GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET from the dotenv file; null when it is missing or incomplete. */
export function readClient(file: string): ClientCredentials | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    values.set(match[1]!, value);
  }
  const clientId = values.get("GOOGLE_CLIENT_ID");
  const clientSecret = values.get("GOOGLE_CLIENT_SECRET");
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

export function authUrl(client: ClientCredentials, redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

async function tokenRequest(params: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new Error(`Google token endpoint: ${String(body.error ?? response.status)}${body.error_description ? ` — ${String(body.error_description)}` : ""}`);
  return body;
}

/** Exchanges the authorization code for tokens. */
export async function exchangeCode(client: ClientCredentials, code: string, redirectUri: string): Promise<StoredToken> {
  const body = await tokenRequest({ code, client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" });
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  if (!refreshToken) throw new Error("Google returned no refresh token; remove the app's access at myaccount.google.com/permissions and connect again");
  let email: string | undefined;
  if (typeof body.id_token === "string") {
    try {
      const payload = JSON.parse(Buffer.from(body.id_token.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: string };
      email = payload.email;
    } catch {
      email = undefined;
    }
  }
  return { refreshToken, email, scope: String(body.scope ?? ""), connectedAt: new Date().toISOString() };
}

/** A Google API client with an access token that refreshes itself. */
export class Google {
  private access: { token: string; expires: number } | null = null;

  constructor(
    private readonly client: ClientCredentials,
    private readonly stored: StoredToken,
  ) {}

  get email(): string | undefined {
    return this.stored.email;
  }

  private async token(): Promise<string> {
    if (this.access && this.access.expires > Date.now() + 60_000) return this.access.token;
    const body = await tokenRequest({
      refresh_token: this.stored.refreshToken,
      client_id: this.client.clientId,
      client_secret: this.client.clientSecret,
      grant_type: "refresh_token",
    });
    const token = String(body.access_token ?? "");
    if (!token) throw new Error("Google returned no access token");
    this.access = { token, expires: Date.now() + Number(body.expires_in ?? 3000) * 1000 };
    return token;
  }

  async request<T>(method: string, url: string, body?: unknown): Promise<T> {
    const response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status === 204) return undefined as T;
    const json = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!response.ok) throw new Error(`${method} ${new URL(url).pathname}: ${response.status} ${json.error?.message ?? ""}`.trim());
    return json as T;
  }

  // --- Gmail -------------------------------------------------------------------

  /** Messages that match a Gmail search, newest first, with sender, subject and snippet. */
  async searchMail(query: string, max = 10): Promise<Array<{ id: string; threadId: string; from: string; to: string; subject: string; date: string; snippet: string }>> {
    const list = await this.request<{ messages?: Array<{ id: string; threadId: string }> }>(
      "GET",
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?${new URLSearchParams({ q: query, maxResults: String(max) })}`,
    );
    const out = [];
    for (const item of list.messages ?? []) {
      const message = await this.request<{ id: string; threadId: string; snippet?: string; internalDate?: string; payload?: { headers?: Array<{ name: string; value: string }> } }>(
        "GET",
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${item.id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject`,
      );
      const header = (name: string) => message.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
      out.push({
        id: message.id,
        threadId: message.threadId,
        from: header("From"),
        to: header("To"),
        subject: header("Subject"),
        date: new Date(Number(message.internalDate ?? Date.now())).toISOString(),
        snippet: decodeEntities(message.snippet ?? ""),
      });
    }
    return out;
  }

  /** A draft in the user's Gmail (not sent). Returns the draft id. */
  async createDraft(to: string, subject: string, text: string): Promise<string> {
    const raw = [
      `To: ${to}`,
      `Subject: =?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(text, "utf8").toString("base64"),
    ].join("\r\n");
    const draft = await this.request<{ id: string }>("POST", "https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
      message: { raw: Buffer.from(raw, "utf8").toString("base64url") },
    });
    return draft.id;
  }

  // --- Calendar --------------------------------------------------------------------

  /** Creates or updates an event in the primary calendar. Returns its id. */
  async putEvent(existingId: string | undefined, event: CalendarEvent): Promise<string> {
    const body = toGoogleEvent(event);
    if (existingId) {
      try {
        const updated = await this.request<{ id: string }>("PUT", `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(existingId)}`, body);
        return updated.id;
      } catch (error) {
        if (!/: (404|410) /.test(String(error))) throw error;
      }
    }
    const created = await this.request<{ id: string }>("POST", "https://www.googleapis.com/calendar/v3/calendars/primary/events", body);
    return created.id;
  }

  async deleteEvent(id: string): Promise<void> {
    try {
      await this.request("DELETE", `https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(id)}`);
    } catch (error) {
      if (!/: (404|410) /.test(String(error))) throw error;
    }
  }
}

export interface CalendarEvent {
  title: string;
  /** YYYY-MM-DD (all day) or an ISO instant. */
  start: string;
  end?: string;
  description?: string;
  location?: string;
}

function nextDay(day: string): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export function toGoogleEvent(event: CalendarEvent): Record<string, unknown> {
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(event.start);
  const start = allDay ? { date: event.start } : { dateTime: new Date(event.start).toISOString(), timeZone: "Europe/Berlin" };
  const end = allDay
    ? { date: event.end && /^\d{4}-\d{2}-\d{2}$/.test(event.end) ? nextDay(event.end) : nextDay(event.start) }
    : { dateTime: new Date(event.end ?? Date.parse(event.start) + 60 * 60_000).toISOString(), timeZone: "Europe/Berlin" };
  return {
    summary: event.title,
    description: event.description,
    location: event.location,
    start,
    end,
    reminders: allDay ? { useDefault: false, overrides: [{ method: "popup", minutes: 24 * 60 - 9 * 60 }] } : { useDefault: false, overrides: [{ method: "popup", minutes: 60 }, { method: "popup", minutes: 24 * 60 }] },
  };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The email address inside `Name <addr@x>`. */
export function addressOf(from: string): string {
  return (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase();
}
