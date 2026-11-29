/**
 * MongoDB implementation of the `Database` abstraction.
 *
 * Used when `MONGODB_URI` is set. Each entity type is stored in its own
 * collection. Sessions are JWTs stored as server-side session rows
 * (revocable, listed per user). Falls back gracefully if Mongo is unreachable
 * — DatabaseService catches the connect error and uses InMemoryDatabase.
 */
import { Injectable, Logger } from '@nestjs/common';
import { MongoClient, type Db } from 'mongodb';
import * as bcrypt from 'bcryptjs';
import jwt, { type JwtPayload } from 'jsonwebtoken';

import { Database, type AuthResult, type SessionInfo } from './database.js';
import type { CodePad, CodePadFile, CodePadSummary } from './database.js';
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
  return process.env.JWT_SECRET ?? 'deplogram-dev-secret-do-not-use-in-production';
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

  // in-memory fallback state used when Mongo is unreachable
  private users = new Map<string, UserDoc>();
  private sessions = new Map<string, SessionDoc>();
  private workspaces = new Map<string, WorkspaceDoc>();
  private workspaceOfUser = new Map<string, string>();
  private workspaceOwner = new Map<string, string>();
  private projects = new Map<string, ProjectDoc>();
  private projectWorkspace = new Map<string, string>();
  private deployments = new Map<string, DeploymentDoc>();
  private repositories = new Map<string, GitRepositoryDoc>();
  private branches = new Map<string, GitBranchDoc[]>();
  private activity = new Map<string, ActivityDoc>();
  private activityOrder: ActivityDoc[] = [];
  private requests: RequestDoc[] = [];
  private preferences = new Map<string, PreferenceDoc>();
  private storage = new Map<string, StorageDoc>();
  private pads = new Map<string, PadDoc>();
  private apiKeys: ApiKeyDoc[] = [];
  private apiRequests: ApiRequestDoc[] = [];
  private webhookRequests: WebhookRequestDoc[] = [];
  private webhookSeq = 0;

  twoFactorEnabled = false;
  twoFactorEnabledAt: string | null = null;
  recoveryCodes: string[] = [];
  passwordChangedAt: string | null = null;

  notificationSettings: { email: string; events: Record<string, boolean>; digest: 'off' | 'weekly' } = {
    email: '',
    events: {
      deploy_failed: true,
      service_crashed: true,
      deploy_succeeded: false,
      limit_near: true,
      limit_reached: true,
      new_sign_in: true,
      api_keys: true,
      product_updates: false,
      tips: false,
    },
    digest: 'weekly',
  };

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
    this.connected = true;
    this.logger.log('Connected to MongoDB');
  }

  private useMongo(): boolean {
    return this.connected && this.db !== null;
  }

  // ── helpers ──────────────────────────────────────────────────────────────────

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

    if (this.useMongo()) {
      await this.collection('sessions').insertOne(session);
      await this.collection('sessions').updateMany(
        { userId, _id: { $ne: jti } },
        { $set: { current: false } }
      );
    } else {
      for (const s of this.sessions.values()) {
        if (s.userId === userId && s.current) s.current = false;
      }
      this.sessions.set(jti, session);
    }

    const viewer: Viewer = { id: userId, name, email, image };
    return { viewer, sessionToken: token };
  }

  private toViewer(doc: UserDoc | null): Viewer | null {
    if (!doc) return null;
    return { id: doc.id, name: doc.name, email: doc.email, image: doc.image };
  }

  // ── auth & users ─────────────────────────────────────────────────────────────

  async findUserByEmail(email: string): Promise<User | undefined> {
    const needle = email.toLowerCase();
    if (this.useMongo()) {
      const doc = await this.collection('users').findOne({ email: needle });
      if (!doc) return undefined;
      const { passwordHash, ...rest } = doc;
      return rest as unknown as User;
    }
    for (const u of this.users.values()) {
      if (u.email === needle) {
        const { passwordHash, ...rest } = u;
        return rest as unknown as User;
      }
    }
    return undefined;
  }

  async getUser(id: string): Promise<User | undefined> {
    if (this.useMongo()) {
      const doc = await this.collection('users').findOne({ id });
      if (!doc) return undefined;
      const { passwordHash, ...rest } = doc;
      return rest as unknown as User;
    }
    const row = this.users.get(id);
    if (!row) return undefined;
    const { passwordHash, ...rest } = row;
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
    if (this.useMongo()) {
      await this.collection('users').insertOne(user);
    } else {
      this.users.set(id, user);
    }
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
    if (this.useMongo()) {
      await this.collection('users').insertOne(user);
    } else {
      this.users.set(id, user);
    }
    await this.ensurePersonalWorkspace(id, id, now);
    return { id, name: name.trim(), email: normalized, image };
  }

  private findUserRowByEmail(email: string): Promise<UserDoc | undefined> {
    const needle = email.toLowerCase();
    if (this.useMongo()) {
      return this.collection('users').findOne({ email: needle }) as unknown as Promise<UserDoc | undefined>;
    }
    for (const u of this.users.values()) {
      if (u.email === needle) return Promise.resolve(u);
    }
    return Promise.resolve(undefined);
  }

  async changePassword(userId: string, current: string, next: string): Promise<void> {
    if (this.useMongo()) {
      const doc = await this.collection('users').findOne({ id: userId });
      if (!doc || !(await bcrypt.compare(current, doc.passwordHash ?? ''))) {
        throw new Error('Current password is incorrect');
      }
      const passwordHash = await this.hashPassword(next);
      await this.collection('users').updateOne({ id: userId }, { $set: { passwordHash } });
      this.passwordChangedAt = new Date().toISOString();
      return;
    }
    const user = this.users.get(userId);
    if (!user || !(await this.verifyPassword(current, user.passwordHash))) {
      throw new Error('Current password is incorrect');
    }
    user.passwordHash = await this.hashPassword(next);
    this.passwordChangedAt = new Date().toISOString();
  }

  async deleteAccount(userId: string): Promise<void> {
    if (this.useMongo()) {
      const workspaceId = this.workspaceOfUser.get(userId);
      await this.collection('users').deleteOne({ id: userId });
      await this.collection('sessions').deleteMany({ userId });
      if (workspaceId) {
        await this.collection('workspaces').deleteOne({ id: workspaceId });
        await this.collection('projects').deleteMany({ workspaceId });
      }
      this.workspaceOfUser.delete(userId);
      if (workspaceId) this.workspaceOwner.delete(workspaceId);
      return;
    }
    this.users.delete(userId);
    const workspaceId = this.workspaceOfUser.get(userId);
    this.workspaceOfUser.delete(userId);
    if (workspaceId) {
      this.workspaceOwner.delete(workspaceId);
      this.workspaces.delete(workspaceId);
    }
    for (const [token, session] of this.sessions.entries()) {
      if (session.userId === userId) this.sessions.delete(token);
    }
    if (workspaceId) {
      for (const [pid, wid] of this.projectWorkspace.entries()) {
        if (wid === workspaceId) {
          this.projects.delete(pid);
          this.projectWorkspace.delete(pid);
        }
      }
    }
  }

  // ── preferences / account settings ───────────────────────────────────────────

  async preferencesOf(userId: string): Promise<AccountPreferences> {
    if (this.useMongo()) {
      let doc = await this.collection('preferences').findOne({ userId });
      if (!doc) {
        const prefs: AccountPreferences = { defaultRuntime: 'nextjs', deploymentEmails: true, productUpdates: true };
        await this.collection('preferences').insertOne({ _id: newId('pref'), userId, ...prefs } as any);
        return prefs;
      }
      return { defaultRuntime: doc.defaultRuntime, deploymentEmails: doc.deploymentEmails, productUpdates: doc.productUpdates };
    }
    let preferences = this.preferences.get(userId);
    if (!preferences) {
      preferences = { _id: newId('pref'), userId, defaultRuntime: 'nextjs', deploymentEmails: true, productUpdates: true } as any;
      this.preferences.set(userId, preferences as PreferenceDoc);
    }
    return preferences as AccountPreferences;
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
    if (this.useMongo()) {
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
    const userRow = this.users.get(userId);
    if (!userRow) throw new Error('Not signed in');
    userRow.name = settings.name;
    const preferences = await this.preferencesOf(userId);
    preferences.defaultRuntime = settings.preferences.defaultRuntime;
    preferences.deploymentEmails = settings.preferences.deploymentEmails;
    preferences.productUpdates = settings.preferences.productUpdates;
  }

  // ── security / two-factor / notifications ────────────────────────────────────

  async getSecurityOverview(userId: string): Promise<SecurityOverviewDto> {
    return {
      passwordChangedAt: this.passwordChangedAt,
      twoFactor: {
        enabled: this.twoFactorEnabled,
        enabledAt: this.twoFactorEnabledAt,
        recoveryCodesLeft: this.recoveryCodes.length,
      },
    };
  }

  async setupTwoFactor(userId: string): Promise<TwoFactorSetupDto> {
    const secret = Array.from({ length: 32 }, () =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Math.floor(Math.random() * 32)],
    ).join('');
    return {
      secret,
      otpauthUrl: `otpauth://totp/NairaCloud:${encodeURIComponent(userId)}?secret=${secret}`,
    };
  }

  async enableTwoFactor(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    if (!/^\d{6}$/.test(code)) throw new Error('Invalid code');
    this.twoFactorEnabled = true;
    this.twoFactorEnabledAt = new Date().toISOString();
    this.recoveryCodes = Array.from({ length: 10 }, () =>
      Array.from({ length: 8 }, () =>
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 36)],
      ).join(''),
    );
    return { recoveryCodes: [...this.recoveryCodes] };
  }

  async disableTwoFactor(userId: string, code: string): Promise<void> {
    if (!/^\d{6}$/.test(code)) throw new Error('Invalid code');
    this.twoFactorEnabled = false;
    this.twoFactorEnabledAt = null;
    this.recoveryCodes = [];
  }

  async newRecoveryCodes(userId: string): Promise<{ recoveryCodes: string[] }> {
    if (!this.twoFactorEnabled) throw new Error('Two-factor is not enabled');
    this.recoveryCodes = Array.from({ length: 10 }, () =>
      Array.from({ length: 8 }, () =>
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 36)],
      ).join(''),
    );
    return { recoveryCodes: [...this.recoveryCodes] };
  }

  async getNotificationSettings(userId: string): Promise<{ email: string; events: Record<string, boolean>; digest: 'off' | 'weekly' }> {
    return { ...this.notificationSettings };
  }

  async updateNotificationSettings(
    userId: string,
    update: { events?: Partial<Record<string, boolean>>; digest?: 'off' | 'weekly' },
  ): Promise<{ email: string; events: Record<string, boolean>; digest: 'off' | 'weekly' }> {
    if (update.events) {
      const merged: Record<string, boolean> = {};
      for (const k of Object.keys(this.notificationSettings.events)) {
        merged[k] = update.events![k] ?? this.notificationSettings.events[k];
      }
      this.notificationSettings.events = merged;
    }
    if (update.digest) this.notificationSettings.digest = update.digest;
    return { ...this.notificationSettings };
  }

  // ── sessions ─────────────────────────────────────────────────────────────────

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
    if (this.useMongo()) {
      await this.collection('sessions').insertOne(session);
      await this.collection('sessions').updateMany(
        { userId, _id: { $ne: jti } },
        { $set: { current: false } }
      );
    } else {
      for (const s of this.sessions.values()) {
        if (s.userId === userId && s.current) s.current = false;
      }
      this.sessions.set(jti, session);
    }
    return token;
  }

  async getSession(token: string): Promise<{ userId: string } | undefined> {
    const decoded = decodeSessionToken(token);
    if (!decoded) return undefined;
    if (this.useMongo()) {
      const doc = await this.collection('sessions').findOne({ id: decoded.jti, userId: decoded.userId, revokedAt: null });
      if (!doc) return undefined;
      return { userId: doc.userId };
    }
    const session = this.sessions.get(decoded.jti);
    if (!session || session.userId !== decoded.userId || session.revokedAt) return undefined;
    return { userId: session.userId };
  }

  async touchSession(token: string): Promise<void> {
    const decoded = decodeSessionToken(token);
    if (!decoded) return;
    const now = isoNow();
    if (this.useMongo()) {
      await this.collection('sessions').updateOne({ id: decoded.jti }, { $set: { lastActiveAt: now } });
      return;
    }
    const session = this.sessions.get(decoded.jti);
    if (session) session.lastActiveAt = now;
  }

  async getSessions(userId: string): Promise<SessionDto[]> {
    if (this.useMongo()) {
      const docs = await this.collection('sessions').find({ userId }).sort({ createdAt: -1 }).toArray();
      return docs.map((d: any) => ({ id: d.id, browser: d.browser, os: d.os, device: d.device, location: d.location, ip: d.ip, lastActiveAt: d.lastActiveAt, createdAt: d.createdAt, current: d.current }));
    }
    return Array.from(this.sessions.values())
      .filter(s => s.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(s => ({ id: s.id, browser: s.browser, os: s.os, device: s.device, location: s.location, ip: s.ip, lastActiveAt: s.lastActiveAt, createdAt: s.createdAt, current: s.current }));
  }

  async endSession(token: string): Promise<boolean> {
    const decoded = decodeSessionToken(token);
    if (!decoded) return false;
    if (this.useMongo()) {
      const res = await this.collection('sessions').updateOne({ id: decoded.jti }, { $set: { revokedAt: isoNow(), current: false } });
      return res.modifiedCount > 0;
    }
    const session = this.sessions.get(decoded.jti);
    if (!session) return false;
    session.revokedAt = isoNow();
    session.current = false;
    return true;
  }

  async endOtherSessions(currentSessionToken: string): Promise<void> {
    const decoded = decodeSessionToken(currentSessionToken);
    if (!decoded) return;
    if (this.useMongo()) {
      await this.collection('sessions').updateMany({ userId: decoded.userId, _id: { $ne: decoded.jti } }, { $set: { revokedAt: isoNow(), current: false } });
      return;
    }
    for (const s of this.sessions.values()) {
      if (s.userId === decoded.userId && s.id !== decoded.jti) {
        s.revokedAt = isoNow();
        s.current = false;
      }
    }
  }

  // ── workspaces ───────────────────────────────────────────────────────────────

  async currentWorkspace(userId: string): Promise<Workspace> {
    if (this.useMongo()) {
      const workspaceId = this.workspaceOfUser.get(userId);
      if (!workspaceId) throw new Error('No workspace');
      const doc = await this.collection('workspaces').findOne({ id: workspaceId });
      if (!doc) throw new Error('Workspace not found');
      return { id: doc.id, name: doc.name, kind: doc.kind, plan: doc.plan as any };
    }
    const workspaceId = this.workspaceOfUser.get(userId);
    if (!workspaceId) throw new Error('No workspace');
    const doc = this.workspaces.get(workspaceId);
    if (!doc) throw new Error('Workspace not found');
    return { id: doc.id, name: doc.name, kind: doc.kind, plan: doc.plan as any };
  }

  async getWorkspace(id: string): Promise<Workspace | undefined> {
    if (this.useMongo()) {
      const doc = await this.collection('workspaces').findOne({ id });
      if (!doc) return undefined;
      return { id: doc.id, name: doc.name, kind: doc.kind, plan: doc.plan as any };
    }
    const doc = this.workspaces.get(id);
    if (!doc) return undefined;
    return { id: doc.id, name: doc.name, kind: doc.kind, plan: doc.plan as any };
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
    if (this.useMongo()) {
      await this.collection('workspaces').insertOne(workspace);
    } else {
      this.workspaces.set(id, workspace);
    }
    this.workspaceOfUser.set(userId, id);
    this.workspaceOwner.set(id, ownerId);
  }

  // ── projects ─────────────────────────────────────────────────────────────────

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
    },
    id?: string,
  ): Promise<Project> {
    const projectId = id ?? newId('project');
    const workspaceId = this.projectWorkspace.get(projectId) ?? (await this.currentWorkspace(userId)).id;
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
    };
    if (this.useMongo()) {
      await this.collection('projects').insertOne(project);
    } else {
      this.projects.set(projectId, project);
    }
    this.projectWorkspace.set(projectId, workspaceId);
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
      workspaceId,
    };
  }

  async getProject(id: string): Promise<Project | undefined> {
    if (this.useMongo()) {
      const doc = await this.collection('projects').findOne({ id });
      if (!doc) return undefined;
      return this.docToProject(doc);
    }
    const doc = this.projects.get(id);
    if (!doc) return undefined;
    return this.docToProject(doc);
  }

  private docToProject(doc: ProjectDoc): Project {
    const workspaceId = doc.workspaceId;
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
      workspaceId,
    };
  }

  async listProjects(workspaceId: string): Promise<Project[]> {
    if (this.useMongo()) {
      const docs = await this.collection('projects').find({ workspaceId }).toArray();
      return docs.map((d: any) => this.docToProject(d));
    }
    return Array.from(this.projects.values())
      .filter(p => p.workspaceId === workspaceId)
      .map(p => this.docToProject(p));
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
      };
    },
  ): Promise<Project | undefined> {
    if (this.useMongo()) {
      const set: Record<string, unknown> = { updatedAt: isoNow() };
      if (update.name !== undefined) set.name = update.name;
      if (update.branch !== undefined) set.branch = update.branch;
      if (update.config) {
        if (update.config.buildCommand !== undefined) set['config.buildCommand'] = update.config.buildCommand;
        if (update.config.startCommand !== undefined) set['config.startCommand'] = update.config.startCommand;
        if (update.config.port !== undefined) set['config.port'] = update.config.port;
        if (update.config.rootDirectory !== undefined) set['config.rootDirectory'] = update.config.rootDirectory;
      }
      await this.collection('projects').updateOne({ id }, { $set: set });
      const doc = await this.collection('projects').findOne({ id });
      if (!doc) return undefined;
      return this.docToProject(doc);
    }
    const doc = this.projects.get(id);
    if (!doc) return undefined;
    if (update.name !== undefined) doc.name = update.name;
    if (update.branch !== undefined) doc.branch = update.branch;
    if (update.config) {
      if (update.config.buildCommand !== undefined) doc.config.buildCommand = update.config.buildCommand;
      if (update.config.startCommand !== undefined) doc.config.startCommand = update.config.startCommand;
      if (update.config.port !== undefined) doc.config.port = update.config.port;
      if (update.config.rootDirectory !== undefined) doc.config.rootDirectory = update.config.rootDirectory;
    }
    doc.updatedAt = isoNow();
    return this.docToProject(doc);
  }

  async deleteProject(id: string): Promise<void> {
    if (this.useMongo()) {
      await this.collection('projects').deleteOne({ id });
      await this.collection('deployments').deleteMany({ projectId: id });
      this.projectWorkspace.delete(id);
      return;
    }
    this.projects.delete(id);
    this.projectWorkspace.delete(id);
    for (const [did, dep] of this.deployments.entries()) {
      if (dep.projectId === id) this.deployments.delete(did);
    }
  }

  async getEnvVars(projectId: string): Promise<EnvVarRecord[]> {
    if (this.useMongo()) {
      const doc = await this.collection('projects').findOne({ id: projectId });
      if (!doc) return [];
      return doc.env.map((e: any) => ({ key: e.key, updatedAt: e.updatedAt }));
    }
    const doc = this.projects.get(projectId);
    if (!doc) return [];
    return doc.env.map(e => ({ key: e.key, updatedAt: e.updatedAt }));
  }

  async saveEnvVars(
    projectId: string,
    values: { key: string; value: string | null }[],
  ): Promise<EnvVarRecord[]> {
    const now = isoNow();
    if (this.useMongo()) {
      const env = values.map(v => ({ key: v.key, value: v.value, updatedAt: now }));
      await this.collection('projects').updateOne({ id: projectId }, { $set: { env, updatedAt: now } });
      return env.map(e => ({ key: e.key, updatedAt: e.updatedAt }));
    }
    const doc = this.projects.get(projectId);
    if (!doc) return [];
    doc.env = values.map(v => ({ key: v.key, value: v.value, updatedAt: now }));
    doc.updatedAt = now;
    return doc.env.map(e => ({ key: e.key, updatedAt: e.updatedAt }));
  }

  // ── deployments ──────────────────────────────────────────────────────────────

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
    if (this.useMongo()) {
      await this.collection('deployments').insertOne(deployment);
    } else {
      this.deployments.set(deploymentId, deployment);
    }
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
    if (this.useMongo()) {
      const doc = await this.collection('deployments').findOne({ id });
      if (!doc) return undefined;
      return this.docToDeployment(doc);
    }
    const doc = this.deployments.get(id);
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
    if (this.useMongo()) {
      const docs = await this.collection('deployments').find({ projectId }).sort({ createdAt: -1 }).toArray();
      return docs.map((d: any) => this.docToDeployment(d));
    }
    return Array.from(this.deployments.values())
      .filter(d => d.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((d: any) => this.docToDeployment(d));
  }

  async allDeployments(workspaceId: string): Promise<Deployment[]> {
    if (this.useMongo()) {
      const projectIds = Array.from(this.projectWorkspace.entries())
        .filter(([, wid]) => wid === workspaceId)
        .map(([pid]) => pid);
      const docs = await this.collection('deployments').find({ projectId: { $in: projectIds } }).sort({ createdAt: -1 }).toArray();
      return docs.map((d: any) => this.docToDeployment(d));
    }
    const projectIds = Array.from(this.projectWorkspace.entries())
      .filter(([, wid]) => wid === workspaceId)
      .map(([pid]) => pid);
    return Array.from(this.deployments.values())
      .filter(d => projectIds.includes(d.projectId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((d: any) => this.docToDeployment(d));
  }

  async latestDeployment(projectId: string): Promise<Deployment | undefined> {
    if (this.useMongo()) {
      const doc = await this.collection('deployments').findOne({ projectId }, { sort: { createdAt: -1 } });
      if (!doc) return undefined;
      return this.docToDeployment(doc);
    }
    const deployments = Array.from(this.deployments.values()).filter(d => d.projectId === projectId);
    if (deployments.length === 0) return undefined;
    deployments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return this.docToDeployment(deployments[0]);
  }

  async markLive(projectId: string, deploymentId: string): Promise<void> {
    if (this.useMongo()) {
      await this.collection('deployments').updateMany({ projectId }, { $set: { live: false } });
      await this.collection('deployments').updateOne({ id: deploymentId }, { $set: { live: true } });
      await this.collection('projects').updateOne({ id: projectId }, { $set: { liveDeploymentId: deploymentId } });
      return;
    }
    for (const d of this.deployments.values()) {
      if (d.projectId === projectId) d.live = false;
    }
    const dep = this.deployments.get(deploymentId);
    if (dep) dep.live = true;
    const project = this.projects.get(projectId);
    if (project) project.liveDeploymentId = deploymentId;
  }

  async rollbackTo(projectId: string, deploymentId: string): Promise<Deployment | undefined> {
    return this.markLive(projectId, deploymentId).then(() => this.getDeployment(deploymentId));
  }

  async finishDeployment(deploymentId: string, state: DeploymentState): Promise<void> {
    if (this.useMongo()) {
      await this.collection('deployments').updateOne({ id: deploymentId }, { $set: { state } });
      return;
    }
    const dep = this.deployments.get(deploymentId);
    if (dep) dep.state = state;
  }

  // ── logs ─────────────────────────────────────────────────────────────────────

  async appendBuildLog(
    deploymentId: string,
    entries: [BuildStepId, 'stdout' | 'stderr', string][],
  ): Promise<void> {
    if (this.useMongo()) {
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
    return;
  }

  async appendRuntimeLog(
    deploymentId: string,
    entries: [RuntimeLogLevel, RuntimeLogSource, string][],
  ): Promise<void> {
    return;
  }

  async getBuildLog(
    deploymentId: string,
    after: number,
  ): Promise<{ lines: BuildLogLine[]; end: number }> {
    if (this.useMongo()) {
      const doc = await this.collection('buildLogs').findOne({ deploymentId });
      const lines = doc ? doc.lines.filter((l: BuildLogLine) => l.n > after) : [];
      return { lines, end: doc ? doc.lines.length : 0 };
    }
    return { lines: [], end: 0 };
  }

  async getRuntimeLog(
    deploymentId: string,
    after: number,
  ): Promise<{ lines: RuntimeLogLine[]; end: number }> {
    return { lines: [], end: 0 };
  }

  // ── activity ─────────────────────────────────────────────────────────────────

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
    if (this.useMongo()) {
      await this.collection('activity').insertOne(doc);
      this.activityOrder.push(doc);
      if (this.activityOrder.length > MAX_ACTIVITY_LOG) this.activityOrder.shift();
    } else {
      this.activity.set(id, doc);
      this.activityOrder.push(doc);
      if (this.activityOrder.length > MAX_ACTIVITY_LOG) this.activityOrder.shift();
    }
  }

  async activityPage(
    afterCursor: string | null,
    limit: number,
    workspaceId?: string,
  ): Promise<ActivityPage> {
    let items: ActivityDoc[];
    if (this.useMongo()) {
      const filter: Record<string, unknown> = {};
      if (workspaceId) filter.workspaceId = workspaceId;
      const cursor = this.collection('activity').find(filter).sort({ at: -1 });
      if (afterCursor) {
        const ref = Array.from(this.activity.values()).find((a: ActivityDoc) => a.id === afterCursor);
        if (ref) cursor.filter({ at: { $lt: ref.at } });
      }
      items = await cursor.limit(limit).toArray();
    } else {
      items = this.activityOrder
        .filter(a => !workspaceId || a.workspaceId === workspaceId)
        .filter(a => !afterCursor || a.at < (this.activity.get(afterCursor)?.at ?? ''))
        .slice(0, limit);
    }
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

  // ── traffic / access log ─────────────────────────────────────────────────────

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
    if (this.useMongo()) {
      await this.collection('requests').insertOne(doc);
      const count = await this.collection('requests').countDocuments();
      if (count > MAX_REQUEST_LOG) {
        const oldest = await this.collection('requests').find().sort({ at: 1 }).limit(count - MAX_REQUEST_LOG).toArray();
        await this.collection('requests').deleteMany({ _id: { $in: oldest.map((d: any) => d._id) } });
      }
    } else {
      this.requests.push(doc);
      if (this.requests.length > MAX_REQUEST_LOG) this.requests.shift();
    }
  }

  async getRequests(): Promise<TrafficPoint[]> {
    if (this.useMongo()) {
      const docs = await this.collection('requests').find().sort({ at: -1 }).limit(1000).toArray();
      return docs.map((d: any) => ({ at: d.at, projectId: '', error: d.error, city: d.city, status: d.status, latencyMs: d.latencyMs, path: d.path }));
    }
    return this.requests.slice().reverse().slice(0, 1000).map((d: any) => ({ at: d.at, projectId: '', error: d.error, city: d.city, status: d.status, latencyMs: d.latencyMs, path: d.path }));
  }

  async requestsOfProject(projectId: string): Promise<TrafficPoint[]> {
    if (this.useMongo()) {
      const docs = await this.collection('requests').find({ deploymentId: projectId }).sort({ at: -1 }).limit(1000).toArray();
      return docs.map((d: any) => ({ at: d.at, projectId, error: d.error, city: d.city, status: d.status, latencyMs: d.latencyMs, path: d.path }));
    }
    return this.requests
      .filter(d => d.deploymentId === projectId)
      .slice()
      .reverse()
      .slice(0, 1000)
      .map((d: any) => ({ at: d.at, projectId, error: d.error, city: d.city, status: d.status, latencyMs: d.latencyMs, path: d.path }));
  }

  async getLiveDeployments(): Promise<Deployment[]> {
    if (this.useMongo()) {
      const docs = await this.collection('deployments').find({ live: true }).toArray();
      return docs.map((d: any) => this.docToDeployment(d));
    }
    return Array.from(this.deployments.values())
      .filter(d => d.live)
      .map((d: any) => this.docToDeployment(d));
  }

  // ── git ──────────────────────────────────────────────────────────────────────

  async getConnection(userId: string): Promise<GitConnection> {
    if (this.useMongo()) {
      const doc = await this.collection('gitConnections').findOne({ userId });
      if (!doc) return { provider: 'github', connected: false, account: null };
      return { provider: 'github', connected: doc.connected, account: doc.account };
    }
    return { provider: 'github', connected: false, account: null };
  }

  async getRepositories(userId: string, q?: string): Promise<GitRepository[]> {
    if (this.useMongo()) {
      const filter: Record<string, unknown> = { userId };
      if (q) filter.fullName = { $regex: q, $options: 'i' };
      const docs = await this.collection('repositories').find(filter).toArray();
      return docs.map((d: any) => ({ id: d.id, fullName: d.fullName, private: d.private, defaultBranch: d.defaultBranch, updatedAt: d.updatedAt, projectId: d.projectId }));
    }
    return Array.from(this.repositories.values())
      .filter(r => r.userId === userId && (!q || r.fullName.toLowerCase().includes(q.toLowerCase())))
      .map(r => ({ id: r.id, fullName: r.fullName, private: r.private, defaultBranch: r.defaultBranch, updatedAt: r.updatedAt, projectId: r.projectId }));
  }

  async getBranches(repositoryId: string): Promise<GitBranch[]> {
    if (this.useMongo()) {
      const docs = await this.collection('branches').find({ repositoryId }).toArray();
      return docs.map((d: any) => ({ name: d.name, commit: d.commit }));
    }
    const docs = this.branches.get(repositoryId) ?? [];
    return docs.map((d: any) => ({ name: d.name, commit: d.commit }));
  }

  async detect(repositoryId: string, branch: string): Promise<GitDetection> {
    return { runtime: null, evidence: null, buildCommand: null, startCommand: null, port: null, envExample: [] };
  }

  async connectGit(userId: string): Promise<{ url: string }> {
    return { url: `${process.env.FRONTEND_ORIGIN ?? 'http://localhost:3000'}/v1/git/callback` };
  }

  async disconnectGit(userId: string): Promise<void> {
    if (this.useMongo()) {
      await this.collection('gitConnections').deleteOne({ userId });
      return;
    }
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
    const userId = state || 'user_anonymous';
    const account = 'demo';
    if (this.useMongo()) {
      await this.collection('gitConnections').updateOne(
        { userId },
        { $set: { connected: true, account, accessToken: code }, $setOnInsert: { _id: newId('gitconn'), userId } },
        { upsert: true }
      );
    }
    const repoId = `repo_${userId}`;
    if (this.useMongo()) {
      const existing = await this.collection('repositories').findOne({ id: repoId });
      if (!existing) {
        await this.collection('repositories').insertOne({
          _id: repoId,
          id: repoId,
          userId,
          fullName: `${account}/demo-repo`,
          private: true,
          defaultBranch: 'main',
          updatedAt: isoNow(),
          projectId: null,
        } as any);
      }
    } else {
      if (!this.repositories.has(repoId)) {
        this.repositories.set(repoId, {
          _id: repoId,
          id: repoId,
          fullName: `${account}/demo-repo`,
          private: true,
          defaultBranch: 'main',
          updatedAt: isoNow(),
          projectId: null,
          userId,
        });
        const branches: GitBranchDoc[] = [
          { _id: newId('branch'), repositoryId: repoId, name: 'main', commit: { sha: 'a1b2c3d', message: 'Initial commit' } },
        ];
        this.branches.set(repoId, branches);
      }
    }
    return { userId, account };
  }

  // ── CodePad ──────────────────────────────────────────────────────────────────

  async listPads(userId: string): Promise<CodePadSummary[]> {
    if (this.useMongo()) {
      const docs = await this.collection('pads').find({ userId }).toArray();
      return docs.map((d: any) => ({ id: d.id, name: d.name, runtime: d.runtime, fileCount: d.files.length, paths: d.files.map((f: any) => f.path), updatedAt: d.updatedAt, projectId: d.projectId }));
    }
    return Array.from(this.pads.values())
      .filter(p => p.userId === userId)
      .map(p => ({ id: p.id, name: p.name, runtime: p.runtime, fileCount: p.files.length, paths: p.files.map(f => f.path), updatedAt: p.updatedAt, projectId: p.projectId }));
  }

  async getPad(id: string): Promise<CodePad | undefined> {
    if (this.useMongo()) {
      const doc = await this.collection('pads').findOne({ id });
      if (!doc) return undefined;
      return { id: doc.id, name: doc.name, runtime: doc.runtime, entry: doc.entry, projectId: doc.projectId, updatedAt: doc.updatedAt, files: doc.files };
    }
    const doc = this.pads.get(id);
    if (!doc) return undefined;
    return { id: doc.id, name: doc.name, runtime: doc.runtime, entry: doc.entry, projectId: doc.projectId, updatedAt: doc.updatedAt, files: doc.files };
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
    if (this.useMongo()) {
      await this.collection('pads').insertOne(pad);
    } else {
      this.pads.set(id, pad);
    }
    return { id: pad.id, name: pad.name, runtime: pad.runtime, entry: pad.entry, projectId: pad.projectId, updatedAt: pad.updatedAt, files: pad.files };
  }

  async updatePad(id: string, name: string): Promise<CodePad | undefined> {
    if (this.useMongo()) {
      await this.collection('pads').updateOne({ id }, { $set: { name, updatedAt: isoNow() } });
      const doc = await this.collection('pads').findOne({ id });
      if (!doc) return undefined;
      return { id: doc.id, name: doc.name, runtime: doc.runtime, entry: doc.entry, projectId: doc.projectId, updatedAt: doc.updatedAt, files: doc.files };
    }
    const doc = this.pads.get(id);
    if (!doc) return undefined;
    doc.name = name;
    doc.updatedAt = isoNow();
    return { id: doc.id, name: doc.name, runtime: doc.runtime, entry: doc.entry, projectId: doc.projectId, updatedAt: doc.updatedAt, files: doc.files };
  }

  async deletePad(id: string): Promise<boolean> {
    if (this.useMongo()) {
      const res = await this.collection('pads').deleteOne({ id });
      return res.deletedCount > 0;
    }
    return this.pads.delete(id);
  }

  async savePadFile(id: string, path: string, content: string): Promise<CodePadFile | undefined> {
    if (this.useMongo()) {
      const pad = await this.collection('pads').findOne({ id });
      if (!pad) return undefined;
      const files = pad.files.map((f: any) => (f.path === path ? { path, content, updatedAt: isoNow() } : f));
      if (!files.some((f: any) => f.path === path)) files.push({ path, content, updatedAt: isoNow() });
      await this.collection('pads').updateOne({ id }, { $set: { files, updatedAt: isoNow() } });
      return { path, content, updatedAt: isoNow() };
    }
    const pad = this.pads.get(id);
    if (!pad) return undefined;
    const existing = pad.files.find(f => f.path === path);
    if (existing) {
      existing.content = content;
      existing.updatedAt = isoNow();
    } else {
      pad.files.push({ path, content, updatedAt: isoNow() });
    }
    pad.updatedAt = isoNow();
    return { path, content, updatedAt: pad.updatedAt };
  }

  async renamePadFile(id: string, from: string, to: string): Promise<CodePad | 'exists' | undefined> {
    if (this.useMongo()) {
      const pad = await this.collection('pads').findOne({ id });
      if (!pad) return undefined;
      if (pad.files.some((f: any) => f.path === to)) return 'exists';
      const files = pad.files.map((f: any) => (f.path === from ? { ...f, path: to } : f));
      await this.collection('pads').updateOne({ id }, { $set: { files, updatedAt: isoNow() } });
      const updated = await this.collection('pads').findOne({ id });
      if (!updated) return undefined;
      return { id: updated.id, name: updated.name, runtime: updated.runtime, entry: updated.entry, projectId: updated.projectId, updatedAt: updated.updatedAt, files: updated.files };
    }
    const pad = this.pads.get(id);
    if (!pad) return undefined;
    if (pad.files.some(f => f.path === to)) return 'exists';
    const f = pad.files.find(f => f.path === from);
    if (f) f.path = to;
    pad.updatedAt = isoNow();
    return { id: pad.id, name: pad.name, runtime: pad.runtime, entry: pad.entry, projectId: pad.projectId, updatedAt: pad.updatedAt, files: pad.files };
  }

  async deletePadFile(id: string, path: string): Promise<CodePad | undefined> {
    if (this.useMongo()) {
      const pad = await this.collection('pads').findOne({ id });
      if (!pad) return undefined;
      const files = pad.files.filter((f: any) => f.path !== path);
      await this.collection('pads').updateOne({ id }, { $set: { files, updatedAt: isoNow() } });
      const updated = await this.collection('pads').findOne({ id });
      if (!updated) return undefined;
      return { id: updated.id, name: updated.name, runtime: updated.runtime, entry: updated.entry, projectId: updated.projectId, updatedAt: updated.updatedAt, files: updated.files };
    }
    const pad = this.pads.get(id);
    if (!pad) return undefined;
    pad.files = pad.files.filter(f => f.path !== path);
    pad.updatedAt = isoNow();
    return { id: pad.id, name: pad.name, runtime: pad.runtime, entry: pad.entry, projectId: pad.projectId, updatedAt: pad.updatedAt, files: pad.files };
  }

  async startPadRun(id: string): Promise<string | undefined> {
    return undefined;
  }

  async getRunLogs(
    id: string,
    after: number,
  ): Promise<{ lines: { n: number; at: string; text: string; stream: 'stdout' | 'stderr' }[]; done: boolean; exitCode: number | null } | undefined> {
    return undefined;
  }

  async deployPad(
    id: string,
  ): Promise<{ project: ProjectSummary; deployment: Deployment } | undefined> {
    return undefined;
  }

  // ── storage ──────────────────────────────────────────────────────────────────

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

  // ── webhooks ─────────────────────────────────────────────────────────────────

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
    this.webhookSeq += 1;
    this.webhookRequests.push(doc);
    if (this.webhookRequests.length > MAX_REQUEST_LOG) this.webhookRequests.shift();
    return { id, method: request.method, path: request.path, query: request.query, headers: request.headers, body: request.body, contentType: request.contentType, size: request.size, ip: request.ip, receivedAt };
  }

  async getWebhookRequest(id: string): Promise<WebhookRequest | undefined> {
    return undefined;
  }

  // ── APIs ─────────────────────────────────────────────────────────────────────

  async listApiKeys(userId: string): Promise<ApiKey[]> {
    if (this.useMongo()) {
      const docs = await this.collection('apiKeys').find({ createdBy: userId }).toArray();
      return docs.map((d: any) => ({ id: d.id, name: d.name, prefix: d.prefix, mode: d.mode, access: d.access, createdAt: d.createdAt, lastUsedAt: d.lastUsedAt, createdBy: d.createdBy }));
    }
    return this.apiKeys
      .filter(k => k.createdBy === userId)
      .map(k => ({ id: k.id, name: k.name, prefix: k.prefix, mode: k.mode, access: k.access, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, createdBy: k.createdBy }));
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
    if (this.useMongo()) {
      await this.collection('apiKeys').insertOne(doc);
    } else {
      this.apiKeys.push(doc);
    }
    return { id, name: input.name, prefix, mode: input.mode, access: input.access, createdAt: now, lastUsedAt: null, createdBy: userId, secret };
  }

  async revokeApiKey(id: string): Promise<boolean> {
    if (this.useMongo()) {
      const res = await this.collection('apiKeys').deleteOne({ id });
      return res.deletedCount > 0;
    }
    const idx = this.apiKeys.findIndex(k => k.id === id);
    if (idx === -1) return false;
    this.apiKeys.splice(idx, 1);
    return true;
  }

  async getApiUsage(): Promise<ApiUsage> {
    return { period: { start: isoNow(), end: isoNow() }, apis: [] };
  }

  async listApiRequests(api?: ApiId): Promise<ApiRequest[]> {
    if (this.useMongo()) {
      const filter: Record<string, unknown> = {};
      if (api) filter.api = api;
      const docs = await this.collection('apiRequests').find(filter).sort({ at: -1 }).limit(100).toArray();
      return docs.map((d: any) => ({ id: d.id, api: d.api, method: d.method, path: d.path, status: d.status, durationMs: d.durationMs, keyPrefix: d.keyPrefix, mode: d.mode, at: d.at }));
    }
    return this.apiRequests
      .filter(r => !api || r.api === api)
      .slice()
      .reverse()
      .slice(0, 100)
      .map(r => ({ id: r.id, api: r.api, method: r.method, path: r.path, status: r.status, durationMs: r.durationMs, keyPrefix: r.keyPrefix, mode: r.mode, at: r.at }));
  }

  async tryApi(
    request: { method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> },
  ): Promise<{ status: number; durationMs: number; body: unknown }> {
    return { status: 200, durationMs: 0, body: { ok: true } };
  }
}
