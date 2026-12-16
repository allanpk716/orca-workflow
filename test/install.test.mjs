import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DEFAULT_ROUTES_TEXT, MATTPCCOCK_SKILLS } from "../skills/flow/flowctl.mjs";

const flowctl = path.resolve("skills/flow/flowctl.mjs");

async function environment() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flow-install-"));
  const home = path.join(root, "home");
  const config = path.join(root, "config");
  const external = path.join(root, "external");
  const plugin = path.join(root, "plugin-cache", "mattpocock-skills", "1.2.3");
  const pluginFile = path.join(home, ".claude", "plugins", "installed_plugins.json");
  await fs.mkdir(path.dirname(pluginFile), { recursive: true });
  await fs.mkdir(external, { recursive: true });
  for (const name of MATTPCCOCK_SKILLS) {
    await fs.mkdir(path.join(plugin, "skills", "mattpocock", name), { recursive: true });
  }
  await fs.writeFile(pluginFile, JSON.stringify({ plugins: { "mattpocock-skills@mattpocock": [{ installPath: plugin, version: "1.2.3" }] } }));
  return { root, home, config, external, plugin, pluginFile };
}

function run(args, env) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env, ...env };
    delete childEnv.FLOW_ROUTES_FILE;
    const child = spawn(process.execPath, [flowctl, ...args], { env: childEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("install creates, updates, is idempotent, and uninstall removes only owned links", async () => {
  const env = await environment();
  try {
    await fs.mkdir(path.join(env.home, ".agents", "skills"), { recursive: true });
    await fs.symlink(env.external, path.join(env.home, ".agents", "skills", "grilling"));
    const first = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(first.code, 0);
    assert.match(first.stdout, /create: .*\.claude\/skills\/flow/);
    assert.match(first.stdout, /update: .*\.agents\/skills\/grilling/);
    assert.equal(await fs.readlink(path.join(env.home, ".agents", "skills", "grilling")), path.join(env.plugin, "skills", "mattpocock", "grilling"));
    assert.equal(await fs.readFile(path.join(env.config, "orca-workflow", "routes"), "utf8"), DEFAULT_ROUTES_TEXT);

    const second = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(second.code, 0);
    assert.equal(second.stdout.split("\n").filter((line) => line && !line.startsWith("skip:")).length, 0);

    await fs.unlink(path.join(env.home, ".agents", "skills", "grilling"));
    await fs.symlink(env.external, path.join(env.home, ".agents", "skills", "grilling"));
    await fs.mkdir(path.join(env.home, ".agents", "skills", "real"));
    const uninstall = await run(["uninstall"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(uninstall.code, 0);
    assert.match(uninstall.stdout, /Route table kept: /);
    await assert.rejects(fs.readlink(path.join(env.home, ".claude", "skills", "flow")));
    await assert.rejects(fs.readlink(path.join(env.home, ".agents", "skills", "flow")));
    assert.equal(await fs.readlink(path.join(env.home, ".agents", "skills", "grilling")), env.external);
    for (const name of MATTPCCOCK_SKILLS.filter((skill) => skill !== "grilling")) {
      await assert.rejects(fs.readlink(path.join(env.home, ".agents", "skills", name)));
    }
    await fs.stat(path.join(env.home, ".agents", "skills", "real"));
    await fs.stat(path.join(env.config, "orca-workflow", "routes"));
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install refuses to overwrite a real file or directory", async () => {
  const env = await environment();
  try {
    await fs.mkdir(path.join(env.home, ".agents", "skills", "grilling"), { recursive: true });
    const result = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /refusing to overwrite real file or directory: .*\.agents\/skills\/grilling/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});
