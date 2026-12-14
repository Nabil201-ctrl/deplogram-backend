import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { mkdirSync } from 'fs';
import { spawn } from 'node-pty';

import { DatabaseService } from '../database/database.service.js';
import type { RuntimeLogLevel, RuntimeLogSource } from '../types.js';

interface TerminalSession {
  id: string;
  padId: string;
  userId: string;
  process: any;
  lines: Array<{ n: number; at: string; level: RuntimeLogLevel; source: RuntimeLogSource; text: string }>;
  n: number;
  done: boolean;
  exitCode: number | null;
}

@Injectable()
export class TerminalService {
  private readonly logger = new Logger(TerminalService.name);
  private readonly sessions = new Map<string, TerminalSession>();

  constructor(private readonly db: DatabaseService) {}

  /** Start a bash terminal session for a pad. Returns the session id. */
  async startTerminal(padId: string, userId: string): Promise<string> {
    const pads = await this.db.listPads(userId);
    if (!pads.some((p) => p.id === padId)) throw new NotFoundException('That pad does not exist.');
    const pad = await this.db.getPad(padId);
    if (!pad) throw new NotFoundException('That pad does not exist.');

    const id = `term_${randomBytes(16).toString('hex')}`;
    const padDir = `/tmp/deplogram-pads/${padId}`;
    mkdirSync(padDir, { recursive: true });

    // Spawn bash inside a pseudo-terminal so it behaves like a real shell.
    const child = spawn('bash', [], {
      cwd: `/tmp/deplogram-pads/${padId}`,
      env: { ...process.env, TERM: 'xterm-256color' },
      cols: 80,
      rows: 24,
    });

    const session: TerminalSession = {
      id,
      padId,
      userId,
      process: child,
      lines: [],
      n: 0,
      done: false,
      exitCode: null,
    };

    // node-pty emits all output through onData.
    child.onData((data: string) => {
      session.lines.push({ n: ++session.n, at: isoNow(), level: 'info', source: 'app', text: data });
    });

    child.onExit(({ exitCode }) => {
      session.done = true;
      session.exitCode = exitCode ?? null;
    });

    this.sessions.set(id, session);
    return id;
  }

  /** Send input bytes to the terminal's stdin. */
  async sendInput(sessionId: string, userId: string, input: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.done) {
      throw new NotFoundException('Terminal session not found or has ended.');
    }
    if (session.userId !== userId) {
      throw new NotFoundException('Terminal session not found or has ended.');
    }
    session.process.write(input);
  }

  /** Get terminal output lines after the given cursor. */
  getTerminalLogs(
    sessionId: string,
    userId: string,
    after: number,
  ): { lines: TerminalLogLine[]; done: boolean; exitCode: number | null } | undefined {
    const session = this.sessions.get(sessionId);
    if (!session) return undefined;
    if (session.userId !== userId) return undefined;
    const lines = session.lines.filter((l) => l.n > after);
    return { lines, done: session.done, exitCode: session.exitCode };
  }

  /** Kill the terminal session and remove it. */
  async killTerminal(sessionId: string, userId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && !session.done && session.userId === userId) {
      try {
        session.process.kill('SIGTERM');
      } catch {
        // Ignore kill errors
      }
      session.done = true;
    }
    this.sessions.delete(sessionId);
  }
}

interface TerminalLogLine {
  n: number;
  at: string;
  level: RuntimeLogLevel;
  source: RuntimeLogSource;
  text: string;
}

function isoNow(): string {
  return new Date().toISOString();
}
