import { Logger } from '@nestjs/common';
import * as k8s from '@kubernetes/client-node';
import * as crypto from 'crypto';
import { managedDbNoRoomError, managedDbQueries, type ManagedDbTenant } from '@eve/db';
import {
  type ManagedDbTrustInput,
  type Manifest,
  getManagedDbServices,
  getManagedDbConfig,
  generateManagedDbName,
  generateManagedDbUser,
  generateManagedDbTenantId,
  selectBestInstance,
  managedDbFreeStorage,
  managedDbServerStorageGb,
  formatManagedDbStorage,
  parseManagedDbStorage,
  resolveBackupConfig,
  resolveManagedDbTrustBundle,
  normalizeManagedDbExtensions,
  normalizeManagedDbRoles,
  diffManagedDbRoles,
  hasManagedDbRoleChanges,
  parseManagedDbConnectionUrl,
  isUntrustedManagedDbExtension,
  managedDbTenantNeverHandedOver,
  untrustedManagedDbExtensionError,
  untrustedManagedDbExtensionsAllowed,
} from '@eve/shared';
import { K8sService } from './k8s.service';

export interface ResolvedManagedDbContext {
  managedValues: Map<string, string>;
  trustInputs: ManagedDbTrustInput[];
  /** What the deploy went on without doing, for its output. */
  warnings: string[];
}

export interface ManagedDbTrustContext {
  enabled: boolean;
  checksum?: string;
  envEntries: k8s.V1EnvVar[];
  volumes: k8s.V1Volume[];
  volumeMounts: k8s.V1VolumeMount[];
}

const MANAGED_DB_TRUST_CONFIG_MAP_NAME = 'eve-db-trust';
const MANAGED_DB_TRUST_VOLUME_NAME = 'eve-db-trust';
const MANAGED_DB_TRUST_MOUNT_PATH = '/etc/eve/trust';
const MANAGED_DB_TRUST_BUNDLE_PATH = `${MANAGED_DB_TRUST_MOUNT_PATH}/ca-bundle.pem`;

/** Why a service cannot have the environment's managed database: another holds it. */
function managedDbHeldError(serviceName: string, holder: ManagedDbTenant, envId: string): string {
  const refused = `Eve cannot make a managed DB for service "${serviceName}": `;
  if (holder.env_id !== envId) return `${refused}its database's name is taken. Nothing was changed.`;
  if (holder.deleted_at) {
    return `${refused}the environment's database (service "${holder.service_name}") is still being deleted. ` +
      'Nothing was changed. Deploy again once it is gone.';
  }
  return `${refused}the environment has one already, as service "${holder.service_name}", and Eve gives it one. ` +
    `Nothing was changed. Name the service "${holder.service_name}" in the manifest, or destroy that database first ` +
    '(eve db destroy).';
}

/**
 * ManagedDbProvisioner - Resolves managed DB tenants for manifest services and
 * maintains the managed-db trust store ConfigMap. Extracted from DeployerService.
 */
export class ManagedDbProvisioner {
  constructor(
    private managedDb: ReturnType<typeof managedDbQueries>,
    private readonly k8sService: K8sService,
    private readonly logger: Logger,
  ) {}

