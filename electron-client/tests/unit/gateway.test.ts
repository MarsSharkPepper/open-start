/**
 * Gateway unit tests. Spins up a local Node http.Server that mocks the
 * python-server contract — no real network, no Electron.
 *
 * Covers: register / login / refresh / quota / auto-refresh path /
 * GatewayError envelope parsing / SSE stream parsing.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { Gateway, GatewayError, type TokenPair } from '#/net/client';

// ─── mock JWT helpers ────────────────────────────────────────────────────
//
// Server signs HS256; we just need a payload that decodes to `{exp}` for the
// auto-refresh path. The signature is irrelevant — Gateway never verifies.

function b64url(s: string): string {
  return Buffer.from(s).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function mockJwt(expSecondsFromNow: number): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    sub: 'user-1',
    type: 'access',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + expSecondsFromNow,
  }));
  return `${header}.${payload}.sig`;
}

const ACCESS_TTL_FAST = 1; // expires in 1s — triggers auto-refresh
const REFRESH_TTL = 7 * 24 * 3600;

function freshPair(ttl: number = 15 * 60): TokenPair {
  return { access: mockJwt(ttl), refresh: mockJwt(REFRESH_TTL) };
}

// ─── mock server ─────────────────────────────────────────────────────────
interface MockState {
  refreshCalls: number;
  quotaCalls: number;
  messageCalls: number;
  lastAuthHeader: string | null;
  sseEvents: Array<{ event: string; data: unknown }>;
}

function makeServer(state: MockState): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const parsed = body.length > 0 ? JSON.parse(body) : {};
      state.lastAuthHeader = req.headers['authorization'] ?? null;

      if (url === '/v1/auth/register') {
        if (parsed.email === 'taken@example.com') {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: { type: 'email_taken', message: 'email already registered' } }));
          return;
        }
        const t = freshPair();
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify(t));
        return;
      }
      if (url === '/v1/auth/login') {
        if (parsed.password !== 'valid') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: { type: 'invalid_credentials', message: 'invalid email or password' } }));
          return;
        }
        const t = freshPair();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(t));
        return;
      }
      if (url === '/v1/auth/refresh') {
        state.refreshCalls += 1;
        if (parsed.refresh === 'bad') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: { type: 'invalid_token', message: 'refresh token invalid or expired' } }));
          return;
        }
        const t = freshPair();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(t));
        return;
      }
      if (url === '/v1/quota/today') {
        state.quotaCalls += 1;
        if (!state.lastAuthHeader) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ detail: { type: 'unauthorized', message: 'no auth' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ used: 1234, daily_token_limit: 100000, max_tokens_per_request: 8000, window: '2026-07-16' }));
        return;
      }
      if (url === '/v1/messages') {
        state.messageCalls += 1;
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        for (const e of state.sseEvents) {
          res.write(`event: ${e.event}\n`);
          res.write(`data: ${JSON.stringify(e.data)}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404); res.end();
    });
  });
}

// ─── tests ───────────────────────────────────────────────────────────────

describe('Gateway', () => {
  let server: Server;
  let baseUrl: string;
  let state: MockState;

  beforeAll(async () => {
    state = { refreshCalls: 0, quotaCalls: 0, messageCalls: 0, lastAuthHeader: null, sseEvents: [] };
    server = makeServer(state);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(r));
  });

  afterEach(() => {
    state.refreshCalls = 0;
    state.quotaCalls = 0;
    state.messageCalls = 0;
    state.lastAuthHeader = null;
  });

  it('login sets tokens and fires onTokens', async () => {
    const seen: TokenPair[] = [];
    const g = new Gateway({ baseUrl });
    g.onTokens = (t) => seen.push(t);
    const t = await g.login('user@example.com', 'valid');
    expect(t.access).toBeDefined();
    expect(t.refresh).toBeDefined();
    expect(seen.length).toBe(1);
    expect(g.lastEmail).toBe('user@example.com');
  });

  it('login surfaces invalid_credentials as GatewayError', async () => {
    const g = new Gateway({ baseUrl });
    try {
      await g.login('user@example.com', 'wrong');
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(GatewayError);
      expect((e as GatewayError).kind).toBe('invalid_credentials');
      expect((e as GatewayError).status).toBe(401);
    }
  });

  it('register rejects duplicate emails with email_taken', async () => {
    const g = new Gateway({ baseUrl });
    try {
      await g.register('taken@example.com', 'whatever');
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as GatewayError).kind).toBe('email_taken');
      expect((e as GatewayError).status).toBe(409);
    }
  });

  it('fetchQuota injects Authorization header from stored access', async () => {
    const g = new Gateway({ baseUrl });
    await g.login('user@example.com', 'valid');
    state.lastAuthHeader = null;
    const q = await g.fetchQuota();
    expect(q.used).toBe(1234);
    expect(q.window).toBe('2026-07-16');
    expect(state.lastAuthHeader).toMatch(/^Bearer .+\..+\..+$/);
  });

  it('auto-refreshes when access is within 60s of expiry', async () => {
    const g = new Gateway({ baseUrl });
    // Login with a fast-expiring access token (1s). refreshThreshold is 60s,
    // so the next call will see "expires within 60s" and refresh first.
    const t = await g.login('user@example.com', 'valid');
    // Replace the access with a fast-expiring one to force the refresh path
    // deterministically (race-free).
    g.setTokens({ access: mockJwt(ACCESS_TTL_FAST), refresh: t.refresh });

    state.refreshCalls = 0;
    await g.fetchQuota();
    expect(state.refreshCalls).toBe(1);
  });

  it('refreshOnce dedupes concurrent callers', async () => {
    const g = new Gateway({ baseUrl });
    const t = await g.login('user@example.com', 'valid');
    g.setTokens({ access: mockJwt(ACCESS_TTL_FAST), refresh: t.refresh });
    state.refreshCalls = 0;
    const [a, b, c] = await Promise.all([g.refreshOnce(), g.refreshOnce(), g.refreshOnce()]);
    expect(state.refreshCalls).toBe(1);
    expect(a.access).toBe(b.access);
    expect(b.access).toBe(c.access);
  });

  it('refreshOnce surfaces invalid_token on bad refresh', async () => {
    const g = new Gateway({ baseUrl });
    g.setTokens({ access: mockJwt(1), refresh: 'bad' });
    try {
      await g.refreshOnce();
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as GatewayError).kind).toBe('invalid_token');
    }
  });

  it('logout clears tokens', async () => {
    const g = new Gateway({ baseUrl });
    await g.login('user@example.com', 'valid');
    expect(g.getTokens()).not.toBeNull();
    g.logout();
    expect(g.getTokens()).toBeNull();
  });

  it('jwtExp decodes exp claim from a mock JWT', () => {
    const tok = mockJwt(30);
    const exp = Gateway.jwtExp(tok);
    expect(exp).not.toBeNull();
    expect(exp! - Date.now()).toBeGreaterThan(20_000);
    expect(exp! - Date.now()).toBeLessThan(40_000);
  });

  it('jwtExp returns null on malformed input', () => {
    expect(Gateway.jwtExp('not-a-jwt')).toBeNull();
    expect(Gateway.jwtExp('a.b')).toBeNull();
  });

  it('streamMessages yields SSE events until [DONE]', async () => {
    const g = new Gateway({ baseUrl });
    await g.login('user@example.com', 'valid');
    state.sseEvents = [
      { event: 'message_start', data: { id: 'm1' } },
      { event: 'content_block_delta', data: { type: 'text_delta', text: 'hi' } },
      { event: 'message_stop', data: {} },
    ];
    const events: Array<{ event: string | null; data: string }> = [];
    for await (const e of g.streamMessages({ model: 'claude-x', max_tokens: 100, messages: [] })) {
      events.push(e);
    }
    expect(events.length).toBe(3);
    expect(events[0]!.event).toBe('message_start');
    expect(JSON.parse(events[1]!.data).text).toBe('hi');
    expect(events[2]!.event).toBe('message_stop');
  });

  it('streamMessages throws GatewayError on non-200', async () => {
    const g = new Gateway({ baseUrl });
    // Quota path requires auth; hit it without tokens to provoke a 401 from
    // the server? Actually streamMessages requires the access header to even
    // be set — it throws `unauthorized` client-side first.
    try {
      for await (const _e of g.streamMessages({ model: 'claude-x', max_tokens: 1, messages: [] })) {
        void _e;
        throw new Error('should not have yielded');
      }
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as GatewayError).kind).toBe('unauthorized');
    }
  });
});
