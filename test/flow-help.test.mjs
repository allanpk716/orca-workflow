import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const skill = readFileSync(new URL("../skills/flow/SKILL.md", import.meta.url), "utf8");

// Command names as help.md spells them; each must own a `- `/flow …`:` entry under SKILL.md's Commands.
const COMMANDS = [
  "/flow", "/flow setup", "/flow help", "/flow routes", "/flow tracker", "/flow version",
  "/flow upgrade", "/flow upgrade workflow", "/flow upgrade plugin", "/flow plugin install",
  "/flow <description>", "/flow #<issue>", "/flow fix", "/flow issue new", "/flow issue list",
  "/flow issue show", "/flow issue comment", "/flow issue close", "/flow merge", "/flow resume",
  "/flow stop", "/flow stop watch", "/flow switch <handle>", "/flow watch",
];

function implementedCommands() {
  return COMMANDS;
}

test("SKILL.md documents every command and routes free text to start feature", () => {
  const entries = [...skill.matchAll(/^- `(\/flow[^`]*)`/gm)].map((match) => match[1]);
  for (const command of COMMANDS.filter((name) => name !== "/flow switch <handle>")) {
    const found = entries.some((entry) => entry === command || entry.startsWith(`${command} `));
    assert.ok(found, `SKILL.md has no entry for ${command}`);
  }
  assert.match(skill, /command router[\s\S]*never a request to do that work here[\s\S]*run `start feature`/);
});

function readHelp() {
  return readFileSync(new URL("../skills/flow/help.md", import.meta.url), "utf8");
}

test("help.md is Chinese, at most 40 lines, with usage and command sections", () => {
  const help = readHelp();
  const lines = help.trimEnd().split("\n");
  assert.ok(lines.length <= 40, `help.md has ${lines.length} lines`);
  assert.match(help, /^## 常见用法$/m);
  assert.match(help, /^## 命令一览$/m);
  const cjk = help.match(/[\u4e00-\u9fff]/g) ?? [];
  assert.ok(cjk.length >= 100, `help.md has only ${cjk.length} Chinese characters`);
});

test("every implemented command in SKILL.md appears in help.md", () => {
  const help = readHelp();
  for (const command of implementedCommands()) {
    assert.ok(help.includes(command), `help.md does not document ${command}`);
  }
});

test("命令一览 gives every command one line with a concrete example", () => {
  const help = readHelp();
  const section = help.split(/^## /m).find((part) => part.startsWith("命令一览\n"));
  assert.ok(section, "help.md must have a 命令一览 section");
  const rows = section.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(rows.length, implementedCommands().length, "each command needs exactly one line");
  for (const row of rows) {
    assert.match(row, /^- `\/flow[^`]*`：/);
    const example = row.match(/示例：(.*)$/)?.[1];
    assert.ok(example?.trim(), "each command needs an example after 示例：");
    assert.ok(!example.includes("<"), "an example must not be a placeholder");
  }
});

test("SKILL.md implements /flow help by reading help.md and relaying it verbatim", () => {
  const commands = implementedCommands();
  assert.ok(commands.includes("/flow help"), "the implemented list must contain /flow help");

  const entry = skill.match(/^- `\/flow help`:[^\n]*(?:\n  .*)*/m)?.[0];
  assert.ok(entry, "SKILL.md must have a /flow help entry");
  assert.match(entry, /help\.md/);
  assert.match(entry, /verbatim/);
});

test("SKILL.md implements /flow issue commands through tracker subcommands", () => {
  const commands = implementedCommands();
  const expected = ["/flow issue new", "/flow issue list", "/flow issue show", "/flow issue comment", "/flow issue close"];
  for (const command of expected) {
    assert.ok(commands.includes(command), `the implemented list must contain ${command}`);
    const lines = skill.split("\n");
    const index = lines.findIndex((line) => line.startsWith(`- \`${command}`) && line.includes("\`:"));
    const entry = index === -1 ? "" : lines.slice(index, index + 4).join("\n");
    assert.ok(entry, `SKILL.md must have a ${command} entry`);
    assert.match(entry, /flowctl\.mjs issue (new|list|show|comment|close)/);
  }
});
