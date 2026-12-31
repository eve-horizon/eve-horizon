import { describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import { DeployerService } from '../deployer.service.js';

// What a service's manifest says to run, and how it is asked for its health,
// reach the Deployment as they reach a job's pod.

vi.mock('@eve/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@eve/db')>()),
  decideSecurityRule: vi.fn(async () => 'legacy'),
  governingSecurityProfile: vi.fn(async () => 'legacy'),
}));

vi.mock('@eve/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@eve/shared')>()),
  loadConfig: () => ({
    EVE_API_URL: 'http://api.eve.test',
    EVE_DEFAULT_DOMAIN: '',
    EVE_TCP_INGRESS_PROVIDER: 'none',
    EVE_COMPUTE_MODEL: 'k3s',
  }),
  resolveProjectSecrets: vi.fn(async () => ({ resolved: true, secrets: [], error: null })),
  mintServiceToken: vi.fn(async () => ({ access_token: 'token' })),
}));

async function container(service: Record<string, unknown>) {
  const deployer = new DeployerService(null as any, null as any);
  (deployer as any).logger = { warn: vi.fn(), log: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const { manifestYaml } = await (deployer as any).renderManifest({
    manifestYaml: yaml.stringify({ services: { worker: { image: 'app:1', ports: [3000], ...service } } }),
    namespace: 'eve-acme-shop-prod',
    envId: 'env_prod',
    envName: 'prod',
    projectSlug: 'shop',
    projectId: 'proj_shop',
    orgId: 'org_acme',
    orgSlug: 'acme',
    releaseId: 'rel_1',
  });
  const docs = yaml.parseAllDocuments(manifestYaml).map((doc) => doc.toJSON());
  return docs.find((doc) => doc.kind === 'Deployment').spec.template.spec.containers[0];
}

describe('DeployerService: the command of a long-running service', () => {
  it.each([
    [{ command: ['app', 'work'] }, { command: undefined, args: ['app', 'work'] }],
    [{ command: 'app work --all' }, { command: ['/bin/sh', '-c'], args: ['app work --all'] }],
    [{ entrypoint: ['/bin/sh', '-c'], command: 'app work --all' }, { command: ['/bin/sh', '-c'], args: ['app work --all'] }],
    [{ entrypoint: ['/entry'], command: ['work'] }, { command: ['/entry'], args: ['work'] }],
    [{ command: ['node', 'app.js', '--port', 3000] }, { command: undefined, args: ['node', 'app.js', '--port', '3000'] }],
    [{}, { command: undefined, args: undefined }],
  ])('%j runs as %j', async (service, expected) => {
    const { command, args } = await container(service);
    expect({ command, args }).toEqual(expected);
  });
});

describe('DeployerService: the health check of a service', () => {
  it('is asked over HTTP, with its own times', async () => {
    const { readinessProbe, livenessProbe } = await container({
      healthcheck: { test: ['CMD', 'wget', '-qO-', 'http://127.0.0.1:3000/health'], interval: '30s', timeout: '4s', retries: 6, start_period: '10s' },
    });
    expect(readinessProbe).toEqual({
      // An app may answer only to the names it knows, and a probe is sent to the pod's address.
      httpGet: { path: '/health', port: 3000, scheme: 'HTTP', httpHeaders: [{ name: 'Host', value: '127.0.0.1:3000' }] },
      initialDelaySeconds: 10,
      periodSeconds: 30,
      timeoutSeconds: 4,
      failureThreshold: 6,
    });
    expect(livenessProbe).toEqual({ ...readinessProbe, initialDelaySeconds: 40 });
  });

  it('is run when it is a program', async () => {
    expect((await container({ healthcheck: { test: ['CMD', 'pg_isready', '-q'] } })).readinessProbe.exec).toEqual({ command: ['pg_isready', '-q'] });
    expect((await container({ healthcheck: { test: 'test -f /tmp/ready' } })).readinessProbe.exec).toEqual({ command: ['/bin/sh', '-c', 'test -f /tmp/ready'] });
    expect((await container({ healthcheck: { test: ['NONE'] } })).readinessProbe).toBeUndefined();
  });
});
