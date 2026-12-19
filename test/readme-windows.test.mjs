import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readFile(relativePath) {
  return fsp.readFile(path.join(repoRoot, relativePath), "utf8");
}

test("README documents an agent-runnable Windows WSL2 install path without Claude Code", async () => {
  const readme = await readFile("README.md");
  const upstream = await readFile("UPSTREAM");
  const sha = upstream.match(/^gitCommitSha=(.+)$/m)?.[1];
  assert.ok(sha, "UPSTREAM must pin a mattpocock-skills gitCommitSha");

  assert.match(
    readme,
    /Written so an agent can run it top to bottom\.\s*macOS and Windows \+ WSL2\s*\(Ubuntu 24\.04\); native PowerShell\/cmd is unsupported\./,
  );

  const wslSection = readme.match(/### Windows \(WSL2\)\n\n([\s\S]*?)\n### Uninstall/)?.[1];
  assert.ok(wslSection, "README must have a Windows (WSL2) install section");
  assert.match(wslSection, /\| Check \| Fix \|/);
  assert.match(wslSection, /Orca for Windows/);
  assert.match(wslSection, /WSL2 host/);
  assert.match(wslSection, /`node --version`/);
  assert.match(wslSection, /`gh auth status`/);
  assert.match(wslSection, /`gh auth login`/);
  assert.match(wslSection, /codex CLI/);
  assert.match(wslSection, /`glm-5\.3-flash`/);
  assert.match(wslSection, /Claude Code is not required/);
  assert.match(wslSection, /WSL home directory/);
  assert.match(wslSection, /do not clone or move it under\s*`\/mnt\/c`/);
  assert.match(
    wslSection,
    /git clone https:\/\/github\.com\/mattpocock\/skills ~\/\.agents\/mattpocock-skills/,
  );
  assert.match(
    wslSection,
    new RegExp(`git -C ~/\\.agents/mattpocock-skills checkout ${sha}`),
  );
  assert.match(wslSection, /\.\/install\.sh/);
  assert.match(wslSection, /git config core\.hooksPath \.githooks/);
  assert.match(wslSection, /node skills\/flow\/flowctl\.mjs version/);
  assert.match(wslSection, /node --test 'test\/\*\.test\.mjs'/);
  assert.match(
    wslSection,
    /node ~\/orca-workflow\/skills\/flow\/flowctl\.mjs preflight/,
  );
  assert.match(
    wslSection,
    /node skills\/flow\/flowctl\.mjs routes set coordinator codex glm-5\.3-flash low/,
  );
  for (const stage of ["design", "review", "diagnose", "implement"]) {
    assert.match(
      wslSection,
      new RegExp(`node skills/flow/flowctl\\.mjs routes set ${stage} codex glm-5\\.3 high`),
    );
  }

  assert.match(
    readme,
    /GitHub Actions runs the L0 tests and budget check on `ubuntu-latest`/,
  );
  assert.match(readme, /原生 Windows（PowerShell\/cmd）/);
  assert.doesNotMatch(readme, /- Windows；/);
});
