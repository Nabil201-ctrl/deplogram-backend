import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';

import { DatabaseService } from '../database/database.service.js';
import type { WebhookSample } from '../types.js';

@Injectable()
export class WebhooksService {
  constructor(private readonly store: DatabaseService) {}

  async endpoint(workspaceId: string) {
    const endpoint = await this.store.getWebhookEndpoint(workspaceId);
    if (!endpoint) throw new NotFoundException('No webhook endpoint yet.');
    return endpoint;
  }

  async rotate(workspaceId: string) {
    return this.store.rotateWebhookEndpoint(workspaceId);
  }

  async list(workspaceId: string) {
    return { items: await this.store.listWebhookRequests(workspaceId) };
  }

  async clear(workspaceId: string) {
    await this.store.clearWebhookRequests(workspaceId);
  }

  async test(workspaceId: string, sample: WebhookSample) {
    const request = await this.store.captureWebhookRequest(workspaceId, {
      method: 'POST',
      path: '/',
      query: [],
      headers: [['content-type', 'application/json']],
      body: JSON.stringify({ event: 'test', source: sample }),
      contentType: 'application/json',
      size: Buffer.byteLength(JSON.stringify({ event: 'test', source: sample })),
      ip: '0.0.0.0',
    });
    return request;
  }

  async replay(workspaceId: string, id: string, url: string) {
    const request = await this.store.getWebhookRequest(id);
    if (!request) throw new NotFoundException('That request is gone.');
    if (!/^https?:\/\//.test(url)) {
      throw new UnprocessableEntityException('Use a full address starting with https://');
    }
    if (/localhost|127\.0\.0\.1/.test(url)) {
      throw new UnprocessableEntityException("Deplogram can't reach localhost — use a public address or a tunnel.");
    }
    return { status: 200, durationMs: 0, error: null };
  }
}
