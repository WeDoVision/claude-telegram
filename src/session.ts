import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { v5 as uuidv5, v4 as uuidv4 } from "uuid";

const NAMESPACE = "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

type SessionMap = Record<string, string>;

export type SessionKey = number | string;

export class SessionStore {
  private filePath: string;
  private sessions: SessionMap;
  private namespace?: string;
  private freshSessions = new Set<string>();

  constructor(workspace: string, namespace?: string) {
    const dataDir = join(workspace, "data", ".claude-telegram");
    this.filePath = join(dataDir, "sessions.json");
    this.namespace = namespace;

    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    }
    // Best-effort tighten perms even if the directory already existed.
    try {
      chmodSync(dataDir, 0o700);
    } catch {
      // Ignore (e.g. Windows, permission issues).
    }

    this.sessions = this.load();
  }

  private load(): SessionMap {
    try {
      if (existsSync(this.filePath)) {
        return JSON.parse(readFileSync(this.filePath, "utf-8"));
      }
    } catch {
      // Corrupted file — start fresh
    }
    return {};
  }

  private save(): void {
    writeFileSync(this.filePath, JSON.stringify(this.sessions, null, 2) + "\n", {
      mode: 0o600,
    });
    // Best-effort tighten perms even if the file already existed.
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Ignore (e.g. Windows, permission issues).
    }
  }

  /**
   * Get or create a session ID for a user.
   * Returns { sessionId, isNew } where isNew indicates first message.
   */
  getSession(userId: number | string): { sessionId: string; isNew: boolean } {
    const key = String(userId);
    const existing = this.sessions[key];

    if (existing) {
      return { sessionId: existing, isNew: this.freshSessions.has(key) };
    }

    // Deterministic first session ID
    let sessionId: string;
    if (this.namespace) {
      // Use custom namespace to seed the generation
      const ns = uuidv5(this.namespace, NAMESPACE);
      sessionId = uuidv5(key, ns);
    } else {
      sessionId = uuidv5(key, NAMESPACE);
    }
    this.sessions[key] = sessionId;
    this.save();
    return { sessionId, isNew: true };
  }

  /**
   * Mark a fresh session as confirmed (no longer new).
   */
  confirmSession(userId: number | string): void {
    this.freshSessions.delete(String(userId));
  }

  /**
   * Reset session for a user (generates new random UUID).
   */
  resetSession(userId: number | string): string {
    const key = String(userId);
    const sessionId = uuidv4();
    this.sessions[key] = sessionId;
    this.freshSessions.add(key);
    this.save();
    return sessionId;
  }

  /**
   * Mark a session as needing a fresh start (e.g., after resume failure).
   * Replaces the session with a new random UUID.
   */
  refreshSession(userId: number | string): string {
    return this.resetSession(userId);
  }

  // --- Ids we did not choose ---------------------------------------------
  //
  // The Claude runner picks the session id up front and tells the CLI to use it.
  // Codex works the other way round: it mints its own thread id and only reports
  // it once the run has started, so the store has to *remember* an id instead of
  // deriving one. These three keep such ids in the same file under a namespaced
  // key (see codexSessionKey), which is why they never mint anything: an absent
  // entry means "no conversation yet", and that distinction is the whole point.

  /** Read a stored id without creating one. */
  peek(key: SessionKey): string | undefined {
    return this.sessions[String(key)];
  }

  /** Store an id issued by the runner itself. */
  remember(key: SessionKey, id: string): void {
    const k = String(key);
    if (this.sessions[k] === id) return;
    this.sessions[k] = id;
    this.save();
  }

  /** Drop a stored id — the next run starts a fresh conversation. */
  forget(key: SessionKey): void {
    const k = String(key);
    if (!(k in this.sessions)) return;
    delete this.sessions[k];
    this.save();
  }
}
