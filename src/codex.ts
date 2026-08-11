/**
 * Second runner: OpenAI Codex CLI.
 *
 * Why at all: the Claude subscription has a rolling window, and when it is spent
 * the bot goes mute for hours. The owner may hold another subscription with its
 * own quota — switching runner keeps the bot alive on the owner's own account
 * and its own official client, which is the only sanctioned way (never move a
 * subscription token into a foreign client).
 *
 * Switching is manual and explicit: a model id prefixed with `codex:` selects
 * this runner (see `isCodexModel`). Nothing falls over automatically — an
 * unnoticed provider swap would silently change how the bot thinks.
 *
 * Feature parity with the Claude runner:
 * - conversation memory. Codex mints its own thread id and reports it in the
 *   first event, so the id is remembered per conversation and replayed with
 *   `codex exec resume <id>`. `/clear` forgets it, exactly like the Claude side.
 *   The two runners keep separate histories: a Codex thread cannot continue a
 *   Claude session, so switching provider starts that provider's own thread.
 * - reasoning effort. Codex has no `--effort` flag; the same knob is the
 *   `model_reasoning_effort` config value, passed with `-c`.
 * - sandbox radius. `bypassPermissions` maps to Codex's bypass flag; otherwise
 *   the workspace-write sandbox plus the configured extra writable roots.
 *
 * Instructions come from `AGENTS.md` in the workspace (Codex's convention);
 * symlink it to `CLAUDE.md` so there is one file to maintain, not two.
 * MCP servers come from `$CODEX_HOME/config.toml`, not from a per-run flag —
 * `CODEX_HOME` defaults to `<workspace>/.codex`, which keeps one personality's
 * tools and login out of every other personality's reach.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

import { killProcessTree } from "./shutdown.js";
import type { SessionKey, SessionStore } from "./session.js";
import type { BotConfig, ClaudeResult, StreamJsonEvent } from "./types.js";

const CODEX_PREFIX = "codex:";

export interface RunCodexOptions {
  config: BotConfig;
  sessionStore: SessionStore;
  /**
   * Conversation identity, the same value the Claude runner keys its session by.
   * Namespaced before it reaches the store so the two runners cannot overwrite
   * each other's id for one chat.
   */
  sessionKey: SessionKey;
  /** Model id as chosen by the user, with or without the `codex:` prefix. */
  model?: string;
  message: string;
  onEvent?: (event: StreamJsonEvent) => void;
}

/** Is this model id a request for the Codex runner? */
export function isCodexModel(model?: string): boolean {
  return typeof model === "string" && model.trim().toLowerCase().startsWith(CODEX_PREFIX);
}

/** `codex:gpt-5.6-terra` → `gpt-5.6-terra`. Bare prefix means "Codex default". */
export function stripCodexPrefix(model?: string): string | undefined {
  if (!isCodexModel(model)) return model;
  const rest = model!.trim().slice(CODEX_PREFIX.length).trim();
  return rest || undefined;
}

/**
 * Store key for a conversation's Codex thread. Namespaced so that one chat can
 * hold a Claude session and a Codex thread side by side — switching provider
 * back and forth must not destroy either history.
 */
export function codexSessionKey(sessionKey: SessionKey): string {
  return `${CODEX_PREFIX}${sessionKey}`;
}

