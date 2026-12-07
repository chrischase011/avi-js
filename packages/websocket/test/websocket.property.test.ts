import { createAvi, defineController, type AviApp } from '@avijs/core';
import fc from 'fast-check';
import { request } from 'node:http';
import * as v from 'valibot';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { websocket } from '../src/index.js';

// Each run opens a real connection, so the default is lower than for pure functions.
const runs = { numRuns: Number(process.env['FUZZ_RUNS'] ?? 50) };

const Note = v.object({ n: v.number() });
const logger = { error: vi.fn() };
// What each connection's handler received, by the id in its query string.
const received = new Map<string, number[]>();
let app: AviApp;
let base: string;

beforeAll(async () => {
  app = createAvi({ logger, startupSummary: false }).register({
    controllers: [
      defineController({
        routes: [
          {
            method: 'GET',
            path: '/notes',
            handler: (ctx) =>
              websocket(
                ctx,
                async (socket) => {
                  const seen: number[] = [];
                  received.set(ctx.query.get('id') ?? '', seen);
                  for await (const note of socket) {
                    seen.push(note.n);
                    await socket.send(note);
                  }
                },
                { message: Note, maxPayload: 256 },
              ),
          },
        ],
      }),
    ],
  });
  const { port } = await app.listen(0, '127.0.0.1');
  base = `127.0.0.1:${String(port)}`;
});

afterAll(() => app.close());

type Frame = { kind: 'note'; n: number } | { kind: 'text'; text: string } | { kind: 'binary' };

const frame: fc.Arbitrary<Frame> = fc.oneof(
  fc.record({ kind: fc.constant('note' as const), n: fc.integer() }),
  fc.record({ kind: fc.constant('text' as const), text: fc.string({ maxLength: 300 }) }),
  fc.constant({ kind: 'binary' as const }),
);

const payload = (f: Frame) =>
  f.kind === 'note'
    ? JSON.stringify({ n: f.n })
    : f.kind === 'text'
      ? f.text
      : Buffer.from([0xff, 0x00]);

/** What the server should do: echo valid notes until the first bad message, then close. */
function expected(frames: Frame[]): { echoes: number[]; code: number | undefined } {
  const echoes: number[] = [];
  for (const f of frames) {
    if (f.kind === 'note') {
      echoes.push(f.n + 0); // -0 is sent as 0
      continue;
    }
    if (f.kind === 'binary') return { echoes, code: 1003 };
    if (Buffer.byteLength(f.text) > 256) return { echoes, code: 1009 };
    let parsed: unknown;
    try {
      parsed = JSON.parse(f.text);
    } catch {
      return { echoes, code: 1007 };
    }
    if (!v.is(Note, parsed)) return { echoes, code: 1007 };
    echoes.push(parsed.n);
  }
  return { echoes, code: undefined };
}

describe('websocket() under random messages', () => {
  it('hands valid messages over in order and closes with the right code on the first bad one', async () => {
    let next = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(frame, { maxLength: 12 }), async (frames) => {
        const id = String(next++);
        const ws = new WebSocket(`ws://${base}/notes?id=${id}`);
        const echoes: number[] = [];
        ws.on('message', (data: Buffer) =>
          echoes.push((JSON.parse(data.toString()) as { n: number }).n),
        );
        await new Promise((resolve, reject) => {
          ws.once('open', resolve);
          ws.once('error', reject);
        });
        const closed = new Promise<number>((resolve) => ws.once('close', resolve));
        for (const f of frames) ws.send(payload(f));
        const want = expected(frames);
        if (want.code === undefined) {
          await vi.waitFor(() => {
            expect(echoes).toHaveLength(want.echoes.length);
          });
          ws.close();
          await closed;
          expect(echoes).toEqual(want.echoes);
        } else {
          expect(await closed).toBe(want.code);
          // Replies stop once the close starts, so only a prefix of them may arrive.
          expect(want.echoes.slice(0, echoes.length)).toEqual(echoes);
        }
        await vi.waitFor(() => {
          expect(received.get(id)).toEqual(want.echoes);
        });
      }),
      runs,
    );
    expect(logger.error).not.toHaveBeenCalled();
  });
});

describe('websocket() under random handshakes', () => {
  const header = fc.option(fc.stringMatching(/^[\x21-\x7e][\x20-\x7e]{0,30}$/), { nil: undefined });

  it('answers 101 or a 4xx, never a 5xx', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          upgrade: fc.oneof(fc.constant('websocket'), fc.constant('WebSocket'), header),
          key: fc.oneof(fc.constant('dGhlIHNhbXBsZSBub25jZQ=='), header),
          version: fc.oneof(fc.constant('13'), fc.constant('8'), header),
          protocol: header,
          origin: fc.oneof(fc.constant(`http://${base}`), header),
        }),
        async (h) => {
          const headers: Record<string, string> = {};
          if (h.upgrade !== undefined)
            Object.assign(headers, { connection: 'Upgrade', upgrade: h.upgrade });
          if (h.key !== undefined) headers['sec-websocket-key'] = h.key;
          if (h.version !== undefined) headers['sec-websocket-version'] = h.version;
          if (h.protocol !== undefined) headers['sec-websocket-protocol'] = h.protocol;
          if (h.origin !== undefined) headers['origin'] = h.origin;
          const [host, port] = base.split(':');
          const status = await new Promise<number>((resolve, reject) => {
            const req = request({ host, port, path: '/notes', headers });
            req.on('upgrade', (_res, socket) => {
              socket.destroy();
              resolve(101);
            });
            req.on('response', (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            });
            req.on('error', reject);
            req.end();
          });
          expect([101, 400, 403, 426]).toContain(status);
        },
      ),
      runs,
    );
    expect(logger.error).not.toHaveBeenCalled();
  });
});
