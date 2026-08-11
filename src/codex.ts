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
 * this runner (see `resolveRunner`). Nothing falls over automatically — an
 * unnoticed provider swap would silently change how the bot thinks.
 *
 * Deliberately NOT ported from the Claude runner:
 * - session continuity. `codex exec resume` exists, but the two runners keep
 *   separate histories and mixing them mid-conversation reads as amnesia either
 *   way. Every Codex run starts fresh; the personalities that need continuity
 *   keep their truth in files and external tools, not in chat history.
 * - `--effort`. Codex has no equivalent.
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
import type { BotConfig, ClaudeResult, StreamJsonEvent } from "./types.js";

const CODEX_PREFIX = "codex:";

export interface RunCodexOptions {
  config: BotConfig;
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

function buildArgs(config: BotConfig, model: string | undefined, lastMessagePath: string): string[] {
  const args = ["exec", "--json", "--skip-git-repo-check"];

  // Working root: same folder the Claude runner uses, so both read the same
  // instructions, memory and data.
  args.push("-C", config.workspace);
  args.push("-o", lastMessagePath);

  if (model) args.push("-m", model);

  // Headless has nobody to approve anything. `bypassPermissions` on the Claude
  // side means exactly this, so mirror it rather than inventing a middle ground.
  if (config.permissionMode === "bypassPermissions") {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    args.push("-s", "workspace-write");
  }

  for (const dir of config.addDirs ?? []) args.push("--add-dir", dir);

  // Prompt over stdin: a chat message can be long and contain anything, and
  // argv is the wrong place for both.
  args.push("-");
  return args;
}

/**
 * Pull human-readable text out of one Codex JSONL event.
 *
 * The event schema is not part of Codex's contract and shifts between versions,
 * so this stays deliberately tolerant: look for the shapes that matter, ignore
 * everything else. The authoritative answer is the file written by `-o`; this is
 * for the live status and for the fallback when that file is missing.
 */
function readEvent(raw: unknown): { text?: string; tool?: string } {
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
  const { config, message, onEvent } = options;
  const model = stripCodexPrefix(options.model ?? config.model);

  const tmp = mkdtempSync(join(tmpdir(), "codex-run-"));
  const lastMessagePath = join(tmp, "last-message.txt");

  const child = spawn("codex", buildArgs(config, model, lastMessagePath), {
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

  child.stdin?.end(message);

  const promise = new Promise<ClaudeResult>((resolve) => {
    const startTime = Date.now();
    const texts: string[] = [];
    let stderr = "";
    let stdoutBuffer = "";
    let killed = false;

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
          continue; // not an event line — Codex also prints plain progress
        }
        const { text, tool } = readEvent(parsed);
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

      if (killed) {
        finish({
          success: false,
          output: "",
          error: `Codex не уложился в ${Math.floor(config.timeout / 60)} мин.`,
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
        console.error(
          `[claude-telegram] codex run failed: exit ${code}, ${durationMs}ms` +
            (stderr.trim() ? `, stderr: ${stderr.trim().slice(-500)}` : ", stderr empty")
        );
        finish({
          success: false,
          output: "",
          error:
            stderr.trim().slice(-300) ||
            `Codex завершился с ошибкой (код ${code}). Проверь, что он авторизован: codex login --device-auth.`,
          durationMs,
          partialOutput: output,
        });
        return;
      }

      finish({ success: true, output, durationMs });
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
