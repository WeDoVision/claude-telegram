# claude-telegram

[![npm](https://img.shields.io/npm/v/claude-telegram)](https://www.npmjs.com/package/claude-telegram)

A simple and modular Telegram orchestrator on top of Claude Code CLI.

One npm package that connects a Telegram bot to Claude Code via `--resume` sessions, with whitelist access control and live activity status.

```bash
npm install -g claude-telegram
```

## claude-telegram vs OpenClaw

| | claude-telegram | [OpenClaw](https://github.com/openclaw/openclaw) |
|---|---|---|
| Core | ~1500 LOC, one dependency (grammY) | 50+ integrations, large codebase |
| Approach | Minimal orchestrator — Claude Code does the work | Full-featured AI assistant platform |
| Extensibility | Module system — add anything you need | Built-in, growing feature set |
| Control | You own the code, easy to audit and modify | Community-driven, fast-moving |
| Setup | `npx claude-telegram start` | Multi-step setup |

> Both are valid choices. claude-telegram is for those who prefer a small, predictable core that they extend themselves.

## Installation

**1. Get a server** — a VPS, a home PC, anything with internet access.

**2. Install Claude Code:**
```bash
curl -fsSL https://claude.ai/install.sh | bash
```

**3. Install claude-telegram:**
```bash
npm install -g claude-telegram
```
Or run without installing via `npx claude-telegram`.

Alternatively, give Claude the link and let it handle everything:
```bash
claude "install claude-telegram from github.com/bluzir/claude-telegram and set it up for my Telegram bot"
```

## Quick Start

```bash
mkdir my-agent && cd my-agent
echo "You are a helpful assistant." > CLAUDE.md

cat > claude-telegram.yaml << 'EOF'
token: ${MY_BOT_TOKEN}
workspace: .
whitelist: [YOUR_USER_ID]
permission_mode: acceptEdits
EOF

export MY_BOT_TOKEN="123456:ABC-DEF..."
npx claude-telegram start
```

Don't know your Telegram user ID? Run `npx claude-telegram whoami` and send a message to the bot.

## Config

Create `claude-telegram.yaml` in your project root:

```yaml
token: ${TELEGRAM_BOT_TOKEN}        # env var interpolation
workspace: /path/to/workspace        # cwd for Claude CLI

# Who can use the bot (Telegram user IDs)
# Empty list = NO ONE (secure by default)
whitelist:
  - 16643982

# What Claude can do
# default | acceptEdits | bypassPermissions
permission_mode: acceptEdits

# --- Optional ---
# claude_path: /usr/local/bin/claude   # default: "claude" from PATH
# timeout: 300                          # seconds, default: 300
# model: sonnet                         # model override
# system_prompt: "Reply in Russian"     # injected into every call
# add_dirs:                             # additional dirs for Claude
#   - /path/to/shared/data
#
# --- Optional: group chats ---
# allow_groups: true                    # default: false (private chats only).
#                                       # When enabled, add the bot to a group and
#                                       # @-mention it (or reply to its messages)
#                                       # to talk to it. Every participant is still
#                                       # checked against `whitelist`; the whole
#                                       # group shares one Claude conversation.
#
# --- Optional: handing the bot to a client ---
# client_mode: true                     # default: false. Drops the cost/duration/model
#                                       # footer under every answer, drops the list of
#                                       # tool calls from the live status, and replaces
#                                       # raw errors with one neutral line (the real
#                                       # reason goes to the journal).
# greeting: "Напиши, что поправить."    # replaces the /start and /help text, which
#                                       # otherwise explains Claude Code and its commands
#
# --- Optional: multi-instance ---
# session_namespace: my-bot               # unique seed for session IDs (required when
#                                         # multiple bots share the same whitelist user)
#
# --- Optional: security/capabilities (advanced) ---
# disable_slash_commands: true            # disable Claude Code "skills" (slash commands)
# setting_sources: ["user", "project"]    # ignore local settings in workspace (".claude/settings.local.json")
# strict_mcp_config: true                 # disable MCP unless explicitly configured
# mcp_config:                             # MCP server configs (paths or JSON strings)
#   - ./mcp.json
#
# tools: ["Read", "Grep", "Glob"]         # restrict built-in tools ("" disables all tools)
# allowed_tools:                          # allowlist with optional patterns (e.g. Bash(git:*))
#   - "Read"
# disallowed_tools:                       # explicit denylist
#   - "Bash"

# modules:                              # optional plugin modules (loaded at startup)
#   - import: ./modules/voice.mjs       # resolved relative to `workspace`
#     options:
#       provider: openai
#   - import: claude-telegram-whoop-module
#     options:
#       client_id: ${WHOOP_CLIENT_ID}
```

Environment variables are interpolated with `${VAR_NAME}` syntax.

## Workspace

The `workspace` field in config is just the working directory (`cwd`) for Claude CLI. It can be any directory — claude-telegram doesn't care what's inside. Claude Code will use whatever `CLAUDE.md`, `.claude/agents/`, `.claude/skills/`, and other project files it finds there, exactly as it would in the terminal.

### Simple setup

The simplest workspace is a directory with just a `CLAUDE.md`:

```
my-agent/
├── CLAUDE.md                    # Instructions for Claude
├── claude-telegram.yaml         # Bot config
└── data/                        # Runtime data (auto-created)
```

### Using an existing project

Any project that works with Claude Code works with claude-telegram — just point `workspace` at it:

```bash
# Clone any project that has CLAUDE.md / .claude/ setup
git clone https://github.com/bluzir/claude-pipe
```

```yaml
# claude-telegram.yaml
token: ${MY_BOT_TOKEN}
workspace: ./claude-pipe/examples/research-pipeline
whitelist: [YOUR_USER_ID]
permission_mode: acceptEdits
```

Claude will see the project's `CLAUDE.md`, agents, skills, commands, MCP servers — everything. You don't need to copy or restructure anything.

### Multi-agent setup

Run multiple bots, each pointing to its own project:

```yaml
# researcher.yaml
token: ${RESEARCHER_BOT_TOKEN}
workspace: ./research-pipeline
whitelist: [YOUR_USER_ID]
permission_mode: acceptEdits
timeout: 600
system_prompt: "You are a research agent. Be thorough and cite sources."
add_dirs:
  - ./shared
```

```yaml
# assistant.yaml
token: ${ASSISTANT_BOT_TOKEN}
workspace: ./assistant
whitelist: [YOUR_USER_ID]
permission_mode: acceptEdits
```

```bash
npx claude-telegram start --config researcher.yaml
npx claude-telegram start --config assistant.yaml
```

Each bot gets its own workspace, sessions, and Telegram token. They share nothing unless you explicitly use `add_dirs`.

## Modules

You can extend the bot without bloating the core by adding optional modules that register extra handlers (voice/video, API integrations, etc.).

Module import rules:
- Relative paths are resolved against `workspace`
- Anything else is treated as a package specifier and resolved by Node
- Modules must export a default object or a default factory function

Minimal module example (`{workspace}/modules/hello.mjs`):

```js
export default function createModule() {
  return {
    name: "hello",
    commands: [{ command: "/hi", description: "Say hi" }],
    register({ bot, dispatchToClaude }) {
      bot.command("hi", async (ctx) => {
        await dispatchToClaude(ctx, "Say hi in one sentence.");
      });
    },
  };
}
```

### Hooks (memory, security, post-processing)

Modules can also hook into the request pipeline:

- `beforeClaude(ctx, message)` — deny or transform the user's message before it is sent to Claude
- `afterClaude(ctx, result)` — observe/transform Claude result before it is sent back to Telegram

Security example (deny messages containing a secret keyword):

```js
export default function createModule() {
  return {
    name: "security",
    async beforeClaude(ctx, message) {
      if (message.includes("OPENAI_API_KEY")) {
        return { action: "deny", reply: "Denied: looks like a secret." };
      }
      return { action: "continue" };
    },
  };
}
```

Memory-ish example (prepend extra context):

```js
export default function createModule() {
  return {
    name: "memory",
    async beforeClaude(ctx, message) {
      const extraContext = "Context: you are talking to the same user as before.";
      return { action: "continue", message: `${extraContext}\n\n${message}` };
    },
    async afterClaude(ctx, result) {
      // Store result.output somewhere if you want (file/db/vector store).
      return result;
    },
  };
}
```

## CLI

```bash
npx claude-telegram start                    # uses claude-telegram.yaml in CWD
npx claude-telegram start --config ./my.yaml # custom config path
npx claude-telegram check                    # validate config + claude CLI
npx claude-telegram whoami                   # get your Telegram user ID
```

## Commands

| Command | Description |
|---------|-------------|
| `/start` | Welcome message |
| `/cancel` | Stop current request |
| `/clear` | Reset conversation (new session; clears both runners) |
| `/help` | Show available commands |

## How It Works

- Each user gets a persistent Claude session via `--resume <sessionId>`
- Sessions survive bot restarts (stored in `~/.claude/` by Claude CLI)
- Session mapping stored in `{workspace}/data/.claude-telegram/sessions.json`
- Private chats only by default; set `allow_groups: true` to also work in group/supergroup chats
- In groups the bot only replies when @-mentioned or replied to; all members share one session
- One message at a time per conversation (concurrent messages get "Still working..." reply)
- Live activity status shows what Claude is doing (reading, editing, searching, etc.)
- Messages are split at 3800 chars and formatted as Telegram MarkdownV2

## Second runner: Codex

A subscription has a rolling window, and when it is spent the bot goes mute for
hours. If the owner also holds a ChatGPT subscription, a `codex:`-prefixed model
routes the run through the OpenAI Codex CLI instead — the owner's own account and
its own official client. Nothing switches automatically: an unnoticed provider
swap would silently change how the bot thinks.

```yaml
model: codex:gpt-5.6-terra   # or just `codex:` for whatever Codex defaults to
```

The same value can be set at runtime by a module (see the `/model` picker
pattern in Modules). What carries over:

| | Claude runner | Codex runner |
|---|---|---|
| Conversation | `--resume <id>`, id chosen by us | `exec resume <id>`, id minted by Codex and remembered per chat |
| `/clear` | resets the session | forgets the thread too — one command clears both |
| Reasoning effort | `--effort <level>` | `-c model_reasoning_effort="<level>"`, same level names |
| Sandbox radius | `--permission-mode` | bypass flag, or `workspace-write` plus the configured writable roots |
| Instructions | `CLAUDE.md` | `AGENTS.md` — symlink it to `CLAUDE.md` so there is one file |
| MCP servers | `mcp_config:` (JSON) | `$CODEX_HOME/config.toml` (TOML) |

`system_prompt` has no Codex flag, so it rides at the top of the prompt instead —
otherwise the same personality would behave differently depending on the runner.

**Not carried over.** These are Claude-specific and a Codex run ignores them:
`tools` / `allowed_tools` / `disallowed_tools`, `disable_slash_commands`,
`setting_sources`, `strict_mcp_config`, `claude_path`. Two consequences worth
knowing before switching a personality over: a radius narrowed by
`disallowed_tools` is **wider** under Codex (narrow it per server in
`config.toml`, which has `enabled_tools` / `disabled_tools`), and the answer
footer carries no price, because Codex reports no per-run cost.

The two runners keep **separate histories**: a Codex thread cannot continue a
Claude session. Switching provider mid-conversation continues that provider's own
thread, so the personality's truth belongs in files and external tools, not in
chat history.

Prerequisites on the host:

```bash
npm i -g @openai/codex                       # tested against codex-cli 0.147.0
CODEX_HOME=<workspace>/.codex codex login --device-auth
```

`CODEX_HOME` defaults to `<workspace>/.codex`, which keeps one personality's
tools and login out of every other personality's reach. Note that Codex accepts
only **stdio** and **streamable HTTP** MCP servers — an SSE-only server needs a
stdio bridge in front of it.

## Programmatic API

```typescript
import { createBot, loadConfig } from "claude-telegram";

// From config file
const config = loadConfig("./claude-telegram.yaml");

// Or build config directly
const bot = createBot({
  token: process.env.BOT_TOKEN!,
  workspace: "/path/to/workspace",
  whitelist: [16643982],
  allowGroups: false,
  permissionMode: "acceptEdits",
  claudePath: "claude",
  timeout: 300,
});

await bot.start();
```

## What's NOT Included

This is intentionally minimal. Not included:

- Voice/photo messages
- Multi-bot routing or gateway
- Approval system (use Claude CLI's `--permission-mode`)
- Budget tracking
- Web dashboard
- Queue system (one message at a time, extras are rejected)

Any of these can be added as a [module](#modules) without touching the core.

## Security

Basic security is built into the core — whitelist, permission modes, tool restrictions, MCP lockdown, error sanitization. See [SECURITY.md](SECURITY.md) for details.

For advanced security (sandboxing, DLP, audit logging, and more), check out **[Radius](https://github.com/bluzir/radius)**.

## License

MIT
