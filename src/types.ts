import type { ChildProcess } from "node:child_process";

export type ModuleConfig =
  | string
  | {
      import: string;
      enabled?: boolean;
      options?: Record<string, unknown>;
    };

export interface BotConfig {
  token: string;
  workspace: string;
  whitelist: number[];
  // Allow group/supergroup chats. When false (default) the bot only
  // responds in private chats. In groups the bot must be @-mentioned (or
  // replied to), and every participant is still checked against `whitelist`.
  allowGroups: boolean;
  // Access requests: when true, a message from a non-whitelisted user pings the
  // `owner` with inline approve/deny buttons instead of a silent deny. Approving
  // adds the user live and persists to whitelist.local.json. Off by default.
  accessRequests?: boolean;
  // Telegram user ID that receives access requests and may approve them. Required
  // for accessRequests to do anything; typically the first whitelist entry.
  owner?: number;
  permissionMode:
    | "default"
    | "acceptEdits"
    | "bypassPermissions"
    | "delegate"
    | "dontAsk"
    | "plan";
  claudePath: string;
  timeout: number;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  systemPrompt?: string;
  addDirs?: string[];
  modules?: ModuleConfig[];

  // Client mode: the person on the other end paid for a result, not for a look
  // inside the machine. Strips everything that only makes sense to an operator —
  // the cost/duration/model footer, the running list of tool calls in the status
  // message, and raw error text — and replaces the built-in English replies with
  // neutral ones. Off by default: an owner's own bot wants the detail.
  clientMode?: boolean;
  // Replaces the built-in /start and /help text. The default text explains
  // Claude Code and its commands, which is noise for a client who was handed a
  // bot that edits their site.
  greeting?: string;

  // Security / capability controls (forwarded to Claude Code CLI).
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  disableSlashCommands?: boolean;
  settingSources?: string; // e.g. "user,project"
  strictMcpConfig?: boolean;
  mcpConfig?: string[];
  sessionNamespace?: string;
}

export interface RawConfig {
  token: string;
  workspace: string;
  whitelist?: number[];
  allow_groups?: boolean;
  access_requests?: boolean;
  owner?: number;
  permission_mode?:
    | "default"
    | "acceptEdits"
    | "bypassPermissions"
    | "delegate"
    | "dontAsk"
    | "plan";
  claude_path?: string;
  timeout?: number;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  system_prompt?: string;
  add_dirs?: string[];
  modules?: ModuleConfig[];
  session_namespace?: string;
  client_mode?: boolean;
  greeting?: string;

  tools?: string | string[];
  allowed_tools?: string[];
  disallowed_tools?: string[];
  disable_slash_commands?: boolean;
  setting_sources?: string | Array<"user" | "project" | "local">;
  strict_mcp_config?: boolean;
  mcp_config?: string[];
}

export interface ClaudeResult {
  success: boolean;
  output: string;
  error?: string;
  sessionId?: string;
  costUsd?: number;
  durationMs: number;
  /**
   * Assistant text captured from the stream before the run ended. Used to show
   * a partial answer when a run was stopped or killed. Empty if nothing was
   * written yet.
   */
  partialOutput?: string;
  /**
   * Set by an `afterClaude` module when the answer has already been delivered
   * (or deliberately withheld) by the module itself. The bot then sends nothing
   * — no message, no "empty response" notice. Used by personalities that answer
   * with a reaction instead of text.
   */
  suppressed?: boolean;
  /**
   * The run failed because the Claude subscription quota is exhausted, not
   * because anything is broken. The bot says so plainly instead of "something
   * went wrong": a silent bot looks dead, and the user can't tell the two apart.
   */
  quotaExceeded?: boolean;
}

export interface ClaudeProcess {
  child: ChildProcess;
  userId: number;
  startTime: number;
}

export type ActivityKey =
  | "thinking"
  | "reading"
  | "editing"
  | "writing"
  | "searching"
  | "command"
  | "web"
  | "subagent"
  | "mcp";

export interface StreamJsonEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  total_cost_usd?: number;
  message?: {
    content?: Array<{
      type: string;
      name?: string;
      text?: string;
      input?: Record<string, unknown>;
    }>;
  };
}