  /**
   * Resolve managed DB tenants for all managed_db services in the manifest.
   * Creates tenants if they don't exist, polls until ready.
   * Returns interpolation values plus trust inputs for provider CA resolution.
   */
  async resolveManagedDbTenants(params: {
    manifest: Manifest;
    envId: string;
    orgId: string;
    orgSlug: string;
    projectId: string;
    projectSlug: string;
    envName: string;
  }): Promise<ResolvedManagedDbContext> {
    const managedValues = new Map<string, string>();
    const trustInputs: ManagedDbTrustInput[] = [];
    const warnings: string[] = [];
    const managedServices = getManagedDbServices(params.manifest);

    if (Object.keys(managedServices).length === 0) {
      return { managedValues, trustInputs, warnings };
    }
    // A tenant's database and login are named after its environment, so a
    // second service would get the first one's (the reconciler refuses it
    // too, as name_in_use). Say so before any tenant is made.
    if (Object.keys(managedServices).length > 1) {
      throw new Error(
        `Eve gives an environment one managed database, but the manifest declares ` +
        `${Object.keys(managedServices).length} managed_db services (${Object.keys(managedServices).join(', ')}): ` +
        `keep one.`,
      );
    }

    for (const [serviceName, service] of Object.entries(managedServices)) {
      const config = getManagedDbConfig(service);
      const dbClass = config?.class ?? 'db.p1';
      const desiredExtensions = normalizeManagedDbExtensions(config?.extensions ?? []);
      const desiredRoles = normalizeManagedDbRoles(config?.roles ?? []);
      const storageGb = parseManagedDbStorage(config?.storage);
      const dbName = generateManagedDbName(params.orgSlug, params.projectSlug, params.envName, params.envId);
      const dbUser = generateManagedDbUser(params.orgSlug, params.projectSlug, params.envName, params.envId);

      // Check for existing tenant
      let tenant = await this.managedDb.findTenantByEnv(params.envId, serviceName);

      // One that has no database yet would be given another's, when the
      // service was renamed say. Its row must not be made, nor take a size.
      if (!tenant || tenant.provider_tenant_id === null) {
        const [holder] = await this.managedDb.listOtherTenantsHoldingNames(tenant?.id ?? '', { dbName, login: dbUser });
        if (holder) throw new Error(managedDbHeldError(serviceName, holder, params.envId));
      }

      // Eve installs an extension PostgreSQL does not mark trusted only into
      // a database its project has never had (untrustedManagedDbExtensionError).
      // Refuse adding one to a database in use here, before the tenant is
      // touched: a retry or reconcile would otherwise fail it, and a retry
      // sets a new owner password the running app does not have.
      if (tenant && !managedDbTenantNeverHandedOver(tenant) && !untrustedManagedDbExtensionsAllowed()) {
        const enabled = new Set(tenant.enabled_extensions ?? []);
        const added = desiredExtensions.filter((extension) => isUntrustedManagedDbExtension(extension) && !enabled.has(extension));
        if (added.length > 0) {
          throw new Error(
            `Managed DB for service "${serviceName}" is already in use, so Eve will not add ${added.join(', ')}: ` +
            untrustedManagedDbExtensionError(added[0]),
          );
        }
      }

      // A size that cannot be given is refused here, before anything of the
      // tenant changes. A smaller one it has outgrown is not taken, and the
      // deploy goes on, so that an app can go back to an earlier release. One
      // raised on a full database lets writes back before the deploy goes on.
      let writesReturning = false;
      if (tenant && (tenant.storage_gb ?? null) !== storageGb) {
        const wasFull = tenant.storage_state === 'full';
        tenant = (await this.managedDb.syncTenantStorage(tenant.id, storageGb)) ?? tenant;
        const kept = tenant.storage_gb ?? null;
        writesReturning = wasFull && kept === storageGb;
        if (kept !== storageGb) {
          const used = tenant.storage_used_bytes == null
            ? 'has not been measured yet'
            : `holds ${formatManagedDbStorage(Number(tenant.storage_used_bytes))}`;
          const warning = `Managed DB for service "${serviceName}" ${used}, so its size stays at ${kept}Gi and not the ` +
            `${storageGb}Gi the manifest declares (x-eve.managed.storage). A deploy once there is less in it lowers it.`;
          this.logger.warn(warning);
          warnings.push(warning);
        }
      }

      if (tenant?.status === 'failed') {
        const token = crypto.randomUUID();
        const locked = await this.managedDb.acquireOperationLock(tenant.id, token);
        if (locked) {
          await this.managedDb.transitionStatus(tenant.id, token, 'provisioning', {
            error: {
              code: 'retry',
              message: `Retrying managed DB tenant after previous provisioning failure: ${tenant.last_error_message ?? 'unknown'}`,
            },
          });
          tenant = await this.managedDb.findTenantByEnv(params.envId, serviceName);
          this.logger.warn(
            `Retrying managed DB tenant ${tenant?.id ?? ''} for ${serviceName} in env ${params.envName} ` +
            `after previous failure`,
          );
        } else {
          this.logger.warn(
            `Managed DB tenant ${tenant.id} for ${serviceName} in env ${params.envName} is locked ` +
            `while failed; continuing to poll current state`,
          );
        }
      }

      if (!tenant) {
        // Find best instance via placement
        const instancesWithCounts = await this.managedDb.listActiveInstancesWithCounts();
        const tenantCounts = new Map<string, number>();
        for (const inst of instancesWithCounts) {
          tenantCounts.set(inst.id, inst.tenant_count);
        }

        const placement = selectBestInstance({
          dbClass,
          instances: instancesWithCounts,
          tenantCounts,
          storageGb,
        });

        if (!placement) {
          const roomiest = storageGb === null ? undefined : instancesWithCounts
            .filter((instance) => selectBestInstance({ dbClass, instances: [instance], tenantCounts }) !== null)
            .sort((a, b) => (managedDbFreeStorage(b) ?? 0) - (managedDbFreeStorage(a) ?? 0))[0];
          if (roomiest && storageGb !== null) {
            throw new Error(managedDbNoRoomError(
              serviceName,
              storageGb,
              managedDbFreeStorage(roomiest) ?? 0,
              managedDbServerStorageGb(roomiest.capacity_json) ?? 0,
            ));
          }
          throw new Error(
            `No available managed DB instance for class "${dbClass}". ` +
            `Ensure a local or cloud instance is registered and available.`,
          );
        }

        // Create tenant record
        tenant = await this.managedDb.createTenant({
          id: generateManagedDbTenantId(),
          org_id: params.orgId,
          project_id: params.projectId,
          env_id: params.envId,
          service_name: serviceName,
          instance_id: placement.instanceId,
          db_name: dbName,
          db_user: dbUser,
          class: dbClass,
          desired_extensions: desiredExtensions,
          desired_roles: desiredRoles,
          storage_gb: storageGb,
        });

        this.logger.log(
          `Created managed DB tenant ${tenant.id} for ${serviceName} ` +
          `(db=${dbName}, instance=${placement.instanceId})`,
        );
      } else {
        const synced = await this.managedDb.syncTenantDesiredExtensions(tenant.id, desiredExtensions);
        tenant = synced ?? tenant;
        const syncedRoles = await this.managedDb.syncTenantDesiredRoles(tenant.id, desiredRoles);
        tenant = syncedRoles ?? tenant;
      }

      const enabledExtensions = new Set(tenant.enabled_extensions ?? []);
      const missingExtensions = desiredExtensions.filter((extension) => !enabledExtensions.has(extension));
      const pendingRoleChanges = tenant.status === 'ready'
        ? hasManagedDbRoleChanges(diffManagedDbRoles(desiredRoles, await this.managedDb.listTenantRoles(tenant.id)))
        : false;
      if ((missingExtensions.length > 0 || pendingRoleChanges || writesReturning) && tenant.status === 'ready') {
        const token = crypto.randomUUID();
        const locked = await this.managedDb.acquireOperationLock(tenant.id, token);
        if (locked) {
          await this.managedDb.transitionStatus(tenant.id, token, 'modifying');
          const refreshed = await this.managedDb.findTenantByEnv(params.envId, serviceName);
          tenant = refreshed ?? tenant;
          this.logger.log(
            `Requested managed DB reconcile for tenant ${tenant.id}` +
            (missingExtensions.length > 0 ? ` (extensions: ${missingExtensions.join(', ')})` : '') +
            (pendingRoleChanges ? ' (roles changed)' : '') +
            (writesReturning ? ' (storage size changed on a full database)' : ''),
          );
        } else {
          this.logger.warn(
            `Managed DB tenant ${tenant.id} needs reconcile but is locked; ` +
            `continuing to poll current state`,
          );
        }
      }

      // Poll until tenant is ready (max 60s, 2s interval)
      if (tenant.status !== 'ready') {
        const maxWait = 60_000;
        const pollInterval = 2_000;
        const start = Date.now();

        while (Date.now() - start < maxWait) {
          await new Promise(r => setTimeout(r, pollInterval));
          const refreshed = await this.managedDb.findTenantByEnv(params.envId, serviceName);
          if (!refreshed) {
            throw new Error(`Managed DB tenant for ${serviceName} disappeared during provisioning`);
          }
          if (refreshed.status === 'ready') {
            tenant = refreshed;
            break;
          }
          if (refreshed.status === 'failed') {
            throw new Error(
              `Managed DB provisioning failed for ${serviceName}: ` +
              `${refreshed.last_error_code}: ${refreshed.last_error_message}`,
            );
          }
        }

        if (tenant.status !== 'ready') {
          throw new Error(
            `Managed DB tenant for ${serviceName} did not reach ready state within ${maxWait / 1000}s ` +
            `(current: ${tenant.status})`,
          );
        }
      }

      const missingAfterReady = desiredExtensions.filter(
        (extension) => !(tenant.enabled_extensions ?? []).includes(extension),
      );
      if (missingAfterReady.length > 0) {
        throw new Error(
          `Managed DB tenant for ${serviceName} reached ready before requested extension(s) were enabled: ` +
          missingAfterReady.join(', '),
        );
      }

      const provisionedRoles = await this.managedDb.listTenantRoles(tenant.id);
      const roleDiff = diffManagedDbRoles(desiredRoles, provisionedRoles);
      if (hasManagedDbRoleChanges(roleDiff)) {
        const pending = [...roleDiff.create, ...roleDiff.regrant, ...roleDiff.drop].map((role) => role.name);
        throw new Error(
          `Managed DB tenant for ${serviceName} reached ready before declared role(s) were reconciled: ` +
          pending.join(', '),
        );
      }

      // Sync backup config from manifest (or apply class-based defaults)
      const backupConfig = resolveBackupConfig(dbClass, config?.backup);
      await this.managedDb.syncTenantBackupConfig(tenant.id, backupConfig);
      this.logger.log(
        `Synced backup config for tenant ${tenant.id}: ` +
        `schedule=${backupConfig.backup_schedule ?? 'none'}, ` +
        `retention=${backupConfig.backup_retention ?? 'none'}, ` +
        `snapshot_on_delete=${backupConfig.snapshot_on_delete}, ` +
        `snapshot_on_reset=${backupConfig.snapshot_on_reset}`,
      );

      const instance = await this.managedDb.findInstanceById(tenant.instance_id);
      if (!instance) {
        throw new Error(`Managed DB instance ${tenant.instance_id} not found for tenant ${tenant.id}`);
      }

      trustInputs.push({
        provider: instance.provider,
        region: instance.region,
      });

      // Store connection URL for interpolation: ${managed.<serviceName>.url}
      // The credential URL's sslmode is set by the reconciler (inherits from DATABASE_URL).
      // The deployer must not overwrite it — "local" provider instances may be RDS on staging.
      if (tenant.credential_secret_ref) {
        this.publishConnectionValues(managedValues, serviceName, tenant.credential_secret_ref, {
          fields: ['host', 'port', 'database', 'username', 'password'],
        });
      }
      managedValues.set(`${serviceName}.extensions`, desiredExtensions.join(','));
      // The size it is held to. Empty when there is none, so an app reads "none" and not the placeholder's text.
      managedValues.set(`${serviceName}.storage_gb`, tenant.storage_gb == null ? '' : String(tenant.storage_gb));

      // ${managed.<serviceName>.roles.<name>.url|username|password}
      for (const role of provisionedRoles) {
        if (!role.credential_secret_ref) continue;
        this.publishConnectionValues(managedValues, `${serviceName}.roles.${role.name}`, role.credential_secret_ref, {
          fields: ['username', 'password'],
        });
      }
    }

    return { managedValues, trustInputs, warnings };
  }

