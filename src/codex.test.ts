// Pure-function cover for the Codex runner: argument building and the two bits
// of tolerant parsing everything else hangs on. The subprocess itself needs a
// logged-in Codex, so it is not exercised here — these are the parts that break
// silently when Codex renames a flag or an event field.
//
//   npm test
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildArgs,
  codexSessionKey,
  composePrompt,
  describeCodexFailure,
  extractThreadId,
  isCodexModel,
  isResumeFailure,
  stripCodexPrefix,
} from "./codex.js";
import type { BotConfig } from "./types.js";

const base = {
  workspace: "/opt/personas/coach",
  permissionMode: "bypassPermissions",
  timeout: 600,
} as unknown as BotConfig;

const cfg = (extra: Partial<BotConfig> = {}): BotConfig => ({ ...base, ...extra });

test("model prefix selects the runner and is stripped for the CLI", () => {
  assert.equal(isCodexModel("codex:gpt-5.6-terra"), true);
  assert.equal(isCodexModel("opus"), false);
  assert.equal(isCodexModel(undefined), false);
  assert.equal(stripCodexPrefix("codex:gpt-5.6-terra"), "gpt-5.6-terra");
  // Bare prefix means "whatever Codex defaults to" — no -m at all.
  assert.equal(stripCodexPrefix("codex:"), undefined);
  assert.equal(stripCodexPrefix("opus"), "opus");
});

test("session keys are namespaced per runner", () => {
  assert.equal(codexSessionKey(845511505), "codex:845511505");
  assert.notEqual(codexSessionKey(1), String(1));
});

test("a fresh run sets the working root and asks for JSONL", () => {
  const args = buildArgs(cfg(), "gpt-5.6-terra", "/tmp/x/last.txt");
  assert.deepEqual(args.slice(0, 2), ["exec", "--json"]);
  assert.ok(args.includes("--skip-git-repo-check"));
  assert.deepEqual([args[args.indexOf("-C")], args[args.indexOf("-C") + 1]], ["-C", "/opt/personas/coach"]);
  assert.deepEqual([args[args.indexOf("-m")], args[args.indexOf("-m") + 1]], ["-m", "gpt-5.6-terra"]);
  assert.equal(args.at(-1), "-", "prompt must arrive over stdin");
});

test("a resumed run passes the thread id and drops -C, which resume rejects", () => {
  const args = buildArgs(cfg(), "gpt-5.6-terra", "/tmp/x/last.txt", "019ff234-5b77-7883-aa56-519d3fc381a3");
  assert.deepEqual(args.slice(0, 3), ["exec", "resume", "019ff234-5b77-7883-aa56-519d3fc381a3"]);
  assert.ok(!args.includes("-C"));
  assert.ok(args.includes("--json"));
  assert.equal(args.at(-1), "-");
});

test("effort travels as a TOML config override, not a flag", () => {
  const args = buildArgs(cfg({ effort: "xhigh" }), undefined, "/tmp/x/last.txt");
  const i = args.indexOf("-c");
  assert.equal(args[i + 1], 'model_reasoning_effort="xhigh"');
  // Same knob must survive a resume, where -c is the only way in.
  const resumed = buildArgs(cfg({ effort: "low" }), undefined, "/tmp/x/last.txt", "019ff234-5b77-7883-aa56-519d3fc381a3");
  assert.ok(resumed.includes('model_reasoning_effort="low"'));
  // No effort chosen — no override at all.
  assert.ok(!buildArgs(cfg(), undefined, "/tmp/x/last.txt").includes("-c"));
});

test("bypassPermissions maps to the bypass flag and skips sandbox plumbing", () => {
  const args = buildArgs(cfg({ addDirs: ["/opt/coach-data"] }), undefined, "/tmp/x/last.txt");
  assert.ok(args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(!args.includes("-s"));
});

test("without bypass, extra writable roots survive both a fresh run and a resume", () => {
  const sandboxed = cfg({ permissionMode: "default", addDirs: ["/opt/coach-data"] } as Partial<BotConfig>);
  const fresh = buildArgs(sandboxed, undefined, "/tmp/x/last.txt");
  assert.deepEqual([fresh[fresh.indexOf("-s")], fresh[fresh.indexOf("-s") + 1]], ["-s", "workspace-write"]);
  assert.deepEqual(
    [fresh[fresh.indexOf("--add-dir")], fresh[fresh.indexOf("--add-dir") + 1]],
    ["--add-dir", "/opt/coach-data"]
  );

  const resumed = buildArgs(sandboxed, undefined, "/tmp/x/last.txt", "019ff234-5b77-7883-aa56-519d3fc381a3");
  assert.ok(!resumed.includes("-s"), "resume has no -s");
  assert.ok(!resumed.includes("--add-dir"), "resume has no --add-dir");
  assert.ok(resumed.includes('sandbox_mode="workspace-write"'));
  assert.ok(resumed.includes('sandbox_workspace_write.writable_roots=["/opt/coach-data"]'));
});

test("system_prompt rides in the prompt, since Codex has no flag for it", () => {
  assert.equal(
    composePrompt("Reply in Russian.", "как дела"),
    "Reply in Russian.\n\n---\n\nкак дела"
  );
  // Nothing configured — the message must arrive untouched.
  assert.equal(composePrompt(undefined, "как дела"), "как дела");
  assert.equal(composePrompt("   ", "как дела"), "как дела");
});

test("thread id is found by shape, whatever the event is called", () => {
  assert.equal(
    extractThreadId({ type: "thread.started", thread_id: "019ff234-5b77-7883-aa56-519d3fc381a3" }),
    "019ff234-5b77-7883-aa56-519d3fc381a3"
  );
  // The pre-rename shape, and a nested one, must both still work.
  assert.equal(
    extractThreadId({ msg: { type: "session_configured", session_id: "019ff232-ec51-7911-88fa-b9a476aeb660" } }),
    "019ff232-ec51-7911-88fa-b9a476aeb660"
  );
  assert.equal(extractThreadId({ type: "turn.started" }), undefined);
  // A non-UUID id is not an id we can resume with.
  assert.equal(extractThreadId({ thread_id: "latest" }), undefined);
  assert.equal(extractThreadId("thread.started"), undefined);
});

test("named failures: not logged in and quota spent", () => {
  const auth = describeCodexFailure(
    "failed to connect to websocket: HTTP error: 401 Unauthorized, url: wss://api.openai.com/v1/responses"
  );
  assert.match(String(auth), /codex login --device-auth/);

  const quota = describeCodexFailure("You have hit your usage limit for this window.");
  assert.match(String(quota), /лимит Codex/);
  assert.match(String(quota), /\/model/);

  assert.equal(describeCodexFailure("some unrelated crash"), null);
  assert.equal(describeCodexFailure(""), null);
});

test("a dead thread is recognised so it can be dropped", () => {
  assert.equal(isResumeFailure("Error: session not found"), true);
  assert.equal(isResumeFailure("failed to resume thread"), true);
  assert.equal(isResumeFailure("network unreachable"), false);
  assert.equal(isResumeFailure(""), false);
});
