/**
 * MongoDB implementation of the `Database` abstraction.
 *
 * Used when `MONGODB_URI` is set. Each entity type is stored in its own
 * collection. Sessions are JWTs stored as server-side session rows
 * (revocable, listed per user). MongoDB connection errors are fatal; the API
 * never falls back to a process-local store that would lose sessions on a cold start.
 */
import { spawn } from 'child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

import { Injectable, Logger } from '@nestjs/common';
import { MongoClient, type Db } from 'mongodb';
import * as bcrypt from 'bcryptjs';
import jwt, { type JwtPayload } from 'jsonwebtoken';

import { Database, type AuthResult, type SessionInfo } from './database.js';
import type { CodePad, CodePadFile, CodePadRunLogLine, CodePadSummary, DeployPadResult } from './database.js';
import {
  AccountPreferences,
  AccountSettings,
  ActivityEvent,
  ActivityPage,
  ActivityType,
  ApiId,
  ApiKey,
  ApiRequest,
  ApiUsage,
  API_IDS,
  BuildLogLine,
  BuildStepId,
  CreatedApiKey,
  Deployment,
  DeploymentConfigSnapshot,
  DeploymentState,
  DeploymentTrigger,
  EnvVarRecord,
  GitBranch,
  GitConnection,
  GitDetection,
  GitRepository,
  NewApiKey,
  Project,
  ProjectEnvVar,
  ProjectSummary,
  RuntimeLogLevel,
  RuntimeLogSource,
  RuntimeLogLine,
  StorageItem,
  TrafficPoint,
  User,
  Viewer,
  WebhookEndpoint,
  WebhookRequest,
  Workspace,
} from '../types.js';
import {
  SecurityOverviewDto,
  SessionDto,
  TwoFactorSetupDto,
} from '../account/dto.js';

const BCRYPT_ROUNDS = 10;
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

function isoNow(): string {
  return new Date().toISOString();
}

function newId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET env var is required');
  return secret;
}

function signSessionToken(userId: string, jti: string): string {
  return jwt.sign({ sub: userId, jti }, jwtSecret(), {
    expiresIn: SESSION_MAX_AGE_SECONDS,
    issuer: 'deplogram',
  });
}

function decodeSessionToken(token: string): { userId: string; jti: string } | null {
  try {
    const payload = jwt.verify(token, jwtSecret(), { issuer: 'deplogram' }) as JwtPayload & {
      sub: string;
      jti: string;
    };
    return { userId: payload.sub, jti: payload.jti };
  } catch {
    return null;
  }
}

interface UserDoc {
  _id: any;
  id: string;
  email: string;
  name: string;
  image: string | null;
  passwordHash: string | null;
  createdAt: string;
}

interface SessionDoc {
  _id: any;
  id: string;
  token: string;
  userId: string;
  browser: string;
  os: string;
  device: 'desktop' | 'mobile';
  location: string | null;
  ip: string;
  lastActiveAt: string;
  createdAt: string;
  current: boolean;
  revokedAt: string | null;
}

interface WorkspaceDoc {
  _id: any;
  id: string;
  name: string;
  kind: 'personal' | 'team';
  plan: string;
  ownerId: string;
  createdAt: string;
}

interface ProjectDoc {
  _id: any;
  id: string;
  workspaceId: string;
  name: string;
  runtime: string;
  state: DeploymentState;
  url: string | null;
  repository: string;
  branch: string;
  updatedAt: string;
  createdAt: string;
  liveDeploymentId: string | null;
  envCount: number;
  config: DeploymentConfigSnapshot;
  env: ProjectEnvVar[];
  target?: import('../types.js').ProjectDeploymentTarget | null;
}

interface DeploymentDoc {
  _id: any;
  id: string;
  projectId: string;
  projectName: string;
  runtime: string;
  state: DeploymentState;
  live: boolean;
  commit: { sha: string; message: string; branch: string; author: { name: string; avatarUrl: string | null } };
  trigger: DeploymentTrigger;
  createdAt: string;
  durationSeconds: number | null;
  url: string | null;
  config: DeploymentConfigSnapshot;
  previousLiveId: string | null;
}

interface GitRepositoryDoc {
  _id: any;
  id: string;
  userId: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  updatedAt: string;
  projectId: string | null;
}

interface GitBranchDoc {
  _id: any;
  repositoryId: string;
  name: string;
  commit: { sha: string; message: string };
}

interface ActivityDoc {
  _id: any;
  id: string;
  at: string;
  type: ActivityType;
  actor: { name: string };
  workspaceId: string | null;
  project: { id: string | null; name: string } | null;
  deployment: {
    id: string;
    sha: string;
    message: string;
    branch: string;
    state: DeploymentState;
    trigger: DeploymentTrigger;
  } | null;
  detail: string | null;
}

interface RequestDoc {
  _id: any;
  deploymentId: string;
  error: boolean;
  city: string;
  status: number;
  latencyMs: number;
  path: string;
  at: string;
}

interface PreferenceDoc {
  _id: any;
  userId: string;
  defaultRuntime: string;
  deploymentEmails: boolean;
  productUpdates: boolean;
}

interface StorageDoc {
  _id: any;
  path: string;
  kind: 'folder' | 'file';
  name: string;
  size: number;
  contentType: string | null;
  items: number | null;
  createdAt: string;
  updatedAt: string;
  thumbnailUrl: string | null;
  public: boolean;
  publicUrl: string | null;
}

interface PadDoc {
  _id: any;
  id: string;
  userId: string;
  name: string;
  runtime: string;
  entry: string;
  projectId: string | null;
  updatedAt: string;
  files: CodePadFile[];
}

interface RunDoc {
  _id: any;
  id: string;
  padId: string;
  status: 'running' | 'done' | 'error';
  exitCode: number | null;
  lines: CodePadRunLogLine[];
  n: number;
  startedAt: string;
  finishedAt: string | null;
}

interface ApiKeyDoc {
  _id: any;
  id: string;
  name: string;
  prefix: string;
  mode: 'live' | 'test';
  access: ApiId[];
  createdAt: string;
  lastUsedAt: string | null;
  createdBy: string;
  secret: string;
}

interface ApiRequestDoc {
  _id: any;
  id: string;
  api: ApiId;
  method: 'GET' | 'POST';
  path: string;
  status: number;
  durationMs: number;
  keyPrefix: string;
  mode: 'live' | 'test';
  at: string;
}

interface WebhookRequestDoc {
  _id: any;
  id: string;
  method: string;
  path: string;
  query: [string, string][];
  headers: [string, string][];
  body: string;
  contentType: string | null;
  size: number;
  ip: string;
  receivedAt: string;
}

const MAX_REQUEST_LOG = 5000;
const MAX_ACTIVITY_LOG = 500;

@Injectable()
export class MongoDatabase implements Database {
  private readonly logger = new Logger(MongoDatabase.name);
  private client: MongoClient | null = null;
  private db: Db | null = null;
  private connected = false;

  private collection(name: string): any {
    if (!this.db) throw new Error('Mongo not connected');
    return this.db.collection(name);
  }