  /**
   * Publish `<prefix>.url` verbatim plus the requested components derived
   * from it. A credential that is not a parseable Postgres URL (for example an
   * unresolved secret reference) still publishes `.url` so nothing regresses.
   */
  private publishConnectionValues(
    managedValues: Map<string, string>,
    prefix: string,
    connectionUrl: string,
    opts: { fields: Array<'host' | 'port' | 'database' | 'username' | 'password'> },
  ): void {
    managedValues.set(`${prefix}.url`, connectionUrl);
    const parsed = parseManagedDbConnectionUrl(connectionUrl);
    if (!parsed) {
      this.logger.warn(
        `Managed DB credential for ${prefix} is not a parseable Postgres URL; ` +
        `only \${managed.${prefix}.url} will be available`,
      );
      return;
    }
    for (const field of opts.fields) {
      managedValues.set(`${prefix}.${field}`, parsed[field]);
    }
  }

  async ensureManagedDbTrustStore(
    namespace: string,
    trustInputs: ManagedDbTrustInput[],
  ): Promise<ManagedDbTrustContext> {
    const bundle = await resolveManagedDbTrustBundle(trustInputs);
    if (!bundle) {
      return {
        enabled: false,
        envEntries: [],
        volumes: [],
        volumeMounts: [],
      };
    }

    await this.k8sService.createConfigMap(namespace, MANAGED_DB_TRUST_CONFIG_MAP_NAME, {
      'ca-bundle.pem': bundle,
    });

    const checksum = crypto.createHash('sha256').update(bundle).digest('hex');

    return {
      enabled: true,
      checksum,
      envEntries: [
        { name: 'NODE_EXTRA_CA_CERTS', value: MANAGED_DB_TRUST_BUNDLE_PATH },
        { name: 'PGSSLROOTCERT', value: MANAGED_DB_TRUST_BUNDLE_PATH },
      ],
      volumes: [
        {
          name: MANAGED_DB_TRUST_VOLUME_NAME,
          configMap: { name: MANAGED_DB_TRUST_CONFIG_MAP_NAME },
        },
      ],
      volumeMounts: [
        {
          name: MANAGED_DB_TRUST_VOLUME_NAME,
          mountPath: MANAGED_DB_TRUST_MOUNT_PATH,
          readOnly: true,
        },
      ],
    };
  }
}
