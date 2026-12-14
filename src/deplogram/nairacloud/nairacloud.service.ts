/**
 * NairaCloud service — calls the NairaCloud control plane API on behalf of a
 * Deplogram user so Deplogram can provision clusters and instances
 * (Vercel-like deployment target backed by NairaCloud compute).
 *
 * The user's NairaCloud session cookie is stored encrypted in the
 * `nairaCloudConnections` collection and forwarded on each request.
 */
import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import type { EncryptedProviderConnection } from '../database/database.js';

const NAIRACLOUD_API_VERSION = 'v1';

function nairacloudUrl(apiUrl: string, path: string): string {
  const base = apiUrl.replace(/\/$/, '');
  return `${base}/${NAIRACLOUD_API_VERSION}/${path.replace(/^\//, '')}`;
}

async function publicRequest(apiUrl: string, path: string): Promise<any> {
  const url = nairacloudUrl(apiUrl, path);
  const res = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    const errorText = await res.text().catch(() => '');
    throw new BadRequestException(
      `NairaCloud API error (${res.status}): ${errorText}`,
    );
  }
  return res.json();
}

@Injectable()
export class NairaCloudService {
  private readonly logger = new Logger(NairaCloudService.name);

  constructor(private readonly db: DatabaseService) {}

  private async getConnection(userId: string): Promise<EncryptedProviderConnection> {
    const connection = await this.db.getNairaCloudConnection(userId);
    if (!connection) {
      throw new NotFoundException(
        'No NairaCloud connection found. Connect your NairaCloud account first.',
      );
    }
    return connection;
  }

  private async request(
    userId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<any> {
    const connection = await this.getConnection(userId);
    const url = nairacloudUrl(connection.ciphertext, path);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Cookie: connection.iv, // iv field stores the session cookie value
    };
    if (connection.authTag) {
      headers['X-CSRF-Token'] = connection.authTag; // authTag stores CSRF token
    }

    const res = await fetch(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => '');
      throw new BadRequestException(
        `NairaCloud API error (${res.status}): ${errorText}`,
      );
    }

    if (res.status === 204) return null;
    return res.json();
  }

  // ── clusters ──────────────────────────────────────────────────────────────

  async createCluster(userId: string, dto: {
    appId: string;
    planId: string;
    env?: Record<string, string>;
    managedServices?: string[];
  }) {
    return this.request(userId, 'POST', 'clusters', {
      appId: dto.appId,
      planId: dto.planId,
      env: dto.env,
      managedServices: dto.managedServices,
    });
  }

  async listClusters(userId: string) {
    return this.request(userId, 'GET', 'clusters');
  }

  async getCluster(userId: string, id: string) {
    return this.request(userId, 'GET', `clusters/${id}`);
  }

  async deleteCluster(userId: string, id: string) {
    return this.request(userId, 'DELETE', `clusters/${id}`);
  }

  async startCluster(userId: string, id: string) {
    return this.request(userId, 'POST', `clusters/${id}/start`);
  }

  async stopCluster(userId: string, id: string) {
    return this.request(userId, 'POST', `clusters/${id}/stop`);
  }

  async rebuildCluster(userId: string, id: string, image?: string) {
    return this.request(userId, 'POST', `clusters/${id}/rebuild`, image ? { image } : undefined);
  }

  // ── instances ─────────────────────────────────────────────────────────────

  async createInstance(userId: string, dto: {
    planId: string;
    image: string;
    hostname?: string;
    env?: Record<string, string>;
    managedServices?: string[];
  }) {
    return this.request(userId, 'POST', 'instances', {
      planId: dto.planId,
      image: dto.image,
      hostname: dto.hostname,
      env: dto.env,
      managedServices: dto.managedServices,
    });
  }

  async listInstances(userId: string) {
    return this.request(userId, 'GET', 'instances');
  }

  async getInstance(userId: string, id: string) {
    return this.request(userId, 'GET', `instances/${id}`);
  }

  async deleteInstance(userId: string, id: string) {
    return this.request(userId, 'DELETE', `instances/${id}`);
  }

  async startInstance(userId: string, id: string) {
    return this.request(userId, 'POST', `instances/${id}/start`);
  }

  async stopInstance(userId: string, id: string) {
    return this.request(userId, 'POST', `instances/${id}/stop`);
  }

  async restartInstance(userId: string, id: string) {
    return this.request(userId, 'POST', `instances/${id}/restart`);
  }

  async rebuildInstance(userId: string, id: string, image: string) {
    return this.request(userId, 'POST', `instances/${id}/rebuild`, { image });
  }

  // ── public catalog (no auth needed) ──────────────────────────────────────

  async listPublicPlans(apiUrl: string) {
    return publicRequest(apiUrl, 'plans');
  }

  async listPublicApps(apiUrl: string) {
    return publicRequest(apiUrl, 'clusters/apps');
  }

  // ── infrastructure resource tracking ─────────────────────────────────────

  async recordInfrastructureResource(
    userId: string,
    kind: 'cluster' | 'instance',
    nairacloudId: string,
    name: string,
    region: string | null,
  ) {
    const workspace = await this.db.currentWorkspace(userId);
    return this.db.createInfrastructureResource({
      workspaceId: workspace.id,
      kind,
      name,
      status: 'provisioning',
      provider: 'nairacloud',
      region,
      legacyResourceId: nairacloudId,
      cpu: null,
      memoryMb: null,
      diskGb: null,
    });
  }

  async updateInfrastructureResourceStatus(
    workspaceId: string,
    id: string,
    status: 'provisioning' | 'running' | 'stopped' | 'failed' | 'deleting' | 'unknown',
  ) {
    return this.db.updateInfrastructureResourceStatus(workspaceId, id, status);
  }
}
