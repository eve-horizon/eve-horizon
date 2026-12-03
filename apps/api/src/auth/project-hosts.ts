import {
  type Db,
  customDomainQueries,
  environmentQueries,
  ingressAliasQueries,
  orgQueries,
} from '@eve/db';
import { toK8sName } from '@eve/shared';

/** Custom-domain states in which the project has proved it holds the name. */
const VERIFIED_DOMAIN_STATES = new Set(['dns_verified', 'cert_provisioning', 'active']);

/**
 * The hosts a project serves: its environments' default hosts
 * (`{component}.{org}-{project}-{env}.{domain}`), its ingress aliases and its
 * verified custom domains. Other orgs' and projects' hosts never count.
 */
export class ProjectHosts {
  private readonly orgs: ReturnType<typeof orgQueries>;
  private readonly environments: ReturnType<typeof environmentQueries>;
  private readonly aliases: ReturnType<typeof ingressAliasQueries>;
  private readonly domains: ReturnType<typeof customDomainQueries>;

  constructor(db: Db) {
    this.orgs = orgQueries(db);
    this.environments = environmentQueries(db);
    this.aliases = ingressAliasQueries(db);
    this.domains = customDomainQueries(db);
  }

  /**
   * The environment a host of this project serves: its name, null when the
   * host is the project's but names no environment (an unbound domain or
   * alias), or undefined when the origin is not one of the project's hosts.
   * Only standard ports count.
   */
  async environmentOf(
    project: { id: string; org_id: string; slug: string },
    origin: URL,
    defaultDomain: string | undefined,
  ): Promise<string | null | undefined> {
    if (origin.port !== '') return undefined;
    const environments = await this.environments.listByProject(project.id);
    const envName = (environmentId: string | null) =>
      environments.find((env) => env.id === environmentId)?.name ?? null;
    const host = origin.hostname.toLowerCase();

    if (defaultDomain) {
      const domain = defaultDomain.toLowerCase();
      const org = await this.orgs.findById(project.org_id, { include_deleted: false });
      if (org) {
        for (const env of environments) {
          const suffix = `.${toK8sName(org.slug, 'org')}-${toK8sName(project.slug, 'project')}-${toK8sName(env.name, 'environment')}.${domain}`;
          if (host.endsWith(suffix) && isSingleLabel(host.slice(0, -suffix.length))) return env.name;
        }
      }
      for (const alias of await this.aliases.findByProject(project.id)) {
        if (host === `${alias.alias}.${domain}`) return envName(alias.environment_id);
      }
    }

    for (const domain of await this.domains.findByProject(project.id)) {
      if (domain.hostname.toLowerCase() === host && VERIFIED_DOMAIN_STATES.has(domain.status)) {
        return envName(domain.environment_id);
      }
    }
    return undefined;
  }
}

function isSingleLabel(value: string): boolean {
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(value);
}
