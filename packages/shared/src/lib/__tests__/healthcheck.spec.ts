import { describe, expect, it } from 'vitest';
import { analyzeManifestCoherence, healthcheckRunsForUrl, httpHealthcheck, ManifestSchema } from '../../schemas/manifest.js';

const service = (test: string | string[], ports: Array<string | number> = [3000]) => ({ healthcheck: { test }, ports });
const health = { scheme: 'HTTP', port: 3000, path: '/health' };
const hostOf = (test: string | string[]) => (String(test).includes('127.0.0.1') ? '127.0.0.1:3000' : 'localhost:3000');

describe('httpHealthcheck', () => {
  it.each([
    [['CMD', 'curl', '-f', 'http://localhost:3000/health']],
    [['CMD-SHELL', 'curl -f http://localhost:3000/health || exit 1']],
    ['curl --fail --silent http://localhost:3000/health'],
    [['CMD', 'curl', '-fsS', 'http://127.0.0.1:3000/health']],
    [['CMD-SHELL', 'curl -fsS -o /dev/null -m 3 http://127.0.0.1:3000/health || exit 1']],
    [['CMD', 'wget', '-qO-', 'http://127.0.0.1:3000/health']],
    [['CMD', 'wget', '--spider', '-q', 'http://localhost:3000/health']],
    [['CMD-SHELL', 'wget --no-verbose --tries=1 --spider http://localhost:3000/health || exit 1']],
    ['wget -q -O /dev/null http://localhost:3000/health >/dev/null 2>&1 || exit 1'],
  ])('asks over HTTP: %j', (test) => {
    expect(httpHealthcheck(service(test))).toEqual({ ...health, host: hostOf(test) });
    expect(healthcheckRunsForUrl(service(test))).toBeNull();
  });

  it('reads the scheme, the port and a missing path', () => {
    expect(httpHealthcheck(service('wget -q --spider https://127.0.0.1:8443', ['443:8443'])))
      .toEqual({ scheme: 'HTTPS', port: 8443, path: '/', host: '127.0.0.1:8443' });
  });

  it.each([
    ['a program with a rule of its own', ['CMD', 'node', '-e', "fetch('http://localhost:3000/health').then(r => process.exit(r.ok ? 0 : 1))"]],
    ['a request with a header', ['CMD', 'curl', '-f', '-H', 'Host: app', 'http://127.0.0.1:3000/health']],
    ['curl that is content with an answer of 500', ['CMD', 'curl', '-s', 'http://127.0.0.1:3000/health']],
    ['a post', ['CMD', 'wget', '-q', '--post-data=x', 'http://localhost:3000/health']],
    ['an answer that is read', 'wget -qO- http://localhost:3000/health | grep ok'],
    ['two requests', 'wget -q http://localhost:3000/health http://localhost:3000/ready'],
    ['a second command', 'wget -q --spider http://localhost:3000/health && test -f /tmp/ready'],
    ['a second command that is always run', 'wget -q --spider http://localhost:3000/health; true'],
  ])('runs %s', (_, test) => {
    expect(httpHealthcheck(service(test))).toBeNull();
    expect(healthcheckRunsForUrl(service(test))).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):3000\/health$/);
  });

  it('runs one on a port that the service does not publish, which may be open on the loopback address alone', () => {
    expect(httpHealthcheck(service(['CMD', 'wget', '-qO-', 'http://127.0.0.1:9000/health']))).toBeNull();
    expect(httpHealthcheck(service(['CMD', 'curl', '-f', 'http://127.0.0.1:3000/health'], []))).toBeNull();
  });

  it('leaves what asks nothing over HTTP alone', () => {
    for (const test of [['CMD', 'pg_isready', '-U', 'app'], ['NONE'], 'test -f /tmp/ready', ['CMD', 'curl', '-f', 'http://db:5432/']]) {
      expect(httpHealthcheck(service(test))).toBeNull();
      expect(healthcheckRunsForUrl(service(test))).toBeNull();
    }
    expect(httpHealthcheck({ ports: [3000] })).toBeNull();
  });
});

describe('analyzeManifestCoherence: commands', () => {
  const warned = (service: Record<string, unknown>) => analyzeManifestCoherence(ManifestSchema.parse({
    services: { web: { image: 'web:1', ...service } },
  })).some((w) => w.code === 'command_replaces_entrypoint');

  it('says that a string is run by a shell in place of the entrypoint', () => {
    expect(warned({ command: 'web serve' })).toBe(true);
  });

  it('says nothing of a list, of an entrypoint given on purpose, or of a job, which always ran so', () => {
    expect(warned({ command: ['web', 'serve'] })).toBe(false);
    expect(warned({ command: 'web serve', entrypoint: ['/bin/sh', '-c'] })).toBe(false);
    expect(warned({ command: 'web migrate', 'x-eve': { role: 'job' } })).toBe(false);
    expect(warned({})).toBe(false);
  });
});

describe('analyzeManifestCoherence: health checks', () => {
  const codes = (test: string | string[]) => analyzeManifestCoherence(ManifestSchema.parse({
    services: { web: { image: 'web:1', ...service(test) } },
  })).filter((w) => w.code === 'healthcheck_starts_program');

  it('says how to write one that starts a program for a request', () => {
    const [warning] = codes(['CMD', 'node', '-e', "fetch('http://127.0.0.1:3000/health').then(r => process.exit(r.ok ? 0 : 1))"]);
    expect(warning.severity).toBe('warning');
    expect(warning.message).toContain('Service "web"');
    expect(warning.message).toContain('["CMD", "curl", "-f", "http://localhost:3000/health"]');
  });

  it('says nothing of one that is asked over HTTP, or that asks for something else', () => {
    expect(codes(['CMD', 'curl', '-f', 'http://localhost:3000/health'])).toEqual([]);
    expect(codes(['CMD', 'pg_isready'])).toEqual([]);
  });
});
