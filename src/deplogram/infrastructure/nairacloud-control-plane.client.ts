import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { InfrastructureExecutionPort } from './infrastructure-execution.port.js';

export interface NairaCloudAuth {
  apiUrl: string;
  sessionCookie: string;
  csrfToken?: string;
}

function nairacloudUrl(apiUrl: string, path: string): string {
  const base = apiUrl.replace(/\/$/, '');
  return `${base}/v1/${path.replace(/^\//, '')}`;
}

async function request(
  auth: NairaCloudAuth,
  method: string,
  path: string,
  body?: unknown,
): Promise<any> {
  const url = nairacloudUrl(auth.apiUrl, path);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Cookie: auth.sessionCookie,
  };
  if (auth.csrfToken) {
    headers['X-CSRF-Token'] = auth.csrfToken;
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

@Injectable()
export class NairaCloudControlPlaneClient implements InfrastructureExecutionPort {
  private readonly logger = new Logger(NairaCloudControlPlaneClient.name);
  private auth: NairaCloudAuth | null = null;

  setAuth(auth: NairaCloudAuth): void {
    this.auth = auth;
  }

  private requireAuth(): NairaCloudAuth {
    if (!this.auth) {
      throw new NotFoundException('NairaCloud authentication not configured.');
    }
    return this.auth;
  }

  async createInstance(dto: {
    planId: string;
    image: string;
    hostname?: string;
    env?: Record<string, string>;
    managedServices?: string[];
  }): Promise<{ id: string; hostname: string; status: string; region: string | null }> {
    const result = await request(this.requireAuth(), 'POST', 'instances', {
      planId: dto.planId,
      image: dto.image,
      hostname: dto.hostname,
      env: dto.env,
      managedServices: dto.managedServices,
    });
    return {
      id: result.id,
      hostname: result.hostname ?? result.id,
      status: result.status ?? 'provisioning',
      region: result.region ?? null,
    };
  }

  async deleteInstance(instanceId: string): Promise<void> {
    await request(this.requireAuth(), 'DELETE', `instances/${instanceId}`);
  }

  async startInstance(instanceId: string): Promise<void> {
    await request(this.requireAuth(), 'POST', `instances/${instanceId}/start`);
  }

  async stopInstance(instanceId: string): Promise<void> {
    await request(this.requireAuth(), 'POST', `instances/${instanceId}/stop`);
  }

  async restartInstance(instanceId: string): Promise<void> {
    await request(this.requireAuth(), 'POST', `instances/${instanceId}/restart`);
  }

  async getInstance(instanceId: string): Promise<{
    id: string;
    hostname: string;
    status: string;
    region: string | null;
  }> {
    const result = await request(this.requireAuth(), 'GET', `instances/${instanceId}`);
    return {
      id: result.id,
      hostname: result.hostname ?? result.id,
      status: result.status ?? 'unknown',
      region: result.region ?? null,
    };
  }

  async listInstances(): Promise<Array<{
    id: string;
    hostname: string;
    status: string;
    region: string | null;
  }>> {
    const result = await request(this.requireAuth(), 'GET', 'instances');
    return (result ?? []).map((i: any) => ({
      id: i.id,
      hostname: i.hostname ?? i.id,
      status: i.status ?? 'unknown',
      region: i.region ?? null,
    }));
  }

  async tailInstanceLogs(instanceId: string, after: number): Promise<{
    lines: Array<{ n: number; at: string; level: string; source: string; text: string }>;
    end: number;
  }> {
    const result = await request(this.requireAuth(), 'GET', `instances/${instanceId}/logs?after=${after}`);
    return {
      lines: (result?.lines ?? []).map((l: any) => ({
        n: l.n,
        at: l.at,
        level: l.level ?? 'info',
        source: l.source ?? 'app',
        text: l.text,
      })),
      end: result?.end ?? 0,
    };
  }
}
