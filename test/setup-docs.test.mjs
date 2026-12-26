import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const setupDirectory = path.join(repoRoot, "docs", "setup");

function markdownLinks(text) {
  return [...text.matchAll(/\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)]
    .map((match) => match[1])
    .filter((target) => !/^(https?:|mailto:|ftp:)/.test(target))
    .filter((target) => target !== "" && target !== "#");
}

test("README setup table links to existing files", async () => {
  const readme = await fs.readFile(path.join(repoRoot, "README.md"), "utf8");
  const section = readme.match(/## 开始使用\n\n([\s\S]*?)\n## /)?.[1];
  assert.ok(section, "README must have a 开始使用 section");
  const links = markdownLinks(section);

  assert.ok(links.length >= 3, "README setup table must contain file links");
  for (const link of links) {
    const target = path.resolve(repoRoot, link);
    await assert.doesNotReject(fs.stat(target), `README setup link must exist: ${link}`);
  }
});

test("all relative links in setup docs point to existing files", async () => {
  const documents = (await fs.readdir(setupDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name);

  assert.deepEqual(
    documents.sort(),
    [
      "README.md",
      "manual-install.md",
      "new-user-pi.md",
      "providers.md",
      "slots.md",
      "subscriptions.md",
      "troubleshooting.md",
      "windows.md",
    ],
  );

  for (const name of documents) {
    const text = await fs.readFile(path.join(setupDirectory, name), "utf8");
    for (const link of markdownLinks(text)) {
      const target = path.resolve(setupDirectory, link);
      await assert.doesNotReject(fs.stat(target), `${name} link must exist: ${link}`);
    }
  }
});
