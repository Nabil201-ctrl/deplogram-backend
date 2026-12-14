import {
  ConflictException,
  Injectable,
  Inject,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';

import { DatabaseService } from '../database/database.service.js';
import type { StorageItem } from '../types.js';

/**
 * One private drive per workspace.
 *
 * The storage engine keys items by full path, so each workspace gets a top-level
 * folder named after its id. Paths crossing this service are the user's view
 * (`docs/readme.md`); the workspace prefix is added/removed here so no query has
 * to trust a client-supplied workspace.
 */
@Injectable()
export class StorageService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  // ── helpers ──────────────────────────────────────────────────────────────────

  private async workspaceId(userId: string): Promise<string> {
    return (await this.db.currentWorkspace(userId)).id;
  }

  /** Resolve the workspace and make sure its root folder exists. */
  private async scope(userId: string): Promise<string> {
    const workspaceId = await this.workspaceId(userId);
    const existing = await this.db.getStorageList(workspaceId);
    if (!existing) await this.db.createStorageFolder(workspaceId);
    return workspaceId;
  }

  private full(workspaceId: string, path: string): string {
    const clean = path.replace(/^\/+|\/+$/g, '');
    return clean ? `${workspaceId}/${clean}` : workspaceId;
  }

  private relative(workspaceId: string, path: string | null): string | null {
    if (path === null) return null;
    if (path === workspaceId) return '';
    const prefix = `${workspaceId}/`;
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
  }

  private toPublic(workspaceId: string, item: StorageItem): StorageItem {
    return { ...item, workspaceId, path: this.relative(workspaceId, item.path) ?? item.path };
  }

  // ── list / search / folders ───────────────────────────────────────────────────

  async list(userId: string, path: string) {
    const workspaceId = await this.scope(userId);
    const result = await this.db.getStorageList(this.full(workspaceId, path));
    if (!result) throw new NotFoundException('That folder does not exist.');
    return {
      path: this.relative(workspaceId, result.path) ?? '',
      items: result.items.map((item) => this.toPublic(workspaceId, item)),
      public: result.public,
      publicFrom: this.relative(workspaceId, result.publicFrom),
    };
  }

  async search(userId: string, q: string) {
    const workspaceId = await this.scope(userId);
    const prefix = `${workspaceId}/`;
    return {
      items: (await this.db.searchStorage(q))
        .filter((item) => item.path.startsWith(prefix))
        .map((item) => this.toPublic(workspaceId, item)),
    };
  }

  async folders(userId: string) {
    const workspaceId = await this.scope(userId);
    const prefix = `${workspaceId}/`;
    return {
      folders: (await this.db.getStorageFolders())
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length)),
    };
  }

  async createFolder(userId: string, path: string): Promise<StorageItem> {
    const workspaceId = await this.scope(userId);
    const result = await this.db.createStorageFolder(this.full(workspaceId, path));
    if (result === 'exists') {
      throw new ConflictException("There's already something with that name here.");
    }
    if (result === 'no-parent') {
      throw new NotFoundException('That folder no longer exists.');
    }
    return this.toPublic(workspaceId, result);
  }

  // ── uploads ───────────────────────────────────────────────────────────────────

  async requestUpload(userId: string, path: string, size: number, contentType: string) {
    const workspaceId = await this.scope(userId);
    // Clean up build artifacts older than 30 days before allowing new uploads.
    await this.cleanupOldBuildArtifacts(userId);
    const result = await this.db.createStorageUpload(this.full(workspaceId, path), size, contentType);
    if (!result) {
      throw new UnprocessableEntityException(
        'Not enough space left on your plan for this file.',
      );
    }
    return result;
  }

  async completeUpload(userId: string, token: string, req: ExpressRequest) {
    const workspaceId = await this.scope(userId);
    const bytes = req.body instanceof Buffer
      ? req.body.buffer.slice(req.body.byteOffset, req.body.byteOffset + req.body.byteLength)
      : (req.body as ArrayBuffer | null);
    const result = await this.db.completeStorageUpload(token, bytes);
    return result ? this.toPublic(workspaceId, result) : result;
  }

  // ── items ─────────────────────────────────────────────────────────────────────

  async patchItem(userId: string, path: string, name?: string, makePublic?: boolean) {
    const workspaceId = await this.scope(userId);
    const result = await this.db.renameStorageItem(this.full(workspaceId, path), name ?? '', makePublic);
    if (result === null) {
      throw new UnprocessableEntityException('Only folders can be made public.');
    }
    if (result === 'missing') {
      throw new NotFoundException('That item no longer exists.');
    }
    if (result === 'exists') {
      throw new ConflictException(`There's already something called “${name}” here.`);
    }
    return this.toPublic(workspaceId, result);
  }

  async move(userId: string, paths: string[], to: string) {
    const workspaceId = await this.scope(userId);
    const moved = await this.db.moveStorageItems(
      paths.map((path) => this.full(workspaceId, path)),
      this.full(workspaceId, to),
    );
    if (moved === 'bad-target') {
      throw new UnprocessableEntityException("Can't move a folder into itself.");
    }
    return { moved };
  }

  async remove(userId: string, paths: string[]) {
    const workspaceId = await this.scope(userId);
    return this.db.deleteStorageItems(paths.map((path) => this.full(workspaceId, path)));
  }

  // ── retention ──────────────────────────────────────────────────────────────

  /** Delete build artifacts older than 30 days. Returns how many bytes were freed. */
  async cleanupOldBuildArtifacts(userId: string): Promise<{ deleted: number; freed: number }> {
    const workspaceId = await this.scope(userId);
    const prefix = `${workspaceId}/`;
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;

    const all = await this.db.searchStorage('');
    const old = all
      .filter((item) => item.path.startsWith(prefix) && item.kind === 'file')
      .filter((item) => new Date(item.createdAt).getTime() < cutoff);

    const paths = old.map((item) => item.path);
    if (paths.length === 0) return { deleted: 0, freed: 0 };

    const result = await this.db.deleteStorageItems(paths);
    return { deleted: result.deleted, freed: result.freed };
  }

  async preview(userId: string, path: string) {
    const workspaceId = await this.scope(userId);
    const result = await this.db.previewStorage(this.full(workspaceId, path));
    if (!result) throw new NotFoundException('That file does not exist.');
    return result;
  }

  async createLink(userId: string, path: string, expiresIn: '1h' | '1d' | '7d') {
    const workspaceId = await this.scope(userId);
    const result = await this.db.createStorageLink(this.full(workspaceId, path), expiresIn);
    if (!result) throw new NotFoundException('That file does not exist.');
    return result;
  }

  async download(userId: string, path: string) {
    const workspaceId = await this.scope(userId);
    const result = await this.db.downloadStorage(this.full(workspaceId, path));
    if (!result) throw new NotFoundException('That file does not exist.');
    return result;
  }
}
