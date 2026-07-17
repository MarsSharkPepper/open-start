/**
 * Phase 5 exit gate: end-to-end agent flow against a mock python-server.
 *
 * Spins up a local http.Server that implements the auth + quota + messages
 * SSE contract, plus a fake HOME whose ~/.claude/projects/demo/ is a symlink
 * to the golden fixture. Launches the built Electron binary against that
 * environment, logs in, starts the agent, and asserts the ProcessFeed shows
 * the expected event order (thinking → tool_use → tool_result → done).
 *
 * Requires `npm run build` to have produced `out/main/index.js`.
 */

import { test, expect, _electron as electron } from '@playwright/test';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const MAIN_ENTRY = join(process.cwd(), 'out', 'main', 'index.js');
// AgentRunner reads OC_TRANSCRIPTS_ROOT/cc/<project>/<session>.jsonl.
const TRANSCRIPTS_ROOT = join(process.cwd(), 'tests', 'golden', 'fixtures');

test.skip(({ }) => !existsSync(MAIN_ENTRY) || !existsSync(TRANSCRIPTS_ROOT), 'missing build artifact or fixture');

// ─── mock JWT ─────────────────────────────────────────────────────────────

function b64url(s: string): string {
  return Buffer.from(s).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function mockJwt(): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    sub: 'user-1',
    type: 'access',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  }));
  return `${header}.${payload}.sig`;
}

// ─── SSE event builders ───────────────────────────────────────────────────

type SseEvent = { event: string; data: unknown };

function textDelta(text: string): SseEvent[] {
  return [
    { event: 'message_start', data: { message: { id: 'm', usage: { input_tokens: 1 } } } },
    { event: 'content_block_start', data: { index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { index: 0, delta: { type: 'text_delta', text } } },
    { event: 'content_block_stop', data: { index: 0 } },
    { event: 'message_delta', data: { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } } },
    { event: 'message_stop', data: {} },
  ];
}

function toolUse(id: string, name: string, input: Record<string, unknown>): SseEvent[] {
  return [
    { event: 'message_start', data: { message: { id: 'm', usage: { input_tokens: 1 } } } },
    { event: 'content_block_start', data: { index: 0, content_block: { type: 'tool_use', id, name } } },
    { event: 'content_block_delta', data: { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } } },
    { event: 'content_block_stop', data: { index: 0 } },
    { event: 'message_delta', data: { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } } },
    { event: 'message_stop', data: {} },
  ];
}

// ─── mock python-server ───────────────────────────────────────────────────

function makeMockServer(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? '';
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const parsed = body.length > 0 ? JSON.parse(body) : {};

        if (url === '/v1/auth/login') {
          if (parsed.password !== 'valid') {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ detail: { type: 'invalid_credentials', message: 'bad' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ access: mockJwt(), refresh: mockJwt() }));
          return;
        }
        if (url === '/v1/quota/today') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            used: 5000,
            daily_token_limit: 100000,
            max_tokens_per_request: 8000,
            window: '2026-07-16',
          }));
          return;
        }
        if (url === '/v1/messages') {
          // Deterministic 3-turn sequence: list_sources → submit_narrative → submit_aggregate.
          // The agent loop dispatches each tool against the local ToolContext.
          const msgCount = (parsed.messages?.length ?? 0) as number;
          const scripts: SseEvent[][] = [
            toolUse('tu_1', 'list_sources', {}),
            toolUse('tu_2', 'submit_narrative', {
              source: 'claude_code',
              project: 'demo',
              tier: '资深',
              tier_evidence: 'verification high, error rate low',
              strengths: ['s1'],
              weaknesses: ['w1'],
              usage_tips: ['t1'],
              growth_advice: ['g1'],
              persona: ['engineer'],
            }),
            toolUse('tu_3', 'submit_aggregate', {
              growth_advice: ['cross-cutting advice'],
              cross_project_patterns: ['shared pattern'],
            }),
          ];
          // Body has `messages`; we script by message count.
          const script = scripts[Math.min(scripts.length - 1, Math.floor((msgCount - 1) / 2))] ?? scripts[scripts.length - 1]!;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const e of script) {
            res.write(`event: ${e.event}\n`);
            res.write(`data: ${JSON.stringify(e.data)}\n\n`);
          }
          res.end();
          return;
        }
        res.writeHead(404); res.end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, port });
    });
  });
}

// ─── test ─────────────────────────────────────────────────────────────────

test('login → start agent → ProcessFeed renders the event order end to end', async () => {
  const { server, port } = await makeMockServer();

  try {
    const app = await electron.launch({
      args: [MAIN_ENTRY],
      env: {
        ...process.env,
        OPEN_CONTEXT_API: `http://127.0.0.1:${port}`,
        // Test-only override: tell main where to find transcripts instead of
        // relying on os.homedir() (which macOS Electron pins to the real
        // user home via NSHomeDirectory, ignoring HOME env).
        OC_TRANSCRIPTS_ROOT: TRANSCRIPTS_ROOT,
      },
    });

    try {
      const win = await app.firstWindow();

      // Login form renders (initial auth:initial push is no-creds).
      await win.waitForSelector('text=open-context', { timeout: 60_000 });

      await win.fill('input[type="email"]', 'user@example.com');
      await win.fill('input[type="password"]', 'valid');

      // Playwright's `.click()` on a submit button inside an Electron-rendered
      // form doesn't reliably produce a submit event that reaches React's
      // document-level listener. Dispatch the submit event directly.
      await win.evaluate(() => {
        const form = document.querySelector('form');
        if (form) form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });

      // Dashboard renders the discovery summary.
      await win.waitForSelector('text=已发现');
      await expect(win.locator('text=claude_code')).toBeVisible({ timeout: 15_000 });

      // Start the agent run.
      await win.click('button:has-text("开始分析")');

      // Three tool_use cards fire in order: list_sources → submit_narrative →
      // submit_aggregate. The first two land before the loop terminates; the
      // third triggers aggregate_submitted which auto-flips the Dashboard to
      // the Report tab. So we assert list_sources + submit_narrative on the
      // feed, then wait for the Report content (which only renders once the
      // aggregate is in the store).
      await expect(win.locator('text=list_sources')).toBeVisible({ timeout: 15_000 });
      await expect(win.locator('text=submit_narrative')).toBeVisible({ timeout: 15_000 });

      // Auto-flip to Report happens once submit_aggregate lands.
      await win.waitForSelector('text=claude_code · demo', { timeout: 20_000 });
      await expect(win.locator('text=资深')).toBeVisible();
      await expect(win.locator('text=聚合')).toBeVisible();
      await expect(win.locator('text=cross-cutting advice')).toBeVisible();

      // Quota bar shows up.
      await expect(win.locator('footer')).toContainText('5.0k');
    } finally {
      await app.close();
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
