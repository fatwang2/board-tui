import test from "node:test";
import assert from "node:assert/strict";
import { END, START, removeBlock, renderBlock, upsertBlock } from "../src/install.js";

test("upsertBlock and removeBlock preserve unrelated init.lua content", () => {
  const existing = `-- >>> other-plugin >>>\ndofile("/tmp/other.lua").setup({})\n-- <<< other-plugin <<<\n`;
  const block = renderBlock({ luaPath: "/tmp/board-tui/lua/board.lua", bin: ["/usr/bin/node", "/tmp/board-tui/bin/board-tui.js"] });

  const added = upsertBlock(existing, block);
  assert.ok(added.includes("-- >>> other-plugin >>>"));
  assert.ok(added.includes(START));
  assert.ok(added.includes(END));

  const updatedBlock = renderBlock({ luaPath: "/new/board.lua", bin: ["/usr/bin/node", "/new/board-tui.js"] });
  const updated = upsertBlock(added, updatedBlock);
  assert.equal(updated.split(START).length - 1, 1);
  assert.ok(updated.includes("/new/board.lua"));

  const { content, removed } = removeBlock(updated);
  assert.equal(removed, true);
  assert.ok(content.includes("-- >>> other-plugin >>>"));
  assert.ok(!content.includes(START));
});