  async connect(): Promise<void> {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI not set');
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('Mongo connection timeout')), 8000)
    );
    this.client = await Promise.race([MongoClient.connect(uri), timeout]);
    this.db = this.client.db();
    await this.collection('users').createIndex({ email: 1 }, { unique: true });
    await this.collection('workspaces').createIndex({ ownerId: 1 });
    await this.collection('sessions').createIndex({ id: 1 }, { unique: true });
    await this.collection('sessions').createIndex({ userId: 1, revokedAt: 1 });
    await this.collection('projects').createIndex({ workspaceId: 1, id: 1 }, { unique: true });
    await this.collection('repositories').createIndex({ userId: 1, id: 1 }, { unique: true });
    await this.collection('activity').createIndex({ workspaceId: 1, at: -1 });
    await this.collection('requests').createIndex({ deploymentId: 1, at: -1 });
    await this.collection('infrastructureTenantMappings').createIndex({ legacyUserId: 1 }, { unique: true });
    await this.collection('infrastructureOrganizationMappings').createIndex({ legacyOrganizationId: 1 }, { unique: true });
    await this.collection('infrastructureSshKeys').createIndex({ workspaceId: 1, fingerprint: 1 }, { unique: true });
    await this.collection('infrastructureResources').createIndex({ workspaceId: 1, kind: 1, legacyResourceId: 1 }, { unique: true, partialFilterExpression: { legacyResourceId: { $type: 'string' } } });
    this.connected = true;
    this.logger.log('Connected to MongoDB');
  }

  private hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, BCRYPT_ROUNDS);
  }

  private verifyPassword(password: string, hash: string | null): Promise<boolean> {
    if (!hash) return Promise.resolve(false);
    return bcrypt.compare(password, hash);
  }

  private async createSessionAuth(userId: string, name: string, email: string, image: string | null): Promise<AuthResult> {
    const jti = newId('sess');
    const token = signSessionToken(userId, jti);
    const now = isoNow();
    const session: SessionDoc = {
      _id: jti,
      id: jti,
      token,
      userId,
      browser: 'unknown',
      os: 'unknown',
      device: 'desktop',
      location: null,
      ip: '0.0.0.0',
      lastActiveAt: now,
      createdAt: now,
      current: true,
      revokedAt: null,
    };

    await this.collection('sessions').insertOne(session);
    await this.collection('sessions').updateMany(
      { userId, _id: { $ne: jti } },
      { $set: { current: false } }
    );

    const viewer: Viewer = { id: userId, name, email, image };
    return { viewer, sessionToken: token };
  }

  private toViewer(doc: UserDoc | null): Viewer | null {
    if (!doc) return null;
    return { id: doc.id, name: doc.name, email: doc.email, image: doc.image };
  }

  async findUserByEmail(email: string): Promise<User | undefined> {
    const needle = email.toLowerCase();
    const doc = await this.collection('users').findOne({ email: needle });
    if (!doc) return undefined;
    const { passwordHash, ...rest } = doc;
    return rest as unknown as User;
  }

  async getUser(id: string): Promise<User | undefined> {
    const doc = await this.collection('users').findOne({ id });
    if (!doc) return undefined;
    const { passwordHash, ...rest } = doc;
    return rest as unknown as User;
  }

  async signUp(input: { name: string; email: string; password: string }): Promise<AuthResult> {
    const email = input.email.trim().toLowerCase();
    const existing = await this.findUserByEmail(email);
    if (existing) throw new Error('Email already registered');
    const passwordHash = await this.hashPassword(input.password);
    const id = newId('user');
    const now = isoNow();
    const user: UserDoc = {
      _id: id,
      id,
      email,
      name: input.name.trim(),
      image: null,
      passwordHash,
      createdAt: now,
    };
    await this.collection('users').insertOne(user);
    await this.ensurePersonalWorkspace(id, id, now);
    const viewer: Viewer = { id, name: input.name.trim(), email, image: null };
    return this.createSessionAuth(id, input.name.trim(), email, null);
  }

  async signIn(email: string, password: string): Promise<Viewer> {
    const row = await this.findUserRowByEmail(email);
    if (!row || !(await this.verifyPassword(password, row.passwordHash))) {
      throw new Error('Invalid email or password');
    }
    return { id: row.id, name: row.name, email: row.email, image: row.image };
  }

  async findOrCreateOAuthUser(email: string, name: string, image: string | null): Promise<Viewer> {
    const normalized = email.toLowerCase();
    const existing = await this.findUserRowByEmail(normalized);
    if (existing) return { id: existing.id, name: existing.name, email: existing.email, image: existing.image };
    const id = newId('user');
    const now = isoNow();
    const user: UserDoc = {
      _id: id,
      id,
      email: normalized,
      name: name.trim(),
      image,
      passwordHash: null,
      createdAt: now,
    };
    await this.collection('users').insertOne(user);
    await this.ensurePersonalWorkspace(id, id, now);
    return { id, name: name.trim(), email: normalized, image };
  }

  private findUserRowByEmail(email: string): Promise<UserDoc | undefined> {
    const needle = email.toLowerCase();
    return this.collection('users').findOne({ email: needle }) as unknown as Promise<UserDoc | undefined>;
  }

  async changePassword(userId: string, current: string, next: string): Promise<void> {
    const doc = await this.collection('users').findOne({ id: userId });
    if (!doc || !(await bcrypt.compare(current, doc.passwordHash ?? ''))) {
      throw new Error('Current password is incorrect');
    }
    const passwordHash = await this.hashPassword(next);
    await this.collection('users').updateOne({ id: userId }, { $set: { passwordHash } });
    return;
  }

  async deleteAccount(userId: string): Promise<void> {
    const workspaceId = await this.collection('workspaceOfUser').findOne({ userId })?.workspaceId;
    await this.collection('users').deleteOne({ id: userId });
    await this.collection('sessions').deleteMany({ userId });
    await this.collection('nairaCloudConnections').deleteOne({ userId });
    if (workspaceId) {
      await this.collection('workspaces').deleteOne({ id: workspaceId.id });
      await this.collection('projects').deleteMany({ workspaceId: workspaceId.id });
    }
    return;
  }

  async preferencesOf(userId: string): Promise<AccountPreferences> {
    let doc = await this.collection('preferences').findOne({ userId });
    if (!doc) {
      const prefs: AccountPreferences = { defaultRuntime: 'nextjs', deploymentEmails: true, productUpdates: true };
      await this.collection('preferences').insertOne({ _id: newId('pref'), userId, ...prefs } as any);
      return prefs;
    }
    return { defaultRuntime: doc.defaultRuntime, deploymentEmails: doc.deploymentEmails, productUpdates: doc.productUpdates };
  }

  async getAccountSettings(userId: string): Promise<AccountSettings> {
    const user = await this.getUser(userId);
    if (!user) throw new Error('Not signed in');
    const preferences = await this.preferencesOf(userId);
    return {
      name: user.name,
      email: user.email,
      preferences: {
        defaultRuntime: preferences.defaultRuntime,
        deploymentEmails: preferences.deploymentEmails,
        productUpdates: preferences.productUpdates,
      },
    };
  }

  async updateAccountSettings(userId: string, settings: AccountSettings): Promise<void> {
    const user = await this.collection('users').findOne({ id: userId });
    if (!user) throw new Error('Not signed in');
    await this.collection('users').updateOne({ id: userId }, { $set: { name: settings.name } });
    const prefs = await this.collection('preferences').findOne({ userId });
    if (prefs) {
      await this.collection('preferences').updateOne(
        { userId },
        { $set: { defaultRuntime: settings.preferences.defaultRuntime, deploymentEmails: settings.preferences.deploymentEmails, productUpdates: settings.preferences.productUpdates } }
      );
    } else {
      await this.collection('preferences').insertOne({
        _id: newId('pref'),
        userId,
        defaultRuntime: settings.preferences.defaultRuntime,
        deploymentEmails: settings.preferences.deploymentEmails,
        productUpdates: settings.preferences.productUpdates,
      } as any);
    }
    return;
  }

  async getSecurityOverview(userId: string): Promise<SecurityOverviewDto> {
    return {
      passwordChangedAt: null,
      twoFactor: {
        enabled: false,
        enabledAt: null,
        recoveryCodesLeft: 0,
      },
    };
  }

  async setupTwoFactor(userId: string): Promise<TwoFactorSetupDto> {
    const secret = Array.from({ length: 32 }, () =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Math.floor(Math.random() * 32)],
    ).join('');
    return {
      secret,
      otpauthUrl: `otpauth://totp/Deplogram:${encodeURIComponent(userId)}?secret=${secret}`,
    };
  }

  async enableTwoFactor(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    if (!/^\d{6}$/.test(code)) throw new Error('Invalid code');
    const recoveryCodes = Array.from({ length: 10 }, () =>
      Array.from({ length: 8 }, () =>
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 36)],
      ).join(''),
    );
    await this.collection('users').updateOne(
      { id: userId },
      { $set: { twoFactorEnabled: true, twoFactorEnabledAt: isoNow(), recoveryCodes } },
    );
    return { recoveryCodes };
  }

  async disableTwoFactor(userId: string, code: string): Promise<void> {
    if (!/^\d{6}$/.test(code)) throw new Error('Invalid code');
    await this.collection('users').updateOne(
      { id: userId },
      { $set: { twoFactorEnabled: false, twoFactorEnabledAt: null, recoveryCodes: [] } },
    );
  }

  async newRecoveryCodes(userId: string): Promise<{ recoveryCodes: string[] }> {
    const user = await this.collection('users').findOne({ id: userId });
    if (!user?.twoFactorEnabled) throw new Error('Two-factor is not enabled');
    const recoveryCodes = Array.from({ length: 10 }, () =>
      Array.from({ length: 8 }, () =>
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 36)],
      ).join(''),
    );
    await this.collection('users').updateOne(
      { id: userId },
      { $set: { recoveryCodes } },
    );
    return { recoveryCodes };
  }

  async getNotificationSettings(userId: string): Promise<{ email: string; events: Record<string, boolean>; digest: 'off' | 'weekly' }> {
    const doc = await this.collection('users').findOne({ id: userId });
    return {
      email: doc?.email ?? '',
      events: doc?.notificationSettings?.events ?? {},
      digest: doc?.notificationSettings?.digest ?? 'off',
    };
  }

  async updateNotificationSettings(
    userId: string,
    update: { events?: Partial<Record<string, boolean>>; digest?: 'off' | 'weekly' },
  ): Promise<{ email: string; events: Record<string, boolean>; digest: 'off' | 'weekly' }> {
    const doc = await this.collection('users').findOne({ id: userId });
    const current = doc?.notificationSettings ?? { events: {}, digest: 'off' };
    const mergedEvents: Record<string, boolean> = { ...current.events, ...(update.events ?? {}) };
    const digest = update.digest ?? current.digest;
    await this.collection('users').updateOne(
      { id: userId },
      { $set: { notificationSettings: { events: mergedEvents, digest } } },
    );
    return { email: doc?.email ?? '', events: mergedEvents, digest };
  }

  async createSession(userId: string, info: SessionInfo): Promise<string> {
    const jti = newId('sess');
    const token = signSessionToken(userId, jti);
    const now = isoNow();
    const session: SessionDoc = {
      _id: jti,
      id: jti,
      token,
      userId,
      browser: info.browser,
      os: info.os,
      device: info.device,
      location: info.location,
      ip: info.ip,
      lastActiveAt: now,
      createdAt: now,
      current: true,
      revokedAt: null,
    };
    await this.collection('sessions').insertOne(session);
    await this.collection('sessions').updateMany(
      { userId, _id: { $ne: jti } },
      { $set: { current: false } }
    );
    return token;
  }

  async getSession(token: string): Promise<{ userId: string } | undefined> {
    const decoded = decodeSessionToken(token);
    if (!decoded) return undefined;
    const doc = await this.collection('sessions').findOne({ id: decoded.jti, userId: decoded.userId, revokedAt: null });
    if (!doc) return undefined;
    return { userId: doc.userId };
  }

  async touchSession(token: string): Promise<void> {
    const decoded = decodeSessionToken(token);
    if (!decoded) return;
    const now = isoNow();
    await this.collection('sessions').updateOne({ id: decoded.jti }, { $set: { lastActiveAt: now } });
  }

  async getSessions(userId: string): Promise<SessionDto[]> {
    const docs = await this.collection('sessions').find({ userId }).sort({ createdAt: -1 }).toArray();
    return docs.map((d: any) => ({ id: d.id, browser: d.browser, os: d.os, device: d.device, location: d.location, ip: d.ip, lastActiveAt: d.lastActiveAt, createdAt: d.createdAt, current: d.current }));
  }

  async endSession(token: string): Promise<boolean> {
    const decoded = decodeSessionToken(token);
    if (!decoded) return false;
    const res = await this.collection('sessions').updateOne({ id: decoded.jti }, { $set: { revokedAt: isoNow(), current: false } });
    return res.modifiedCount > 0;
  }

  async endOtherSessions(currentSessionToken: string): Promise<void> {
    const decoded = decodeSessionToken(currentSessionToken);
    if (!decoded) return;
    await this.collection('sessions').updateMany({ userId: decoded.userId, _id: { $ne: decoded.jti } }, { $set: { revokedAt: isoNow(), current: false } });
  }

  async currentWorkspace(userId: string): Promise<Workspace> {
    const doc = await this.collection('workspaces').findOne({ ownerId: userId });
    if (!doc) throw new Error('Workspace not found');
    return { id: doc.id, name: doc.name, kind: doc.kind, plan: doc.plan as any, ownerId: doc.ownerId };
  }

  async getWorkspace(id: string): Promise<Workspace | undefined> {
    const doc = await this.collection('workspaces').findOne({ id });
    if (!doc) return undefined;
    return { id: doc.id, name: doc.name, kind: doc.kind, plan: doc.plan as any, ownerId: doc.ownerId };
  }

  private async ensurePersonalWorkspace(userId: string, ownerId: string, now: string): Promise<void> {
    const id = newId('workspace');
    const workspace: WorkspaceDoc = {
      _id: id,
      id,
      name: `${ownerId}'s workspace`,
      kind: 'personal',
      plan: 'free',
      ownerId,
      createdAt: now,
    };
    await this.collection('workspaces').insertOne(workspace);
  }

  async createProject(
    userId: string,
    input: {
      name: string;
      repositoryId: string;
      branch: string;
      runtime: string;
      config: {
        buildCommand: string | null;
        startCommand: string | null;
        port: number | null;
        rootDirectory: string | null;
      };
      env: { key: string; value: string }[];
      target?: import('../types.js').ProjectDeploymentTarget | null;
    },
    id?: string,
  ): Promise<Project> {
    const projectId = id ?? newId('project');
    const workspaceId = (await this.currentWorkspace(userId)).id;
    const now = isoNow();
    const project: ProjectDoc = {
      _id: projectId,
      id: projectId,
      workspaceId,
      name: input.name,
      runtime: input.runtime,
      state: 'QUEUED',
      url: null,
      repository: input.repositoryId,
      branch: input.branch,
      updatedAt: now,
      createdAt: now,
      liveDeploymentId: null,
      envCount: input.env.length,
      config: {
        runtimeVersion: input.runtime,
        buildCommand: input.config.buildCommand,
        startCommand: input.config.startCommand,
        port: input.config.port,
        rootDirectory: input.config.rootDirectory,
      },
      env: input.env.map((e: { key: string; value: string }) => ({ key: e.key, value: e.value, updatedAt: now })),
      target: input.target ?? null,
    };
    await this.collection('projects').insertOne(project);
    return {
      id: projectId,
      name: project.name,
      runtime: project.runtime,
      state: project.state,
      url: project.url,
      repository: project.repository,
      branch: project.branch,
      updatedAt: project.updatedAt,
      latest: null,
      recent: [],
      createdAt: project.createdAt,
      liveDeploymentId: project.liveDeploymentId,
      envCount: project.envCount,
      config: project.config,
      env: project.env,
      target: project.target ?? null,
      workspaceId,
    };
  }

  async getProject(id: string): Promise<Project | undefined> {
    const doc = await this.collection('projects').findOne({ id });
    if (!doc) return undefined;
    return this.docToProject(doc);
  }

  private docToProject(doc: ProjectDoc): Project {
    return {
      id: doc.id,
      name: doc.name,
      runtime: doc.runtime,
      state: doc.state,
      url: doc.url,
      repository: doc.repository,
      branch: doc.branch,
      updatedAt: doc.updatedAt,
      latest: null,
      recent: [],
      createdAt: doc.createdAt,
      liveDeploymentId: doc.liveDeploymentId,
      envCount: doc.envCount,
      config: doc.config,
      env: doc.env,
      target: doc.target ?? null,
      workspaceId: doc.workspaceId,
    };
  }

  async listProjects(workspaceId: string): Promise<Project[]> {
    const docs = await this.collection('projects').find({ workspaceId }).toArray();
    return docs.map((d: any) => this.docToProject(d));
  }

  async updateProject(
    id: string,
    update: {
      name?: string;
      branch?: string;
      config?: {
        buildCommand?: string | null;
        startCommand?: string | null;
        port?: number | null;
        rootDirectory?: string | null;
        customDomains?: string[] | null;
      };
      target?: import('../types.js').ProjectDeploymentTarget | null;
    },
  ): Promise<Project | undefined> {
    const set: Record<string, unknown> = { updatedAt: isoNow() };
    if (update.name !== undefined) set.name = update.name;
    if (update.branch !== undefined) set.branch = update.branch;
    if (update.config) {
      if (update.config.buildCommand !== undefined) set['config.buildCommand'] = update.config.buildCommand;
      if (update.config.startCommand !== undefined) set['config.startCommand'] = update.config.startCommand;
      if (update.config.port !== undefined) set['config.port'] = update.config.port;
      if (update.config.rootDirectory !== undefined) set['config.rootDirectory'] = update.config.rootDirectory;
      if (update.config.customDomains !== undefined) set['config.customDomains'] = update.config.customDomains;
    }
    if (update.target !== undefined) set.target = update.target;
    await this.collection('projects').updateOne({ id }, { $set: set });
    const doc = await this.collection('projects').findOne({ id });
    if (!doc) return undefined;
    return this.docToProject(doc);
  }

  async deleteProject(id: string): Promise<void> {
    await this.collection('projects').deleteOne({ id });
    await this.collection('deployments').deleteMany({ projectId: id });
    return;
  }

  async getEnvVars(projectId: string): Promise<EnvVarRecord[]> {
    const doc = await this.collection('projects').findOne({ id: projectId });
    if (!doc) return [];
    return doc.env.map((e: any) => ({ key: e.key, updatedAt: e.updatedAt }));
  }

  async saveEnvVars(
    projectId: string,
    values: { key: string; value: string | null }[],
  ): Promise<EnvVarRecord[]> {
    const now = isoNow();
    const env = values.map(v => ({ key: v.key, value: v.value, updatedAt: now }));
    await this.collection('projects').updateOne({ id: projectId }, { $set: { env, updatedAt: now } });
    return env.map(e => ({ key: e.key, updatedAt: e.updatedAt }));
  }

  async createDeployment(
    projectId: string,
    options: {
      trigger: DeploymentTrigger;
      commitSha: string;
      commitMessage: string;
      author: { name: string; avatarUrl: string | null };
      createdAt?: string;
    },
    id?: string,
  ): Promise<Deployment> {
    const deploymentId = id ?? newId('deploy');
    const now = options.createdAt ?? isoNow();
    const project = await this.getProject(projectId);
    if (!project) throw new Error('Project not found');
    const deployment: DeploymentDoc = {
      _id: deploymentId,
      id: deploymentId,
      projectId,
      projectName: project.name,
      runtime: project.runtime,
      state: 'QUEUED',
      live: false,
      commit: { sha: options.commitSha, message: options.commitMessage, branch: project.branch, author: options.author },
      trigger: options.trigger,
      createdAt: now,
      durationSeconds: null,
      url: null,
      config: project.config,
      previousLiveId: null,
    };
    await this.collection('deployments').insertOne(deployment);
    return {
      id: deployment.id,
      projectId: deployment.projectId,
      projectName: deployment.projectName,
      runtime: deployment.runtime,
      state: deployment.state,
      live: deployment.live,
      commit: deployment.commit,
      trigger: deployment.trigger,
      createdAt: deployment.createdAt,
      durationSeconds: deployment.durationSeconds,
      url: deployment.url,
      config: deployment.config,
      previousLiveId: deployment.previousLiveId,
    };
  }

  async getDeployment(id: string): Promise<Deployment | undefined> {
    const doc = await this.collection('deployments').findOne({ id });
    if (!doc) return undefined;
    return this.docToDeployment(doc);
  }

  private docToDeployment(doc: DeploymentDoc): Deployment {
    return {
      id: doc.id,
      projectId: doc.projectId,
      projectName: doc.projectName,
      runtime: doc.runtime,
      state: doc.state,
      live: doc.live,
      commit: doc.commit,
      trigger: doc.trigger,
      createdAt: doc.createdAt,
      durationSeconds: doc.durationSeconds,
      url: doc.url,
      config: doc.config,
      previousLiveId: doc.previousLiveId,
    };
  }

  async deploymentsOfProject(projectId: string): Promise<Deployment[]> {
    const docs = await this.collection('deployments').find({ projectId }).sort({ createdAt: -1 }).toArray();
    return docs.map((d: any) => this.docToDeployment(d));
  }

  async allDeployments(workspaceId: string): Promise<Deployment[]> {
    const projectIds = await this.collection('projects').find({ workspaceId }, { projection: { id: 1 } }).toArray();
    const ids = projectIds.map((p: any) => p.id);
    const docs = await this.collection('deployments').find({ projectId: { $in: ids } }).sort({ createdAt: -1 }).toArray();
    return docs.map((d: any) => this.docToDeployment(d));
  }

  async latestDeployment(projectId: string): Promise<Deployment | undefined> {
    const doc = await this.collection('deployments').findOne({ projectId }, { sort: { createdAt: -1 } });
    if (!doc) return undefined;
    return this.docToDeployment(doc);
  }

  async markLive(projectId: string, deploymentId: string): Promise<void> {
    await this.collection('deployments').updateMany({ projectId }, { $set: { live: false } });
    await this.collection('deployments').updateOne({ id: deploymentId }, { $set: { live: true } });
    await this.collection('projects').updateOne({ id: projectId }, { $set: { liveDeploymentId: deploymentId } });
    return;
  }

  async rollbackTo(projectId: string, deploymentId: string): Promise<Deployment | undefined> {
    return this.markLive(projectId, deploymentId).then(() => this.getDeployment(deploymentId));
  }

  async finishDeployment(deploymentId: string, state: DeploymentState): Promise<void> {
    await this.collection('deployments').updateOne({ id: deploymentId }, { $set: { state } });
    return;
  }

  async appendBuildLog(
    deploymentId: string,
    entries: [BuildStepId, 'stdout' | 'stderr', string][],
  ): Promise<void> {
    const existing = await this.collection('buildLogs').findOne({ deploymentId });
    const lines: BuildLogLine[] = existing ? existing.lines : [];
    let n = lines.length;
    for (const [step, stream, text] of entries) {
      lines.push({ n: ++n, at: isoNow(), step, stream, text });
    }
    if (existing) {
      await this.collection('buildLogs').updateOne({ deploymentId }, { $set: { lines } });
    } else {
      await this.collection('buildLogs').insertOne({ _id: newId('buildlog'), deploymentId, lines });
    }
    return;
  }

  async appendRuntimeLog(
    deploymentId: string,
    entries: [RuntimeLogLevel, RuntimeLogSource, string][],
  ): Promise<void> {
    const existing = await this.collection('runtimeLogs').findOne({ deploymentId });
    const lines: RuntimeLogLine[] = existing ? existing.lines : [];
    let n = lines.length;
    for (const [level, source, text] of entries) {
      lines.push({ n: ++n, at: isoNow(), level, source, text });
    }
    if (lines.length > 1000) lines.splice(0, lines.length - 1000);
    if (existing) {
      await this.collection('runtimeLogs').updateOne({ deploymentId }, { $set: { lines } });
    } else {
      await this.collection('runtimeLogs').insertOne({ _id: newId('runtimeLog'), deploymentId, lines });
    }
    return;
  }

  async getBuildLog(
    deploymentId: string,
    after: number,
  ): Promise<{ lines: BuildLogLine[]; end: number }> {
    const doc = await this.collection('buildLogs').findOne({ deploymentId });
    const lines = doc ? doc.lines.filter((l: BuildLogLine) => l.n > after) : [];
    return { lines, end: doc ? doc.lines.length : 0 };
  }

  async getRuntimeLog(
    deploymentId: string,
    after: number,
  ): Promise<{ lines: RuntimeLogLine[]; end: number }> {
    const doc = await this.collection('runtimeLogs').findOne({ deploymentId });
    const lines = doc ? doc.lines.filter((l: RuntimeLogLine) => l.n > after) : [];
    return { lines, end: doc ? doc.lines.length : 0 };
  }

  async recordActivity(
    actor: User | null,
    type: ActivityType,
    projectName: string,
    projectId: string | null,
    deploymentId: string | null,
    detail: string | null,
  ): Promise<void> {
    const id = newId('activity');
    const at = isoNow();
    const doc: ActivityDoc = {
      _id: id,
      id,
      at,
      type,
      actor: actor ? { name: actor.name } : { name: 'system' },
      workspaceId: null,
      project: projectId ? { id: projectId, name: projectName } : null,
      deployment: null,
      detail,
    };
    await this.collection('activity').insertOne(doc);
    return;
  }

  async activityPage(
    afterCursor: string | null,
    limit: number,
    workspaceId?: string,
  ): Promise<ActivityPage> {
    const filter: Record<string, unknown> = {};
    if (workspaceId) filter.workspaceId = workspaceId;
    const cursor = this.collection('activity').find(filter).sort({ at: -1 });
    const items = await cursor.limit(limit).toArray();
    const nextCursor = items.length > 0 ? items[items.length - 1].id : null;
    return {
      items: items.map((d: any) => ({
        id: d.id,
        at: d.at,
        type: d.type,
        actor: d.actor,
        workspaceId: d.workspaceId,
        project: d.project,
        deployment: d.deployment,
        detail: d.detail,
      })),
      nextCursor,
    };
  }

  async recentActivity(limit: number): Promise<ActivityEvent[]> {
    const page = await this.activityPage(null, limit);
    return page.items;
  }

  async appendRequest(
    deployment: Deployment,
    error: boolean,
    city: string,
    status: number,
    latencyMs: number,
    path: string,
  ): Promise<void> {
    const id = newId('req');
    const at = isoNow();
    const doc: RequestDoc = { _id: id, deploymentId: deployment.id, error, city, status, latencyMs, path, at };
    await this.collection('requests').insertOne(doc);
    const count = await this.collection('requests').countDocuments();
    if (count > MAX_REQUEST_LOG) {
      const oldest = await this.collection('requests').find().sort({ at: 1 }).limit(count - MAX_REQUEST_LOG).toArray();
      await this.collection('requests').deleteMany({ _id: { $in: oldest.map((d: any) => d._id) } });
    }
    return;
  }

  async getRequests(): Promise<TrafficPoint[]> {
    const docs = await this.collection('requests').find().sort({ at: -1 }).limit(1000).toArray();
    return docs.map((d: any) => ({ at: d.at, projectId: '', error: d.error, city: d.city, status: d.status, latencyMs: d.latencyMs, path: d.path }));
  }

  async requestsOfProject(projectId: string): Promise<TrafficPoint[]> {
    const docs = await this.collection('requests').find({ deploymentId: projectId }).sort({ at: -1 }).limit(1000).toArray();
    return docs.map((d: any) => ({ at: d.at, projectId, error: d.error, city: d.city, status: d.status, latencyMs: d.latencyMs, path: d.path }));
  }

  async getLiveDeployments(): Promise<Deployment[]> {
    const docs = await this.collection('deployments').find({ live: true }).toArray();
    return docs.map((d: any) => this.docToDeployment(d));
  }

  async saveNairaCloudConnection(connection: import('./database.js').EncryptedProviderConnection): Promise<void> {
    await this.collection('nairaCloudConnections').updateOne(
      { userId: connection.userId },
      { $set: { ...connection }, $setOnInsert: { _id: connection.userId } },
      { upsert: true },
    );
    return;
  }

  async getNairaCloudConnection(userId: string): Promise<import('./database.js').EncryptedProviderConnection | undefined> {
    const row = await this.collection('nairaCloudConnections').findOne({ userId });
    if (!row) return undefined;
    return { userId: row.userId, ciphertext: row.ciphertext, iv: row.iv, authTag: row.authTag, keyHint: row.keyHint, updatedAt: row.updatedAt };
  }

  async deleteNairaCloudConnection(userId: string): Promise<void> {
    await this.collection('nairaCloudConnections').deleteOne({ userId });
    return;
  }

  async createInfrastructureSshKey(input: Omit<import('./database.js').InfrastructureSshKey, 'id' | 'createdAt'>): Promise<import('./database.js').InfrastructureSshKey> {
    const key = { ...input, id: newId('sshkey'), createdAt: isoNow() };
    await this.collection('infrastructureSshKeys').insertOne({ _id: key.id, ...key });
    return key;
  }

  async listInfrastructureSshKeys(workspaceId: string): Promise<import('./database.js').InfrastructureSshKey[]> {
    const rows = await this.collection('infrastructureSshKeys').find({ workspaceId }).sort({ createdAt: -1 }).toArray();
    return rows.map((row: any) => ({ id: row.id, workspaceId: row.workspaceId, name: row.name, publicKey: row.publicKey, fingerprint: row.fingerprint, createdAt: row.createdAt }));
  }

  async deleteInfrastructureSshKey(workspaceId: string, id: string): Promise<boolean> {
    const result = await this.collection('infrastructureSshKeys').deleteOne({ _id: id, workspaceId });
    return result.deletedCount === 1;
  }

  async createInfrastructureResource(input: Omit<import('./database.js').InfrastructureResource, 'id' | 'createdAt' | 'updatedAt'>): Promise<import('./database.js').InfrastructureResource> {
    const now = isoNow();
    const resource = { ...input, id: newId('infra'), createdAt: now, updatedAt: now };
    await this.collection('infrastructureResources').insertOne({ _id: resource.id, ...resource });
    return resource;
  }

  async listInfrastructureResources(workspaceId: string, kind?: import('./database.js').InfrastructureResourceKind): Promise<import('./database.js').InfrastructureResource[]> {
    const query = kind ? { workspaceId, kind } : { workspaceId };
    const rows = await this.collection('infrastructureResources').find(query).sort({ createdAt: -1 }).toArray();
    return rows.map((row: any) => this.mapInfrastructureResource(row));
  }

  async deleteInfrastructureResource(workspaceId: string, id: string): Promise<boolean> {
    const result = await this.collection('infrastructureResources').deleteOne({ _id: id, workspaceId });
    return result.deletedCount === 1;
  }

  async updateInfrastructureResourceStatus(workspaceId: string, id: string, status: import('./database.js').InfrastructureResourceStatus): Promise<import('./database.js').InfrastructureResource | undefined> {
    const updatedAt = isoNow();
    await this.collection('infrastructureResources').updateOne(
      { _id: id, workspaceId },
      { $set: { status, updatedAt } },
    );
    return this.getInfrastructureResource(workspaceId, id);
  }

  async getInfrastructureResource(workspaceId: string, id: string): Promise<import('./database.js').InfrastructureResource | undefined> {
    const row = await this.collection('infrastructureResources').findOne({ _id: id, workspaceId });
    return row ? this.mapInfrastructureResource(row) : undefined;
  }

  private mapInfrastructureResource(row: any): import('./database.js').InfrastructureResource {
    return { id: row.id ?? row._id, workspaceId: row.workspaceId, kind: row.kind, name: row.name, status: row.status, provider: row.provider, region: row.region ?? null, legacyResourceId: row.legacyResourceId ?? null, cpu: row.cpu ?? null, memoryMb: row.memoryMb ?? null, diskGb: row.diskGb ?? null, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }

  async createInfrastructureTenantMapping(mapping: import('./database.js').InfrastructureTenantMapping): Promise<void> {
    const collection = this.collection('infrastructureTenantMappings');
    const existing = await collection.findOne({ legacyUserId: mapping.legacyUserId });
    if (existing) {
      if (existing.legacyOrganizationId !== mapping.legacyOrganizationId ||
          existing.deplogramUserId !== mapping.deplogramUserId || existing.workspaceId !== mapping.workspaceId) {
        throw new Error('Legacy infrastructure identity is already mapped to a different Deplogram tenant.');
      }
      return;
    }
    await collection.insertOne({ _id: mapping.legacyUserId, ...mapping });
    return;
  }

  async getInfrastructureTenantMapping(legacyUserId: string): Promise<import('./database.js').InfrastructureTenantMapping | undefined> {
    const row = await this.collection('infrastructureTenantMappings').findOne({ legacyUserId });
    if (!row) return undefined;
    return {
      legacyUserId: row.legacyUserId,
      legacyOrganizationId: row.legacyOrganizationId ?? null,
      deplogramUserId: row.deplogramUserId,
      workspaceId: row.workspaceId,
      mappedAt: row.mappedAt,
    };
  }

  async getInfrastructureTenantMappingByLegacyOrganizationId(legacyOrganizationId: string): Promise<import('./database.js').InfrastructureTenantMapping | undefined> {
    const row = await this.collection('infrastructureTenantMappings').findOne({ legacyOrganizationId });
    if (!row) return undefined;
    return {
      legacyUserId: row.legacyUserId,
      legacyOrganizationId: row.legacyOrganizationId ?? null,
      deplogramUserId: row.deplogramUserId,
      workspaceId: row.workspaceId,
      mappedAt: row.mappedAt,
    };
  }

  async createInfrastructureOrganizationMapping(mapping: import('./database.js').InfrastructureOrganizationMapping): Promise<void> {
    const collection = this.collection('infrastructureOrganizationMappings');
    const existing = await collection.findOne({ legacyOrganizationId: mapping.legacyOrganizationId });
    if (existing) {
      if (existing.workspaceId !== mapping.workspaceId) throw new Error('Legacy infrastructure organization is already mapped to another Deplogram workspace.');
      return;
    }
    try {
      await collection.insertOne({ _id: mapping.legacyOrganizationId, ...mapping });
    } catch (error) {
      const raced = await collection.findOne({ legacyOrganizationId: mapping.legacyOrganizationId });
      if (raced?.workspaceId === mapping.workspaceId) return;
      throw error;
    }
    return;
  }

  async getInfrastructureOrganizationMapping(legacyOrganizationId: string): Promise<import('./database.js').InfrastructureOrganizationMapping | undefined> {
    const row = await this.collection('infrastructureOrganizationMappings').findOne({ legacyOrganizationId });
    return row ? { legacyOrganizationId: row.legacyOrganizationId, workspaceId: row.workspaceId, mappedAt: row.mappedAt } : undefined;
  }

  async getInfrastructureOrganizationMappingByWorkspaceId(workspaceId: string): Promise<import('./database.js').InfrastructureOrganizationMapping | undefined> {
    const row = await this.collection('infrastructureOrganizationMappings').findOne({ workspaceId });
    return row ? { legacyOrganizationId: row.legacyOrganizationId, workspaceId: row.workspaceId, mappedAt: row.mappedAt } : undefined;
  }

  async getConnection(userId: string): Promise<GitConnection> {
    const doc = await this.collection('gitConnections').findOne({ userId });
    if (!doc) return { provider: 'github', connected: false, account: null };
    return { provider: 'github', connected: doc.connected, account: doc.account };
  }

  async getRepositories(userId: string, q?: string): Promise<GitRepository[]> {
    const filter: Record<string, unknown> = { userId };
    if (q) filter.fullName = { $regex: q, $options: 'i' };
    const docs = await this.collection('repositories').find(filter).toArray();
    return docs.map((d: any) => ({ id: d.id, fullName: d.fullName, private: d.private, defaultBranch: d.defaultBranch, updatedAt: d.updatedAt, projectId: d.projectId }));
  }

  async getBranches(repositoryId: string): Promise<GitBranch[]> {
    const docs = await this.collection('branches').find({ repositoryId }).toArray();
    return docs.map((d: any) => ({ name: d.name, commit: d.commit }));
  }

  async detect(repositoryId: string, branch: string): Promise<GitDetection> {
    return { runtime: null, evidence: null, buildCommand: null, startCommand: null, port: null, envExample: [] };
  }

  async connectGit(userId: string): Promise<{ url: string }> {
    const clientId = process.env.GITHUB_CLIENT_ID;
    if (!clientId) throw new Error('GitHub OAuth is not configured: set GITHUB_CLIENT_ID');
    const redirectUri = `${process.env.FRONTEND_ORIGIN ?? 'http://localhost:3000'}/v1/git/callback`;
    return { url: `https://github.com/login/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=repo&state=${userId}` };
  }

  async disconnectGit(userId: string): Promise<void> {
    await this.collection('gitConnections').deleteOne({ userId });
    return;
  }

  async getGitInstallations(userId: string): Promise<{
    id: number;
    account: string;
    type: 'user' | 'organization';
    repositorySelection: 'all' | 'selected';
    repositories: number;
    installedAt: string;
    settingsUrl: string;
  }[]> {
    return [];
  }

  async githubAuthCallback(code: string, state: string): Promise<{ userId: string; account: string }> {
    const clientId = process.env.GITHUB_CLIENT_ID;
    const clientSecret = process.env.GITHUB_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new Error('GitHub OAuth is not configured: set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET');
    }
    if (!code) throw new Error('GitHub OAuth callback is missing the authorization code');
    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
    });
    const json: any = await res.json().catch(() => ({}));
    const accessToken: string | null = json.access_token ?? null;
    if (!accessToken) {
      throw new Error(`GitHub authorization failed: ${json.error_description ?? json.error ?? 'no access token returned'}`);
    }
    const userId = state;
    if (!userId) throw new Error('GitHub OAuth callback is missing the state (user id)');
    const account = await this.fetchGitHubAccount(accessToken);
    await this.collection('gitConnections').updateOne(
      { userId },
      { $set: { connected: true, account, accessToken }, $setOnInsert: { _id: newId('gitconn'), userId } },
      { upsert: true },
    );
    await this.syncGitHubRepositories(userId, accessToken);
    return { userId, account };
  }

  private async fetchGitHubAccount(accessToken: string): Promise<string> {
    const res = await fetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'deplogram-backend' },
    });
    if (!res.ok) throw new Error('Failed to fetch GitHub account');
    const json: any = await res.json();
    if (typeof json.login === 'string') return json.login;
    throw new Error('GitHub account login not found');
  }

  private async syncGitHubRepositories(userId: string, accessToken: string): Promise<void> {
    let repos: Array<{ id: number; full_name: string; private: boolean; default_branch: string; updated_at: string }> = [];
    try {
      let page = 1;
      while (true) {
        const res = await fetch(`https://api.github.com/user/repos?per_page=100&page=${page}&sort=updated`, {
          headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'deplogram-backend', Accept: 'application/vnd.github+json' },
        });
        if (!res.ok) break;
        const pageRepos = await res.json();
        if (!Array.isArray(pageRepos) || pageRepos.length === 0) break;
        repos = repos.concat(pageRepos);
        page += 1;
        if (pageRepos.length < 100) break;
      }
    } catch {
      return;
    }

    const existing = await this.collection('repositories').find({ userId }).toArray();
    const existingIds = existing.map((d: any) => d.id);
    await this.collection('branches').deleteMany({ repositoryId: { $in: existingIds } });
    await this.collection('repositories').deleteMany({ userId });

    for (const repo of repos) {
      const repoId = `repo_${repo.id}`;
      await this.collection('repositories').insertOne({
        _id: repoId,
        id: repoId,
        userId,
        fullName: repo.full_name,
        private: Boolean(repo.private),
        defaultBranch: repo.default_branch,
        updatedAt: repo.updated_at,
        projectId: null,
      } as any);
      await this.syncGitHubBranches(repoId, accessToken, repo.full_name);
    }
  }

  private async syncGitHubBranches(repoId: string, accessToken: string, fullName: string): Promise<void> {
    const [owner, name] = fullName.split('/');
    try {
      const res = await fetch(`https://api.github.com/repos/${owner}/${name}/branches?per_page=100`, {
        headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'deplogram-backend', Accept: 'application/vnd.github+json' },
      });
      if (!res.ok) return;
      const branches = await res.json();
      if (!Array.isArray(branches)) return;
      for (const b of branches) {
        await this.collection('branches').insertOne({
          _id: newId('branch'),
          repositoryId: repoId,
          name: b.name,
          commit: { sha: b.commit?.sha ?? '', message: b.commit?.message ?? '' },
        } as any);
      }
    } catch {
      return;
    }
  }

  async listPads(userId: string): Promise<CodePadSummary[]> {
    const docs = await this.collection('pads').find({ userId }).toArray();
    return docs.map((d: any) => ({ id: d.id, name: d.name, runtime: d.runtime, fileCount: d.files.length, paths: d.files.map((f: any) => f.path), updatedAt: d.updatedAt, projectId: d.projectId }));
  }

  async getPad(id: string): Promise<CodePad | undefined> {
    const doc = await this.collection('pads').findOne({ id });
    if (!doc) return undefined;
    return { id: doc.id, userId: doc.userId, name: doc.name, runtime: doc.runtime, entry: doc.entry, projectId: doc.projectId, updatedAt: doc.updatedAt, files: doc.files };
  }

  async createPad(userId: string, name: string, template: 'static' | 'node' | 'python'): Promise<CodePad> {
    const id = newId('pad');
    const now = isoNow();
    const pad: PadDoc = {
      _id: id,
      id,
      userId,
      name,
      runtime: template,
      entry: 'index.html',
      projectId: null,
      updatedAt: now,
      files: [{ path: 'index.html', content: '<h1>Hello</h1>', updatedAt: now }],
    };
    await this.collection('pads').insertOne(pad);
    return { id: pad.id, userId: pad.userId, name: pad.name, runtime: pad.runtime, entry: pad.entry, projectId: pad.projectId, updatedAt: pad.updatedAt, files: pad.files };
  }

  async updatePad(id: string, name: string): Promise<CodePad | undefined> {
    await this.collection('pads').updateOne({ id }, { $set: { name, updatedAt: isoNow() } });
    const doc = await this.collection('pads').findOne({ id });
    if (!doc) return undefined;
    return { id: doc.id, userId: doc.userId, name: doc.name, runtime: doc.runtime, entry: doc.entry, projectId: doc.projectId, updatedAt: doc.updatedAt, files: doc.files };
  }

  async deletePad(id: string): Promise<boolean> {
    const res = await this.collection('pads').deleteOne({ id });
    return res.deletedCount > 0;
  }

  async savePadFile(id: string, path: string, content: string): Promise<CodePadFile | undefined> {
    const pad = await this.collection('pads').findOne({ id });
    if (!pad) return undefined;
    const files = pad.files.map((f: any) => (f.path === path ? { path, content, updatedAt: isoNow() } : f));
    if (!files.some((f: any) => f.path === path)) files.push({ path, content, updatedAt: isoNow() });
    await this.collection('pads').updateOne({ id }, { $set: { files, updatedAt: isoNow() } });
    return { path, content, updatedAt: isoNow() };
  }

  async renamePadFile(id: string, from: string, to: string): Promise<CodePad | 'exists' | undefined> {
    const pad = await this.collection('pads').findOne({ id });
    if (!pad) return undefined;
    if (pad.files.some((f: any) => f.path === to)) return 'exists';
    const files = pad.files.map((f: any) => (f.path === from ? { ...f, path: to } : f));
    await this.collection('pads').updateOne({ id }, { $set: { files, updatedAt: isoNow() } });
    const updated = await this.collection('pads').findOne({ id });
    if (!updated) return undefined;
    return { id: updated.id, userId: updated.userId, name: updated.name, runtime: updated.runtime, entry: updated.entry, projectId: updated.projectId, updatedAt: updated.updatedAt, files: updated.files };
  }

  async deletePadFile(id: string, path: string): Promise<CodePad | undefined> {
    const pad = await this.collection('pads').findOne({ id });
    if (!pad) return undefined;
    const files = pad.files.filter((f: any) => f.path !== path);
    await this.collection('pads').updateOne({ id }, { $set: { files, updatedAt: isoNow() } });
    const updated = await this.collection('pads').findOne({ id });
    if (!updated) return undefined;
    return { id: updated.id, userId: updated.userId, name: updated.name, runtime: updated.runtime, entry: updated.entry, projectId: updated.projectId, updatedAt: updated.updatedAt, files: updated.files };
  }

  async startPadRun(id: string): Promise<string | undefined> {
    const pad = await this.collection('pads').findOne({ id });
    if (!pad) return undefined;

    const runId = newId('run');
    const now = isoNow();
    const run: RunDoc = {
      _id: runId,
      id: runId,
      padId: id,
      status: 'running',
      exitCode: null,
      lines: [],
      n: 0,
      startedAt: now,
      finishedAt: null,
    };
    await this.collection('runs').insertOne(run);

    // ── Execute the pad's code ────────────────────────────────────────────
    const padDir = `/tmp/deplogram-pads/${id}`;
    mkdirSync(padDir, { recursive: true });

    // Write all saved files to disk.
    for (const file of pad.files ?? []) {
      writeFileSync(join(padDir, file.path), file.content);
    }

    // Determine the start command based on runtime + entry file.
    const entry = pad.entry ?? 'index.js';
    let cmd: string;

    if (pad.runtime === 'node') {
      // If there's a package.json, install deps first and detect ESM vs CJS.
      const pkgPath = join(padDir, 'package.json');
      let hasPackageJson = false;
      let isESM = false;
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
        hasPackageJson = true;
        isESM = pkg.type === 'module';
      } catch {
        // No package.json → plain CommonJS script.
      }

      const steps: string[] = [];
      if (hasPackageJson) steps.push('npm install');
      steps.push(isESM ? `node ${entry}` : `node ${entry}`);
      cmd = steps.join(' && ');
    } else if (pad.runtime === 'python') {
      cmd = `python3 ${entry}`;
    } else {
      // Static sites have nothing to run.
      await this.collection('runs').updateOne(
        { id: runId },
        { $set: { status: 'done', exitCode: 0, finishedAt: isoNow() } },
      );
      return runId;
    }

    const child = spawn('bash', ['-c', cmd], {
      cwd: padDir,
      env: { ...process.env, PORT: '3000' },
    });

    child.stdout.on('data', (data: Buffer) => {
      const text = data.toString();
      const lines = text.split('\n').filter((l) => l.length > 0);
      const updates = lines.map((l) => ({
        n: ++run.n,
        at: isoNow(),
        text: l + '\n',
        stream: 'stdout' as const,
      }));
      run.lines.push(...updates);
      this.collection('runs').updateOne({ id: runId }, { $set: { lines: run.lines } });
    });

    child.stderr.on('data', (data: Buffer) => {
      const text = data.toString();
      const lines = text.split('\n').filter((l) => l.length > 0);
      const updates = lines.map((l) => ({
        n: ++run.n,
        at: isoNow(),
        text: l + '\n',
        stream: 'stderr' as const,
      }));
      run.lines.push(...updates);
      this.collection('runs').updateOne({ id: runId }, { $set: { lines: run.lines } });
    });

    child.on('exit', (code: number | null) => {
      run.status = code === 0 ? 'done' : 'error';
      run.exitCode = code ?? null;
      run.finishedAt = isoNow();
      this.collection('runs').updateOne(
        { id: runId },
        { $set: { status: run.status, exitCode: run.exitCode, finishedAt: run.finishedAt } },
      );
    });

    return runId;
  }

  async getRunLogs(
    id: string,
    after: number,
  ): Promise<{ lines: CodePadRunLogLine[]; done: boolean; exitCode: number | null } | undefined> {
    const run = await this.collection('runs').findOne({ id });
    if (!run) return undefined;
    const lines = run.lines.filter((l: CodePadRunLogLine) => l.n > after);
    return {
      lines,
      done: run.status === 'done' || run.status === 'error',
      exitCode: run.exitCode,
    };
  }

  async ownsRun(userId: string, runId: string): Promise<boolean> {
    const run = await this.collection('runs').findOne({ id: runId });
    if (!run) return false;
    const pad = await this.collection('pads').findOne({ id: run.padId });
    if (!pad) return false;
    return pad.userId === userId;
  }

  async deployPad(
    id: string,
  ): Promise<DeployPadResult | undefined> {
    const pad = await this.collection('pads').findOne({ id });
    if (!pad) return undefined;

    const workspaceId = (await this.currentWorkspace(pad.userId)).id;
    const now = isoNow();

    const runtimeConfig = pad.runtime === 'node'
      ? { buildCommand: null, startCommand: 'node index.js', port: 3000, rootDirectory: null }
      : pad.runtime === 'python'
        ? { buildCommand: null, startCommand: 'python index.py', port: 8000, rootDirectory: null }
        : { buildCommand: null, startCommand: null, port: null, rootDirectory: null };

    const projectId = newId('project');
    const project = await this.createProject(pad.userId, {
      name: pad.name,
      repositoryId: `pad_${pad.id}`,
      branch: 'main',
      runtime: pad.runtime,
      config: runtimeConfig,
      env: [],
      target: null,
    }, projectId);

    const deploymentId = newId('deploy');
    const deployment = await this.createDeployment(projectId, {
      trigger: 'manual',
      commitSha: 'pad-' + pad.id,
      commitMessage: `Deploy ${pad.name} from CodePad`,
      author: { name: 'CodePad', avatarUrl: null },
      createdAt: now,
    }, deploymentId);

    return {
      project: {
        id: project.id,
        name: project.name,
        runtime: project.runtime,
        state: project.state,
        url: project.url,
        repository: project.repository,
        branch: project.branch,
        target: project.target ?? null,
        updatedAt: project.updatedAt,
        latest: null,
        recent: [],
      },
      deployment,
    };
  }

  async getStorageList(
    path: string,
  ): Promise<{ path: string; items: StorageItem[]; public: boolean; publicFrom: string | null } | undefined> {
    return undefined;
  }

  async searchStorage(q: string): Promise<StorageItem[]> {
    return [];
  }

  async getStorageFolders(): Promise<string[]> {
    return [];
  }

  async createStorageFolder(
    path: string,
  ): Promise<StorageItem | 'exists' | 'no-parent'> {
    return { kind: 'folder', name: path.split('/').pop() ?? path, path, size: 0, contentType: null, items: 0, createdAt: isoNow(), updatedAt: isoNow(), thumbnailUrl: null, public: false, publicUrl: null };
  }

  async completeStorageUpload(
    token: string,
    bytes: ArrayBuffer | null,
  ): Promise<StorageItem | undefined> {
    return undefined;
  }

  async createStorageUpload(
    path: string,
    size: number,
    contentType: string,
  ): Promise<{ uploadUrl: string } | undefined> {
    return undefined;
  }

  async renameStorageItem(
    path: string,
    name: string,
    makePublic?: boolean,
  ): Promise<StorageItem | null | 'exists' | 'missing'> {
    return null;
  }

  async moveStorageItems(paths: string[], to: string): Promise<number | 'bad-target'> {
    return 0;
  }

  async deleteStorageItems(paths: string[]): Promise<{ deleted: number; freed: number }> {
    return { deleted: 0, freed: 0 };
  }

  async previewStorage(
    path: string,
  ): Promise<{ url: string | null; text: string | null; truncated: boolean } | undefined> {
    return undefined;
  }

  async createStorageLink(
    path: string,
    expiresIn: '1h' | '1d' | '7d',
  ): Promise<{ url: string; expiresAt: string } | undefined> {
    return undefined;
  }

  async downloadStorage(
    path: string,
  ): Promise<{ bytes: Buffer | null; contentType: string | null; name: string | null } | undefined> {
    return undefined;
  }

  async getStorageUsage(workspaceId: string): Promise<number> {
    const prefix = `${workspaceId}/`;
    const result = await this.collection('storage').aggregate([
      { $match: { path: { $regex: `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } } },
      { $group: { _id: null, total: { $sum: '$size' } } },
    ]).toArray();
    return result.length > 0 ? result[0].total : 0;
  }

  async getWebhookEndpoint(workspaceId: string): Promise<WebhookEndpoint | null> {
    return null;
  }

  async rotateWebhookEndpoint(workspaceId: string): Promise<WebhookEndpoint> {
    const url = `https://deplogram.app/v1/webhooks/${newId('wh')}`;
    return { url, createdAt: isoNow() };
  }

  async listWebhookRequests(workspaceId: string): Promise<WebhookRequest[]> {
    return [];
  }

  async clearWebhookRequests(workspaceId: string): Promise<void> {
    return;
  }

  async captureWebhookRequest(
    workspaceId: string,
    request: Omit<WebhookRequest, 'id' | 'receivedAt'>,
  ): Promise<WebhookRequest> {
    const id = newId('whreq');
    const receivedAt = isoNow();
    const doc: WebhookRequestDoc = {
      _id: id,
      id,
      method: request.method,
      path: request.path,
      query: request.query,
      headers: request.headers,
      body: request.body,
      contentType: request.contentType,
      size: request.size,
      ip: request.ip,
      receivedAt,
    };
    await this.collection('webhookRequests').insertOne(doc as any);
    return { id, method: request.method, path: request.path, query: request.query, headers: request.headers, body: request.body, contentType: request.contentType, size: request.size, ip: request.ip, receivedAt };
  }

  async getWebhookRequest(id: string): Promise<WebhookRequest | undefined> {
    return undefined;
  }

  async listApiKeys(userId: string): Promise<ApiKey[]> {
    const docs = await this.collection('apiKeys').find({ createdBy: userId }).toArray();
    return docs.map((d: any) => ({ id: d.id, name: d.name, prefix: d.prefix, mode: d.mode, access: d.access, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt, createdBy: d.createdBy }));
  }

  async createApiKey(userId: string, input: NewApiKey): Promise<CreatedApiKey> {
    const id = newId('apikey');
    const prefix = 'dpk_live_' + Math.random().toString(36).slice(2, 10);
    const secret = prefix + '_' + Math.random().toString(36).slice(2, 20);
    const now = isoNow();
    const doc: ApiKeyDoc = {
      _id: id,
      id,
      name: input.name,
      prefix,
      mode: input.mode,
      access: input.access,
      createdAt: now,
      lastUsedAt: null,
      createdBy: userId,
      secret,
    };
    await this.collection('apiKeys').insertOne(doc);
    return { id, name: input.name, prefix, mode: input.mode, access: input.access, createdAt: now, lastUsedAt: null, createdBy: userId, secret };
  }

  async revokeApiKey(id: string): Promise<boolean> {
    const res = await this.collection('apiKeys').deleteOne({ id });
    return res.deletedCount > 0;
  }

  async getApiUsage(): Promise<ApiUsage> {
    return { period: { start: isoNow(), end: isoNow() }, apis: [] };
  }

  async listApiRequests(api?: ApiId): Promise<ApiRequest[]> {
    const filter: Record<string, unknown> = {};
    if (api) filter.api = api;
    const docs = await this.collection('apiRequests').find(filter).sort({ at: -1 }).limit(100).toArray();
    return docs.map((d: any) => ({ id: d.id, api: d.api, method: d.method, path: d.path, status: d.status, durationMs: d.durationMs, keyPrefix: d.keyPrefix, mode: d.mode, at: d.at }));
  }

  async tryApi(
    request: { method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> },
  ): Promise<{ status: number; durationMs: number; body: unknown }> {
    return { status: 200, durationMs: 0, body: { ok: true } };
  }
}