export function buildArgs(
  config: BotConfig,
  model: string | undefined,
  lastMessagePath: string,
  resumeId?: string
): string[] {
  const args = resumeId ? ["exec", "resume", resumeId] : ["exec"];
  args.push("--json", "--skip-git-repo-check");

  // `-C` exists only on a fresh `exec`. On `resume` the working root comes from
  // the process cwd, which is this same workspace either way.
  if (!resumeId) args.push("-C", config.workspace);

  args.push("-o", lastMessagePath);

  if (model) args.push("-m", model);

  // Codex has no `--effort`. The equivalent is a config value, and `-c` is
  // accepted by both `exec` and `exec resume`. The value is parsed as TOML,
  // hence the quotes. Codex's effort names cover ours one for one, so the
  // owner's choice in /effort carries over unchanged.
  if (config.effort) {
    args.push("-c", `model_reasoning_effort="${config.effort}"`);
  }

  if (config.permissionMode === "bypassPermissions") {
    // Headless has nobody to approve anything. `bypassPermissions` on the Claude
    // side means exactly this, so mirror it rather than inventing a middle ground.
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else if (resumeId) {
    // `resume` accepts neither `-s` nor `--add-dir`, so the same radius has to
    // arrive as config overrides. Without this a resumed turn would silently be
    // less capable than the first one.
    args.push("-c", 'sandbox_mode="workspace-write"');
    const roots = config.addDirs ?? [];
    if (roots.length > 0) {
      args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`);
    }
  } else {
    args.push("-s", "workspace-write");
    for (const dir of config.addDirs ?? []) args.push("--add-dir", dir);
  }

  // Prompt over stdin: a chat message can be long and contain anything, and
  // argv is the wrong place for both.
  args.push("-");
  return args;
}

const UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_KEY = /^(thread|session|conversation)_?id$/i;

/**
 * Find the id of the thread this run belongs to, so the next message can resume it.
 *
 * Codex 0.147 opens the stream with `{"type":"thread.started","thread_id":…}`,
 * but that name has already changed once (sessions became threads) and the event
 * schema is not part of Codex's contract. So match by shape, not by event name:
 * any id-looking key holding a UUID, at any depth.
 */
export function extractThreadId(raw: unknown): string | undefined {
  const seen = new Set<object>();
  const walk = (node: unknown): string | undefined => {
    if (!node || typeof node !== "object" || seen.has(node as object)) return undefined;
    seen.add(node as object);
    const entries = Object.entries(node as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (typeof value === "string" && ID_KEY.test(key) && UUIDISH.test(value)) return value;
    }
    for (const [, value] of entries) {
      const hit = walk(value);
      if (hit) return hit;
    }
    return undefined;
  };
  return walk(raw);
}

/** Codex also prints a human header with the id — the fallback if events change. */
const SESSION_LINE = /session id:\s*([0-9a-f-]{36})/i;

/**
 * Carry `system_prompt` into a Codex run.
 *
 * Claude takes it as `--append-system-prompt` on every call; Codex has no
 * equivalent, and its own instruction file (`AGENTS.md`) is a different thing —
 * shared, committed, and not what the owner put in the yaml. Dropping the line
 * silently would make the same personality behave differently per runner, so it
 * rides at the top of the prompt instead, fenced off from the owner's message.
 */
export function composePrompt(systemPrompt: string | undefined, message: string): string {
  if (!systemPrompt?.trim()) return message;
  return `${systemPrompt.trim()}\n\n---\n\n${message}`;
}

/**
 * Turn a Codex failure into something the owner can act on.
 *
 * Two cases are worth naming: nobody logged this host in (a one-off fix), and
 * the OpenAI quota is spent (wait, or switch the runner back). Everything else
 * stays a generic failure — guessing is worse than saying nothing.
 */
export function describeCodexFailure(text: string): string | null {
  if (!text) return null;
  if (/401 unauthorized|missing bearer|not logged in|please log in|codex login|unauthenticated/i.test(text)) {
    return (
      "Codex на этом хосте не авторизован — прогон даже не дошёл до модели." +
      " Нужен один раз `codex login --device-auth` под тем же юзером, от которого крутится бот." +
      " Пока этого нет, работает только Claude — верни модель через /model."
    );
  }
  if (/usage limit|rate limit|quota|insufficient_quota|429|too many requests/i.test(text)) {
    return (
      "Упёрся в лимит Codex — это не поломка, просто квота на исходе." +
      " Переключи модель обратно на Claude через /model."
    );
  }
  return null;
}

/** Did the run fail because the thread we tried to resume is gone? */
export function isResumeFailure(text: string): boolean {
  if (!text) return false;
  return /no (such )?session|session not found|thread not found|unknown (session|thread)|failed to (load|resume|find)/i.test(
    text
  );
}

/**
 * Pull human-readable text out of one Codex JSONL event.
 *
 * The event schema is not part of Codex's contract and shifts between versions,
 * so this stays deliberately tolerant: look for the shapes that matter, ignore
 * everything else. The authoritative answer is the file written by `-o`; this is
 * for the live status and for the fallback when that file is missing.
 */
function readEvent(raw: unknown): { text?: string; tool?: string; error?: string } {
  if (!raw || typeof raw !== "object") return {};
  const e = raw as Record<string, any>;
  const type = String(e.type ?? e.msg?.type ?? "");

  const text =
    (typeof e.last_agent_message === "string" && e.last_agent_message) ||
    (typeof e.message === "string" && e.message) ||
    (typeof e.text === "string" && e.text) ||
    (typeof e.msg?.message === "string" && e.msg.message) ||
    (typeof e.msg?.text === "string" && e.msg.text) ||
    undefined;

  // Errors arrive as ordinary events and the process may still exit 0 after
  // retrying, so keep them aside instead of mixing them into the answer.
  if (/^error/i.test(type)) return { error: text ?? type };

  if (/command|exec|tool|mcp|patch|apply/i.test(type)) {
    const tool =
      (typeof e.command === "string" && e.command) ||
      (Array.isArray(e.command) && e.command.join(" ")) ||
      (typeof e.msg?.command === "string" && e.msg.command) ||
      (typeof e.name === "string" && e.name) ||
      type;
    return { tool: String(tool).slice(0, 120) };
  }

  if (/agent_message|assistant|message|task_complete|response/i.test(type) && text) {
    return { text };
  }

  return {};
}

/**
 * Run Codex as a subprocess. Same shape as `runClaude` so the bot does not care
 * which runner produced the answer.
 */
export function runCodex(options: RunCodexOptions): {
  promise: Promise<ClaudeResult>;
  child: ChildProcess;
} {
  const { config, sessionStore, sessionKey, message, onEvent } = options;
  const model = stripCodexPrefix(options.model ?? config.model);

  const storeKey = codexSessionKey(sessionKey);
  const resumeId = sessionStore.peek(storeKey);

  const tmp = mkdtempSync(join(tmpdir(), "codex-run-"));
  const lastMessagePath = join(tmp, "last-message.txt");

  const child = spawn("codex", buildArgs(config, model, lastMessagePath, resumeId), {
    cwd: config.workspace,
    env: {
      ...process.env,
      // Per-personality config and login. Without this every personality on the
      // host would share one Codex account and one set of MCP servers.
      CODEX_HOME: process.env.CODEX_HOME ?? resolvePath(config.workspace, ".codex"),
    },
    stdio: ["pipe", "pipe", "pipe"],
    // Own process group: a stop or a timeout must take the MCP servers Codex
    // spawned down with it, not orphan them.
    detached: true,
  });

  child.stdin?.end(composePrompt(config.systemPrompt, message));

  const promise = new Promise<ClaudeResult>((resolve) => {
    const startTime = Date.now();
    const texts: string[] = [];
    const errors: string[] = [];
    let stderr = "";
    let stdoutBuffer = "";
    let killed = false;
    let threadId: string | undefined;

    /**
     * Remember the thread as soon as Codex names it, not on a clean exit: a run
     * killed by the stop button, /cancel or the timeout has already produced a
     * thread on disk, and forgetting it would silently start the next message
     * from scratch — the exact amnesia this runner is supposed to have lost.
     */
    const rememberThread = (id: string | undefined) => {
      if (!id || id === threadId) return;
      threadId = id;
      sessionStore.remember(storeKey, id);
    };

    const timer = setTimeout(() => {
      killed = true;
      killProcessTree(child, "SIGTERM");
      setTimeout(() => {
        if (!child.killed) killProcessTree(child, "SIGKILL");
      }, 5000);
    }, config.timeout * 1000);

    child.stdout!.on("data", (data: Buffer) => {
      stdoutBuffer += data.toString("utf-8");
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // Not an event line — Codex also prints plain progress, including the
          // header that carries the session id.
          const match = trimmed.match(SESSION_LINE);
          if (match) rememberThread(match[1]);
          continue;
        }
        rememberThread(extractThreadId(parsed));
        const { text, tool, error } = readEvent(parsed);
        if (error) errors.push(error);
        if (text) {
          texts.push(text);
          onEvent?.({ type: "assistant", message: { content: [{ type: "text", text }] } });
        }
        if (tool) {
          onEvent?.({
            type: "assistant",
            message: { content: [{ type: "tool_use", name: tool }] },
          });
        }
      }
    });

    child.stderr!.on("data", (data: Buffer) => {
      stderr += data.toString("utf-8");
    });

    const finish = (result: ClaudeResult) => {
      clearTimeout(timer);
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        // Temp dir is best-effort; losing it does not affect the answer.
      }
      resolve(result);
    };

    child.on("close", (code) => {
      const durationMs = Date.now() - startTime;
      const sessionId = threadId ?? resumeId;

      if (killed) {
        finish({
          success: false,
          output: "",
          error: `Codex не уложился в ${Math.floor(config.timeout / 60)} мин.`,
          sessionId,
          durationMs,
          partialOutput: texts.join("\n"),
        });
        return;
      }

      // The `-o` file is the authoritative final message; the streamed text is a
      // fallback for versions or failures where the file never appears.
      let output = "";
      try {
        output = readFileSync(lastMessagePath, "utf-8").trim();
      } catch {
        output = "";
      }
      if (!output) output = texts.join("\n").trim();

      if (code !== 0) {
        const diagnostics = [stderr, errors.join("\n")].filter(Boolean).join("\n");
        console.error(
          `[claude-telegram] codex run failed: exit ${code}, ${durationMs}ms` +
            (resumeId ? `, resumed ${resumeId}` : ", fresh thread") +
            (diagnostics.trim() ? `, stderr: ${diagnostics.trim().slice(-500)}` : ", stderr empty")
        );

        // A thread that cannot be resumed must be dropped, or every following
        // message would fail the same way forever.
        if (resumeId && isResumeFailure(diagnostics)) {
          sessionStore.forget(storeKey);
          finish({
            success: false,
            output: "",
            error:
              "Прошлый разговор с Codex не восстановился — начну заново. Отправь сообщение ещё раз.",
            sessionId,
            durationMs,
            partialOutput: output,
          });
          return;
        }

        const named = describeCodexFailure(diagnostics || output);
        finish({
          success: false,
          output: "",
          error:
            named ||
            diagnostics.trim().slice(-300) ||
            `Codex завершился с ошибкой (код ${code}). Проверь, что он авторизован: codex login --device-auth.`,
          quotaExceeded: named ? /лимит Codex/.test(named) : undefined,
          sessionId,
          durationMs,
          partialOutput: output,
        });
        return;
      }

      finish({ success: true, output, sessionId, durationMs });
    });

    child.on("error", (err) => {
      finish({
        success: false,
        output: "",
        error:
          err.message.includes("ENOENT")
            ? "Codex не установлен на этом хосте (npm i -g @openai/codex)."
            : err.message,
        durationMs: Date.now() - startTime,
      });
    });
  });

  return { promise, child };
}
