// tsc пишет dist/bin/cli.js с правами 0644, а npm выставляет бит только когда
// сам создаёт симлинк в node_modules/.bin. При переустановке пакета поверх уже
// существующего симлинка бит не выставляется, и systemd падает с
// "claude-telegram: Permission denied" (exit 127) — так лёг живой бот после
// обновления зависимости. Выставляем бит на этапе сборки.
import { chmod, stat } from "node:fs/promises";

const target = new URL("../dist/bin/cli.js", import.meta.url);

try {
  await stat(target);
} catch {
  console.error("[build] dist/bin/cli.js не найден — сборка не дошла до конца?");
  process.exit(1);
}

await chmod(target, 0o755);
