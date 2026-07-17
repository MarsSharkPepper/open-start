/**
 * HTTP client for python-server (FastAPI on :8000).
 *
 * Built on undici for SSE-friendly streaming. Three concerns:
 *
 *   1. **JWT lifecycle** — `setTokens` stores access+refresh in memory.
 *      Outgoing requests get `Authorization: Bearer <access>`. When access is
 *      within 60s of expiry, the next call transparently refreshes first.
 *   2. **Error envelope** — server wraps errors as `{detail: {type, message}}`.
 *      `GatewayError` exposes `.kind` (the `type` field) so callers can branch
 *      on invalid_credentials / email_taken / invalid_token / etc.
 *   3. **Streaming** — `streamMessages()` returns an async iterable of raw SSE
 *      chunks (`event:` + `data:` pairs). Phase 4 wires this into the agent
 *      loop's accumulator.
 *
 * Auth endpoints:
 *   POST /v1/auth/register  {email, password}      → {access, refresh}  (201)
 *   POST /v1/auth/login     {email, password}      → {access, refresh}  (200)
 *   POST /v1/auth/refresh   {refresh}              → {access, refresh}  (200, both rotate)
 *
 * Quota:
 *   GET  /v1/quota/today                            → {used, daily_token_limit, max_tokens_per_request, window}
 *
 * Messages:
 *   POST /v1/messages       (raw Anthropic body)    → SSE stream when stream:true
 *
 * No /v1/models endpoint — model IDs are pass-through, server accepts anything
 * starting with "claude".
 */

import { request, type Dispatcher } from 'undici';

const REFRESH_THRESHOLD_MS = 60_000; // refresh when access expires within 60s

export interface TokenPair {
  access: string;
  refresh: string;
}

export interface QuotaToday {
  used: number;
  daily_token_limit: number;
  max_tokens_per_request: number;
  window: string;
}

/**
 * Error from python-server. `kind` is the server's `detail.type` field
 * (e.g. "invalid_credentials", "email_taken", "invalid_token",
 * "model_family_mismatch", "missing_field"). `status` is the HTTP code.
 */
export class GatewayError extends Error {
  readonly kind: string;
  readonly status: number;
  constructor(kind: string, message: string, status: number) {
    super(message);
    this.name = 'GatewayError';
    this.kind = kind;
    this.status = status;
  }
}

export interface GatewayOptions {
  baseUrl: string;
  /** Inject a custom Dispatcher (for tests / connection pooling). */
  dispatcher?: Dispatcher;
}

export class Gateway {
  private readonly baseUrl: string;
  private readonly dispatcher?: Dispatcher;
  private access: string | null = null;
  private refresh: string | null = null;
  private refreshPromise: Promise<TokenPair> | null = null;
  /** Last known email — used by the persistence callback for the keychain sidecar. */
  lastEmail = '';

  /**
   * Token callback — fires whenever login / register / refresh produces new
   * tokens. Set this after construction (e.g. main wires it to the keychain
   * persistence routine once safeStorage is available).
   */
  onTokens?: (tokens: TokenPair) => void;

  constructor(opts: GatewayOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.dispatcher = opts.dispatcher;
  }

  // ─── token state ───────────────────────────────────────────────────────

  setTokens(t: TokenPair): void {
    this.access = t.access;
    this.refresh = t.refresh;
    this.onTokens?.(t);
  }

  getTokens(): TokenPair | null {
    if (this.access === null || this.refresh === null) return null;
    return { access: this.access, refresh: this.refresh };
  }

  clearTokens(): void {
    this.access = null;
    this.refresh = null;
  }

