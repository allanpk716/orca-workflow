import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("README's mattpocock prerequisite matches flowctl's registry-or-checkout precedence", async () => {
  const readme = await fsp.readFile(path.join(repoRoot, "README.md"), "utf8");
  const prerequisites = readme.match(/### 1\. Prerequisites\n\n\| Check \| Fix \|\n\|---\|---\|\n([\s\S]*?)\n\n/)?.[1];
  assert.ok(prerequisites, "README must keep a numbered prerequisites table");

  const row = prerequisites.split("\n").find((line) => line.includes("mattpocock-skills"));
  assert.ok(row, "prerequisites must include a mattpocock-skills source row");
  const [check, fix] = row.split("|").slice(1, 3).map((cell) => cell.trim());
  assert.ok(check && fix, "the mattpocock-skills row must have Check and Fix cells");

  assert.match(
    check,
    /if `~\/\.claude\/plugins\/installed_plugins\.json` exists it must list `mattpocock-skills@mattpocock`/,
  );
  assert.match(check, /otherwise `~\/\.agents\/mattpocock-skills` must be a checkout/);
  assert.match(fix, /registry file exists without the entry:.*plugin install mattpocock-skills@mattpocock/);
  assert.match(fix, /registry file absent:.*clone .*mattpocock-skills.*checkout/);
});
