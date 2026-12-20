import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readFile(relativePath) {
  return fsp.readFile(path.join(repoRoot, relativePath), "utf8");
}

async function readWslSection() {
  const readme = await readFile("README.md");
  const wslSection = readme.match(/### Windows \(WSL2\)\n\n([\s\S]*?)\n### Uninstall/)?.[1];
  assert.ok(wslSection, "README must have a Windows (WSL2) install section");
  return wslSection;
}

test("README's WSL checkout pins the UPSTREAM sha", async () => {
  const upstream = await readFile("UPSTREAM");
  const expectedSha = upstream.match(/^gitCommitSha=(.+)$/m)?.[1];
  assert.ok(expectedSha, "UPSTREAM must pin a mattpocock-skills gitCommitSha");

  const wslSection = await readWslSection();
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

test("README's WSL table keeps the field-acceptance prerequisites", async () => {
  const wslSection = await readWslSection();
  for (const text of [
    "gh auth setup-git",
    "~/.orca/cli/bin",
    "user.email",
    "check_for_update_on_startup = false",
  ]) {
    assert.ok(wslSection.includes(text), `WSL section must keep: ${text}`);
  }
});

test("README's WSL section covers codex invocation, config placement, fresh WSL, and GLM setup", async () => {
  const wslSection = await readWslSection();

  for (const text of [
    "$flow",
    "wsl --install -d Ubuntu-24.04",
    "first `[table]`",
    "model_provider",
    "model_catalog_json",
    "base_url",
    "wire_api",
    "env_key",
    "models.json",
    "ZAI_API_KEY",
  ]) {
    assert.ok(wslSection.includes(text), `WSL section must document: ${text}`);
  }

  const modelsJsonBullet = wslSection
    .split("\n")
    .find((line) => line.startsWith("- In `~/.codex/models.json`"));
  assert.ok(modelsJsonBullet, "GLM setup must have a models.json bullet");
  assert.match(
    modelsJsonBullet,
    /list both `glm-5\.3` and `glm-5\.3-flash`/,
    "the models.json bullet itself must name both GLM models",
  );
});

test("WSL verification records a main-reachable Flow identity and the first-test commit", async () => {
  const readme = await readFile("README.md");
  const adr = await readFile("docs/adr/0006-windows-via-wsl2.md");
  const retestRows = adr
    .split("\n")
    .filter((line) => line.startsWith("| NUC10 |") || line.startsWith("| train3060 |"));

  assert.match(
    readme,
    /Last verified: .*orca-workflow Flow #77 merge commit \(source branch `67592f6`\)/,
  );
  assert.equal(retestRows.length, 2);
  for (const row of retestRows) {
    assert.match(row, /Flow #77 merge commit \(source branch `67592f6`\)/);
  }
  assert.match(adr, /用时沿用首测（首测在 `947fcdd` 上完成）：/);
});

test("ADR records the repeated non-interactive PATH failure as proxy-chain noise", async () => {
  const adr = await readFile("docs/adr/0006-windows-via-wsl2.md");

  assert.match(
    adr,
    /非交互 shell 的 PATH[^\n]*代跑链路问题，不计入/,
  );
});
