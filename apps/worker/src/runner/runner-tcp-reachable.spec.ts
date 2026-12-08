import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { tcpReachable } from './runner-self-check.js';

/**
 * The self-check's probe runs beside the job's preparation, so the event loop
 * can be busy when the probe's timer fires. A connect that completed during
 * that time must still count: a busy loop must never turn a reachable host
 * into "unreachable" (which would let an unenforced pod pass under strict).
 */
let server: Server | null = null;
afterEach(() => new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve(); server = null; }));

function listen(): Promise<number> {
  server = createServer((socket) => socket.end());
  return new Promise((resolve) => server!.listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port)));
}

function blockLoop(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* busy */ }
}

describe('tcpReachable', () => {
  it('reports a listening port as reachable', async () => {
    expect(await tcpReachable('127.0.0.1', await listen(), 500)).toBe(true);
  });

  it('still reports it reachable when the loop was blocked past the timeout', async () => {
    const port = await listen();
    const probe = tcpReachable('127.0.0.1', port, 50);
    blockLoop(150);
    expect(await probe).toBe(true);
  });

  it('reports a closed port as unreachable', async () => {
    const port = await listen();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    expect(await tcpReachable('127.0.0.1', port, 500)).toBe(false);
  });
});
