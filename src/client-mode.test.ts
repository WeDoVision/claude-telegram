// Cover for client mode: the flag has to survive config loading, and the status
// message must not carry tool lines when it is on. The chat replies themselves
// live inside grammy handlers and are not reachable without a bot token, so the
// guard here is the seam they all read from.
//
//   npm test
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createActivityStatus } from "./activity.js";
import { loadConfig } from "./config.js";
import type { StreamJsonEvent } from "./types.js";

function configFile(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ct-client-mode-"));
  const path = join(dir, "claude-telegram.yaml");
  writeFileSync(path, `token: "123:abc"\nworkspace: "${dir}"\n${body}`);
  return path;
}

test("client_mode and greeting load from yaml, and default to off", () => {
  const on = loadConfig(
    configFile('client_mode: true\ngreeting: "Напиши, что поправить."\n')
  );
  assert.equal(on.clientMode, true);
  assert.equal(on.greeting, "Напиши, что поправить.");

  // An owner's own bot keeps the footer and the tool history it always had.
  const off = loadConfig(configFile(""));
  assert.equal(off.clientMode, false);
  assert.equal(off.greeting, undefined);
});

/** Collects what the status message would be edited to. */
function fakeApi(sent: string[]) {
  return {
    editMessageText: async (_chat: number, _msg: number, text: string) => {
      sent.push(text);
    },
  } as unknown as Parameters<typeof createActivityStatus>[0]["api"];
}

const toolEvent: StreamJsonEvent = {
  type: "assistant",
  message: {
    content: [
      { type: "tool_use", name: "Bash", input: { command: "git push origin main" } },
    ],
  },
};

const textEvent: StreamJsonEvent = {
  type: "assistant",
  message: { content: [{ type: "text", text: "готово" }] },
};

test("quiet status keeps the phase and drops every tool line", () => {
  const sent: string[] = [];
  const status = createActivityStatus({
    api: fakeApi(sent),
    chatId: 1,
    messageId: 2,
    quiet: true,
  });
  status.onEvent(toolEvent);
  status.onEvent(textEvent);
  status.stop();

  const snapshot = status.snapshot("🛑 Остановлено");
  assert.equal(snapshot.includes("git push"), false);
  assert.equal(snapshot.includes("Команда"), false);
  assert.equal(snapshot, "🛑 Остановлено");
});

test("without quiet the tool history is still recorded", () => {
  const sent: string[] = [];
  const status = createActivityStatus({
    api: fakeApi(sent),
    chatId: 1,
    messageId: 2,
  });
  status.onEvent(toolEvent);
  status.stop();

  assert.equal(status.snapshot().includes("git push origin main"), true);
});
