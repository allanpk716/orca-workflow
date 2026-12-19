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
