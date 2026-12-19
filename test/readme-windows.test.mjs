import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readFile(relativePath) {
  return fsp.readFile(path.join(repoRoot, relativePath), "utf8");
}

test("README's WSL checkout pins the UPSTREAM sha", async () => {
  const readme = await readFile("README.md");
  const upstream = await readFile("UPSTREAM");
  const expectedSha = upstream.match(/^gitCommitSha=(.+)$/m)?.[1];
  assert.ok(expectedSha, "UPSTREAM must pin a mattpocock-skills gitCommitSha");

  const wslSection = readme.match(/### Windows \(WSL2\)\n\n([\s\S]*?)\n### Uninstall/)?.[1];
  assert.ok(wslSection, "README must have a Windows (WSL2) install section");
  const checkoutSha = wslSection.match(/git -C ~\/\.agents\/mattpocock-skills checkout ([0-9a-f]{40})/)?.[1];

  assert.equal(checkoutSha, expectedSha);
});

test("README requires Node 22 and steers WSL away from Ubuntu's apt Node 18", async () => {
  const readme = await readFile("README.md");
  const nodeRows = readme
    .split("\n")
    .filter((line) => /^\|(?: in WSL:)? `node --version`/.test(line));

  assert.equal(nodeRows?.length, 2);
  for (const row of nodeRows) {
    assert.match(row, /prints v22 or later/);
  }
  assert.match(nodeRows[1], /NodeSource|nvm/);
  assert.match(nodeRows[1], /do not use Ubuntu's apt `nodejs`/);
});