  /**
   * Decode a JWT payload without verifying (we don't have the server secret
   * and we only need the `exp` claim). Returns null for malformed tokens.
   */
  static jwtExp(token: string): number | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      // base64url → base64
      const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
      const pad = b64.length % 4 === 0 ? b64 : b64 + '='.repeat(4 - (b64.length % 4));
      const json = Buffer.from(pad, 'base64').toString('utf8');
      const payload = JSON.parse(json) as { exp?: unknown };
      const exp = payload.exp;
      return typeof exp === 'number' ? exp * 1000 : null;
    } catch {
      return null;
    }
  }

  private accessExpiresWithin(ms: number): boolean {
    if (this.access === null) return true;
    const exp = Gateway.jwtExp(this.access);
    if (exp === null) return false; // can't tell → assume valid
    return exp - Date.now() < ms;
  }

  /**
   * Refresh once, deduping concurrent callers onto a single in-flight request.
   * Throws GatewayError(kind="invalid_token") on failure — caller should
   * force re-login.
   */
  refreshOnce(): Promise<TokenPair> {
    if (this.refreshPromise) return this.refreshPromise;
    if (this.refresh === null) {
      return Promise.reject(new GatewayError('no_refresh_token', 'no refresh token stored', 0));
    }
    const refresh = this.refresh;
    this.refreshPromise = (async () => {
      try {
        const t = await this.doRefresh(refresh);
        this.setTokens(t);
        return t;
      } finally {
        this.refreshPromise = null;
      }
    })();
    return this.refreshPromise;
  }

  // ─── auth endpoints ────────────────────────────────────────────────────

  async register(email: string, password: string): Promise<TokenPair> {
    const t = await this.doAuth('/v1/auth/register', { email, password });
    this.lastEmail = email;
    this.setTokens(t);
    return t;
  }

  async login(email: string, password: string): Promise<TokenPair> {
    const t = await this.doAuth('/v1/auth/login', { email, password });
    this.lastEmail = email;
    this.setTokens(t);
    return t;
  }

  logout(): void {
    this.clearTokens();
  }

  private async doAuth(path: string, body: Record<string, unknown>): Promise<TokenPair> {
    const { status, json } = await this.raw('POST', path, body, /*auth*/ false);
    const data = json as { access?: string; refresh?: string };
    if (status >= 200 && status < 300 && data.access && data.refresh) {
      return { access: data.access, refresh: data.refresh };
    }
    throw gatewayErrorFrom(status, json);
  }

  private async doRefresh(refresh: string): Promise<TokenPair> {
    const { status, json } = await this.raw('POST', '/v1/auth/refresh', { refresh }, false);
    const data = json as { access?: string; refresh?: string };
    if (status >= 200 && status < 300 && data.access && data.refresh) {
      return { access: data.access, refresh: data.refresh };
    }
    throw gatewayErrorFrom(status, json);
  }

  // ─── quota ─────────────────────────────────────────────────────────────

  async fetchQuota(): Promise<QuotaToday> {
    await this.ensureFreshAccess();
    const { status, json } = await this.raw('GET', '/v1/quota/today', null, true);
    if (status >= 200 && status < 300) {
      const d = json as Partial<QuotaToday>;
      return {
        used: d.used ?? 0,
        daily_token_limit: d.daily_token_limit ?? 0,
        max_tokens_per_request: d.max_tokens_per_request ?? 0,
        window: d.window ?? '',
      };
    }
    throw gatewayErrorFrom(status, json);
  }

  // ─── messages (SSE) ────────────────────────────────────────────────────
  //
  // Returns an async iterable of parsed SSE events. Each event is the
  // `{event, data}` shape — Phase 4's agent-loop accumulator interprets the
  // Anthropic event sequence (message_start → content_block_start/delta/stop
  // → message_delta → message_stop). Terminates on the literal `data: [DONE]`
  // sentinel sent by python-server sse.py.

  async *streamMessages(
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncIterable<{ event: string | null; data: string }> {
    await this.ensureFreshAccess();
    if (this.access === null) {
      throw new GatewayError('unauthorized', 'not logged in', 401);
    }
    const res = await request(`${this.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.access}`,
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ ...body, stream: true }),
      dispatcher: this.dispatcher,
      signal,
    });
    if (res.statusCode !== 200) {
      const text = await res.body.text();
      let json: unknown = text;
      try { json = JSON.parse(text); } catch { /* keep as text */ }
      throw gatewayErrorFrom(res.statusCode, json);
    }
    yield* parseSseStream(res.body);
  }

  // ─── request machinery ─────────────────────────────────────────────────

  private async ensureFreshAccess(): Promise<void> {
    if (this.access === null) {
      throw new GatewayError('unauthorized', 'not logged in', 401);
    }
    if (this.accessExpiresWithin(REFRESH_THRESHOLD_MS)) {
      await this.refreshOnce();
    }
  }

  private async raw(
    method: 'GET' | 'POST',
    path: string,
    body: Record<string, unknown> | null,
    auth: boolean,
  ): Promise<{ status: number; json: unknown }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== null) {
      headers['content-type'] = 'application/json';
    }
    if (auth && this.access) {
      headers.authorization = `Bearer ${this.access}`;
    }
    const res = await request(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      dispatcher: this.dispatcher,
    });
    const text = await res.body.text();
    let json: unknown;
    try {
      json = text.length === 0 ? {} : JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { status: res.statusCode, json };
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────

function gatewayErrorFrom(status: number, json: unknown): GatewayError {
  // FastAPI error envelope: {detail: {type, message}}. Fall back gracefully.
  const detail = (json as { detail?: unknown })?.detail;
  if (detail && typeof detail === 'object') {
    const d = detail as { type?: string; message?: string };
    return new GatewayError(d.type ?? 'unknown', d.message ?? JSON.stringify(json), status);
  }
  if (typeof detail === 'string') {
    return new GatewayError('unknown', detail, status);
  }
  return new GatewayError('unknown', JSON.stringify(json), status);
}

/**
 * Parse an SSE byte stream into `{event, data}` events. Implements the
 * Server-Sent Events event-stream grammar enough to handle python-server's
 * Anthropic-shaped output:
 *
 *   event: <name>\n
 *   data: <json-line>\n
 *   \n                  ← dispatches the event
 *
 * `data:` may span multiple lines (concatenate with `\n`). The literal
 * sentinel `data: [DONE]` terminates the stream.
 */
async function* parseSseStream(
  body: NodeJS.ReadableStream,
): AsyncIterable<{ event: string | null; data: string }> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: body as NodeJS.ReadableStream, crlfDelay: Infinity });
  let event: string | null = null;
  const dataLines: string[] = [];
  for await (const line of rl) {
    if (line === '') {
      // Blank line dispatches the accumulated event.
      if (dataLines.length > 0) {
        const data = dataLines.join('\n');
        if (data === '[DONE]') return;
        yield { event, data };
      }
      event = null;
      dataLines.length = 0;
      continue;
    }
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    // Other line types (id:, retry:, comments) are ignored.
  }
  // Flush any final non-blank-terminated event.
  if (dataLines.length > 0) {
    const data = dataLines.join('\n');
    if (data !== '[DONE]') yield { event, data };
  }
}
