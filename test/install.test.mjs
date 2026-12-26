import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { trackedMkdtemp } from "./helpers/tempdir.mjs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MATTPCCOCK_SKILLS, runInstall } from "../skills/flow/flowctl.mjs";
import { ROUTE_TABLE_TEXT } from "./helpers/routes.mjs";

const flowctl = path.resolve("skills/flow/flowctl.mjs");
const ROUTE_TABLE = ROUTE_TABLE_TEXT;

async function git(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`));
    });
  });
}

async function gitOutput(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`));
    });
  });
}

async function commandStubs(root, { authStatusFails = false, catalogFails = false } = {}) {
  const bin = path.join(root, "bin");
  const orca = path.join(bin, "orca");
  const gh = path.join(bin, "gh");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(orca, [
    "#!/bin/sh",
    'case "$*" in',
    '  "agent installed --json") echo \'{"ok":true,"result":{"agents":[{"id":"claude"},{"id":"codex"},{"id":"pi"}]}}\' ;;',
    '  "agent models --agent "*)',
    "    if [ \"$catalog_fails\" = yes ]; then echo 'model catalog unavailable' >&2; exit 3; fi",
    '    case "$*" in',
    '      "agent models --agent claude --json") echo \'{"ok":true,"result":{"agent":"claude","models":[{"id":"sonnet","efforts":[{"value":"low"},{"value":"medium"},{"value":"high"}]},{"id":"opus","efforts":[{"value":"low"},{"value":"medium"},{"value":"high"}]}]}}\' ;;',
    '      "agent models --agent codex --json") echo \'{"ok":true,"result":{"agent":"codex","models":[{"id":"glm-5.3","isDefault":true,"efforts":[{"value":"low"},{"value":"high"},{"value":"max"}]}]}}\' ;;',
    '      "agent models --agent pi --json") echo \'pi catalog unavailable\' >&2; exit 3 ;;',
    "    esac",
    "    ;;",
    '  "repo show --repo path:"*) echo \'{"ok":true,"result":{}}\' ;;',
    "  *) echo 'unexpected orca call: '$* >&2; exit 2 ;;",
    "esac",
    "",
  ].join("\n"));
  await fs.writeFile(gh, [
    "#!/bin/sh",
    'case "$*" in',
    `  "auth status") ${authStatusFails ? 'echo "not logged in" >&2; exit 1 ;;' : ";;"}`,
    '  "label list --json name --limit 200") echo "[]" ;;',
    '  "label create "*) ;;',
    "  *) echo 'unexpected gh call: '$* >&2; exit 2 ;;",
    "esac",
    "",
  ].join("\n"));
  await Promise.all([fs.chmod(orca, 0o755), fs.chmod(gh, 0o755)]);
  return bin;
}

async function environment() {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-install-"));
  const home = path.join(root, "home");
  const config = path.join(root, "config");
  const external = path.join(root, "external");
  const plugin = path.join(root, "plugin-cache", "mattpocock-skills", "1.2.3");
  const pluginFile = path.join(home, ".claude", "plugins", "installed_plugins.json");
  await fs.mkdir(path.dirname(pluginFile), { recursive: true });
  await fs.mkdir(external, { recursive: true });
  await fs.mkdir(path.join(home, ".agents", "mattpocock-skills"), { recursive: true });
  for (const name of MATTPCCOCK_SKILLS) {
    await fs.mkdir(path.join(plugin, "skills", "mattpocock", name), { recursive: true });
  }
  await fs.writeFile(pluginFile, JSON.stringify({ plugins: { "mattpocock-skills@mattpocock": [{ installPath: plugin, version: "1.2.3" }] } }));
  return { root, home, config, external, plugin, pluginFile };
}

async function checkoutEnvironment() {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-install-checkout-"));
  const home = path.join(root, "home");
  const config = path.join(root, "config");
  const external = path.join(root, "external");
  const checkout = path.join(home, ".agents", "mattpocock-skills");
  await fs.mkdir(external, { recursive: true });
  for (const name of MATTPCCOCK_SKILLS) {
    await fs.mkdir(path.join(checkout, "skills", "mattpocock", name), { recursive: true });
  }
  await fs.writeFile(path.join(checkout, "skills", "mattpocock", "grilling", "SKILL.md"), "# grilling\n");
  await git(["init", "--initial-branch=main"], checkout);
  await git(["config", "user.email", "test@example.invalid"], checkout);
  await git(["config", "user.name", "Test"], checkout);
  await git(["add", "."], checkout);
  await git(["commit", "-m", "fixture"], checkout);
  return { root, home, config, external, checkout };
}

function run(args, env, cwd) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env, ...env };
    delete childEnv.FLOW_ROUTES_FILE;
    const child = spawn(process.execPath, [flowctl, ...args], { env: childEnv, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function targetRepository(root, origin) {
  const repo = path.join(root, "target");
  await fs.mkdir(repo, { recursive: true });
  await git(["init", "--initial-branch=main"], repo);
  await git(["remote", "add", "origin", origin], repo);
  await git(["config", "flow.tracker", "github"], repo);
  return repo;
}

async function repositoryAt(repo, origin) {
  await fs.mkdir(repo, { recursive: true });
  await git(["init", "--initial-branch=main"], repo);
  await git(["config", "user.name", "Test"], repo);
  await git(["config", "user.email", "test@example.invalid"], repo);
  await git(["remote", "add", "origin", origin], repo);
  await git(["config", "flow.tracker", "github"], repo);
  await fs.writeFile(path.join(repo, "README.md"), "# fixture\n");
  await git(["add", "README.md"], repo);
  await git(["commit", "--message", "initial"], repo);
  return repo;
}

async function recordingStubs(root, { repos = [] } = {}) {
  const bin = path.join(root, "bin");
  const orca = path.join(bin, "orca");
  const gh = path.join(bin, "gh");
  const log = path.join(root, "orca-calls.log");
  const registry = path.join(root, "orca-repos");
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(registry, `${repos.map((repo) => `path:${repo}`).join("\n")}\n`);
  await fs.writeFile(orca, [
    "#!/bin/sh",
    `echo "$*" >> ${JSON.stringify(log)}`,
    'case "$1:$2" in',
    '  agent:installed) echo \'{"ok":true,"result":{"agents":[{"id":"claude"},{"id":"codex"},{"id":"pi"}]}}\' ;;',
    '  agent:models)',
    '    case "$*" in',
    '      "agent models --agent claude --json") echo \'{"ok":true,"result":{"agent":"claude","models":[{"id":"sonnet","efforts":[{"value":"low"},{"value":"medium"},{"value":"high"}]},{"id":"opus","efforts":[{"value":"low"},{"value":"medium"},{"value":"high"}]}]}}\' ;;',
    '      "agent models --agent codex --json") echo \'{"ok":true,"result":{"agent":"codex","models":[{"id":"glm-5.3","isDefault":true,"efforts":[{"value":"low"},{"value":"high"},{"value":"max"}]}]}}\' ;;',
    '      "agent models --agent pi --json") echo \'pi catalog unavailable\' >&2; exit 3 ;;',
    "    esac",
    "    ;;",
    "  repo:show)",
    `    if grep -Fxq -- "$4" ${JSON.stringify(registry)}; then`,
    "      echo '{\"ok\":true,\"result\":{}}'",
    "    else",
    "      echo '{\"ok\":false,\"error\":{\"code\":\"repo_not_found\",\"message\":\"repo_not_found\"}}'",
    "      exit 1",
    "    fi",
    "    ;;",
    "  repo:list) " + `echo ${JSON.stringify(JSON.stringify({ ok: true, result: { repos: repos.map((repo) => ({ path: repo })) } }))}` + " ;;",
    "  repo:add) echo '{\"ok\":true,\"result\":{}}' ;;",
    "  *) echo 'unexpected orca call: '$* >&2; exit 2 ;;",
    "esac",
    "",
  ].join("\n"));
  await fs.writeFile(gh, [
    "#!/bin/sh",
    'case "$*" in',
    '  "auth status") ;;',
    '  "label list --json name --limit 200") echo "[]" ;;',
    '  "label create "*) ;;',
    "  *) echo 'unexpected gh call: '$* >&2; exit 2 ;;",
    "esac",
    "",
  ].join("\n"));
  await Promise.all([fs.chmod(orca, 0o755), fs.chmod(gh, 0o755)]);
  return { bin, log };
}

function isolatedGitConfig(root) {
  return {
    GIT_CONFIG_GLOBAL: path.join(root, "empty-git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

const GIT_IDENTITY = [
  ["user.name", "Test"],
  ["user.email", "test@example.invalid"],
];
const HTTPS_CREDENTIAL_HELPER = ["credential.https://github.com/example/x.git.helper", "!gh auth git-credential"];

function gitConfigEnv(entries) {
  const env = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

async function preflightInRepository(env, repo, gitEntries = GIT_IDENTITY, stubs = {}) {
  const { routeTable = ROUTE_TABLE, ...commandStubsOptions } = stubs;
  if (routeTable !== null) {
    const routes = path.join(env.config, "orca-workflow", "routes");
    await fs.mkdir(path.dirname(routes), { recursive: true });
    await fs.writeFile(routes, routeTable, "utf8");
  }
  const bin = await commandStubs(env.root, commandStubsOptions);
  await fs.writeFile(path.join(env.root, "empty-git-config"), "");
  return run(
    ["preflight"],
    {
      HOME: env.home,
      XDG_CONFIG_HOME: env.config,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      catalog_fails: commandStubsOptions.catalogFails ? "yes" : "no",
      ...isolatedGitConfig(env.root),
      ...gitConfigEnv(gitEntries),
    },
    repo,
  );
}

async function preflightWithRegistry(env, cwd, { gitEntries = GIT_IDENTITY, repos = [] } = {}) {
  const routes = path.join(env.config, "orca-workflow", "routes");
  await fs.mkdir(path.dirname(routes), { recursive: true });
  await fs.writeFile(routes, ROUTE_TABLE, "utf8");
  const { bin, log } = await recordingStubs(env.root, { repos });
  await fs.writeFile(path.join(env.root, "empty-git-config"), "");
  const result = await run(["preflight"], {
    HOME: env.home,
    XDG_CONFIG_HOME: env.config,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    ...isolatedGitConfig(env.root),
    ...gitConfigEnv(gitEntries),
  }, cwd);
  const calls = await fs.readFile(log, "utf8").catch(() => "");
  return { result, calls };
}

test("preflight asks for a Route preset when the Route table is missing", async () => {
  const env = await checkoutEnvironment();
  try {
    await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    const repo = await targetRepository(env.root, "git@github.com:example/x.git");
    const preflight = await preflightInRepository(env, repo, GIT_IDENTITY, { routeTable: null });
    const routes = path.join(env.config, "orca-workflow", "routes");

    assert.equal(preflight.code, 1);
    assert.equal(preflight.stderr, [
      `flowctl: Route table missing: ${routes}`,
      `fix: run node ${flowctl} setup (recommended); or ask the user to pick a Route preset and run: node ${flowctl} routes init <preset> [--codex-model <id>]`,
      "",
    ].join("\n"));
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight rejects a Route model that is not in the Orca catalog", async () => {
  const env = await checkoutEnvironment();
  try {
    await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    const repo = await targetRepository(env.root, "git@github.com:example/x.git");
    const preflight = await preflightInRepository(
      env,
      repo,
      GIT_IDENTITY,
      { routeTable: ROUTE_TABLE.replace("design = claude / opus / high", "design = claude / unknown") },
    );

    assert.equal(preflight.code, 1);
    assert.match(preflight.stderr, /flowctl: route design: agent "claude" does not have model "unknown"/);
    assert.match(
      preflight.stderr,
      new RegExp(`fix: run: node ${flowctl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} routes set design <agent> <model> \\[effort\\] \\(list choices: node .* routes menu --json\\)`),
    );
    assert.doesNotMatch(preflight.stderr, /routes set design claude unknown/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight rejects an unsupported Route effort", async () => {
  const env = await checkoutEnvironment();
  try {
    await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    const repo = await targetRepository(env.root, "git@github.com:example/x.git");
    const preflight = await preflightInRepository(
      env,
      repo,
      GIT_IDENTITY,
      { routeTable: ROUTE_TABLE.replace("coordinator = claude / sonnet / low", "coordinator = claude / sonnet / max") },
    );

    assert.equal(preflight.code, 1);
    assert.match(preflight.stderr, /flowctl: route coordinator: claude\/sonnet does not support effort "max"/);
    assert.match(preflight.stderr, /fix: run: node .* routes set coordinator claude sonnet \(list choices: node .* routes menu --json\)/);
    assert.doesNotMatch(preflight.stderr, /routes set coordinator claude sonnet \[effort\]/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight fails when the Orca model catalog cannot be read", async () => {
  const env = await checkoutEnvironment();
  try {
    await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    const repo = await targetRepository(env.root, "git@github.com:example/x.git");
    const preflight = await preflightInRepository(env, repo, GIT_IDENTITY, { catalogFails: true });

    assert.equal(preflight.code, 1);
    assert.match(preflight.stderr, /flowctl: cannot read the Orca model catalog: /);
    assert.match(preflight.stderr, /fix: start Orca and retry/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install creates, updates, is idempotent, and uninstall removes only owned links", async () => {
  const env = await environment();
  try {
    await fs.mkdir(path.join(env.home, ".agents", "skills"), { recursive: true });
    await fs.symlink(env.external, path.join(env.home, ".agents", "skills", "grilling"));
    const first = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(first.code, 0);
    assert.match(first.stdout, /create: .*\.claude\/skills\/flow/);
    assert.match(first.stdout, /update: .*\.agents\/skills\/grilling/);
    assert.match(first.stdout, /还没选 Tracker：在仓库里运行 \/flow tracker 选择 GitHub 或文件 Tracker/);
    assert.equal(await fs.readlink(path.join(env.home, ".agents", "skills", "grilling")), path.join(env.plugin, "skills", "mattpocock", "grilling"));
    const routes = path.join(env.config, "orca-workflow", "routes");
    await assert.rejects(fs.stat(routes));
    await fs.mkdir(path.dirname(routes), { recursive: true });
    await fs.writeFile(routes, ROUTE_TABLE_TEXT, "utf8");

    const second = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(second.code, 0);
    assert.equal(
      second.stdout.split("\n").filter((line) => line && !line.startsWith("skip:") && !line.startsWith("还没选 Tracker：")).length,
      0,
    );

    await fs.unlink(path.join(env.home, ".agents", "skills", "grilling"));
    await fs.symlink(env.external, path.join(env.home, ".agents", "skills", "grilling"));
    await fs.unlink(path.join(env.home, ".agents", "skills", "code-review"));
    await fs.symlink(
      path.join(env.home, ".agents", "mattpocock-skills", "skills", "mattpocock", "code-review"),
      path.join(env.home, ".agents", "skills", "code-review"),
    );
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
    await fs.stat(routes);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install asks the human for a Route preset instead of creating a Route table", async () => {
  const env = await environment();
  try {
    const result = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    const routes = path.join(env.config, "orca-workflow", "routes");
    const flowctlPath = path.resolve("skills/flow/flowctl.mjs");

    assert.equal(result.code, 0, result.stderr);
    assert.ok(
      result.stdout.endsWith(
        [
          `Route table not created: ${routes}`,
          `[人工] run node ${flowctlPath} setup (recommended); or ask the user to pick a Route preset and run: node ${flowctlPath} routes init <preset> [--codex-model <id>]`,
          "还没选 Tracker：在仓库里运行 /flow tracker 选择 GitHub 或文件 Tracker",
        ].join("\n") + "\n",
      ),
      result.stdout,
    );
    await assert.rejects(fs.stat(routes));
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install skips an existing Route table and leaves its contents unchanged", async () => {
  const env = await environment();
  try {
    const first = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(first.code, 0, first.stderr);
    const routes = path.join(env.config, "orca-workflow", "routes");
    await fs.mkdir(path.dirname(routes), { recursive: true });
    await fs.writeFile(routes, "coordinator = claude / sonnet / low\n", "utf8");

    const second = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });

    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, new RegExp(`^skip: ${routes.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
    assert.equal(await fs.readFile(routes, "utf8"), "coordinator = claude / sonnet / low\n");
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install asks for a default Tracker on a TTY and writes or skips the global config", async () => {
  const env = await environment();
  const previous = ["HOME", "XDG_CONFIG_HOME", "FLOW_ROUTES_FILE"].map((key) => [key, process.env[key]]);
  const output = [];
  const calls = [];
  try {
    process.env.HOME = env.home;
    process.env.XDG_CONFIG_HOME = env.config;
    process.env.FLOW_ROUTES_FILE = path.join(env.config, "orca-workflow", "routes");
    for (const choice of ["1", "2", "3"]) {
      await runInstall([], {
        stdin: { isTTY: true, async *[Symbol.asyncIterator]() { yield `${choice}\n`; } },
        stdout: { write: (text) => output.push(text) },
        git: async (args, options = {}) => {
          calls.push({ args, options });
          return "";
        },
      });
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(env.root, { recursive: true, force: true });
  }
  assert.match(output.join(""), /选择默认 Tracker：1\. 文件 Tracker（不用 GitHub，推荐）  2\. GitHub  3\. 先跳过/);
  assert.match(output.join(""), /Tracker：GitHub（全局）/);
  assert.match(output.join(""), /Tracker：文件 Tracker（全局）/);
  assert.equal(output.join("").split("还没选 Tracker：").length, 2);
  assert.deepEqual(calls, [
    { args: ["config", "--global", "flow.tracker", "files"], options: {} },
    { args: ["config", "--global", "flow.tracker", "github"], options: {} },
  ]);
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

test("install and preflight use the fixed checkout when the plugin registry is absent", async () => {
  const env = await checkoutEnvironment();
  try {
    const install = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(install.code, 0);
    for (const name of MATTPCCOCK_SKILLS) {
      assert.equal(await fs.readlink(path.join(env.home, ".agents", "skills", name)), path.join(env.checkout, "skills", "mattpocock", name));
    }

    const repo = await targetRepository(env.root, "https://github.com/example/x.git");
    const preflight = await preflightInRepository(env, repo, [...GIT_IDENTITY, HTTPS_CREDENTIAL_HELPER]);
    assert.equal(preflight.code, 0);
    assert.match(preflight.stdout, /preflight: ok/);
    assert.match(preflight.stderr, /mattpocock-skills checkout .* differs from UPSTREAM .*; smoke-test before relying on it/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight fails with a fix when git identity is missing", async () => {
  const env = await checkoutEnvironment();
  try {
    const install = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(install.code, 0);
    const repo = await targetRepository(env.root, "https://github.com/example/x.git");
    const preflight = await preflightInRepository(env, repo, []);
    assert.equal(preflight.code, 1);
    assert.match(preflight.stderr, /git identity is not configured/);
    assert.match(preflight.stderr, /fix: run: git config --global user\.name <name> && git config --global user\.email <email>/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight from a linked worktree resolves the main checkout and does not repo add", async () => {
  const env = await checkoutEnvironment();
  try {
    await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    const repo = await repositoryAt(path.join(env.root, "phys", "repo"), "git@github.com:example/x.git");
    const worktree = path.join(env.root, "phys", "workspaces", "guillemot");
    await git(["worktree", "add", worktree, "-b", "feature"], repo);
    const porcelain = await gitOutput(["worktree", "list", "--porcelain"], repo);
    const main = String(porcelain).split("\n")[0].slice("worktree ".length);
    const { result, calls } = await preflightWithRegistry(env, worktree, { repos: [main] });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /preflight: ok/);
    assert.equal(calls.includes(`repo show --repo path:${main} --json`), true);
    assert.equal(calls.includes("repo add"), false);
  } finally {
    await fs.rm(env.root, { recursive: true, force: true });
  }
});

test("preflight falls back to the current worktree when the main repository is bare", async () => {
  const env = await checkoutEnvironment();
  try {
    await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    const seed = path.join(env.root, "seed");
    await repositoryAt(seed, "git@github.com:example/x.git");
    const bare = path.join(env.root, "bare.git");
    await git(["clone", "--bare", seed, bare], env.root);
    await git(["config", "flow.tracker", "github"], bare);
    const worktree = path.join(env.root, "wt");
    await git(["worktree", "add", worktree, "main"], bare);
    const fallback = (await gitOutput(["rev-parse", "--show-toplevel"], worktree)).trim();
    const { result, calls } = await preflightWithRegistry(env, worktree, { repos: [fallback] });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /preflight: ok/);
    assert.equal(calls.includes(`repo show --repo path:${fallback} --json`), true);
    assert.equal(calls.includes("repo add"), false);
  } finally {
    await fs.rm(env.root, { recursive: true, force: true });
  }
});

test("preflight resolves a symlink-registered repo by realpath instead of repo add", async () => {
  const env = await checkoutEnvironment();
  try {
    await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    const repo = await repositoryAt(path.join(env.root, "phys", "repo"), "git@github.com:example/x.git");
    await fs.symlink(path.join(env.root, "phys"), path.join(env.root, "link"));
    const registered = path.join(env.root, "link", "repo");
    const { result, calls } = await preflightWithRegistry(env, repo, { repos: [registered] });

    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /preflight: ok/);
    assert.equal(calls.includes("repo list --json"), true);
    assert.equal(calls.includes("repo add"), false);
  } finally {
    await fs.rm(env.root, { recursive: true, force: true });
  }
});

test("preflight fails with a fix when an https origin has no credential helper", async () => {
  const env = await checkoutEnvironment();
  try {
    const install = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(install.code, 0);
    const repo = await targetRepository(env.root, "https://github.com/example/x.git");
    const preflight = await preflightInRepository(env, repo);
    assert.equal(preflight.code, 1);
    assert.match(preflight.stderr, /git has no credential helper for https:\/\/github\.com\/example\/x\.git/);
    assert.match(preflight.stderr, /fix: run: gh auth setup-git/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight accepts an ssh origin without a credential helper", async () => {
  const env = await checkoutEnvironment();
  try {
    const install = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(install.code, 0);
    const repo = await targetRepository(env.root, "git@github.com:example/x.git");
    const preflight = await preflightInRepository(env, repo);
    assert.equal(preflight.code, 0);
    assert.match(preflight.stdout, /preflight: ok/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight accepts an https origin with embedded credentials", async () => {
  const env = await checkoutEnvironment();
  try {
    const install = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(install.code, 0);
    const repo = await targetRepository(env.root, "https://user:secret@github.com/example/x.git");
    const preflight = await preflightInRepository(env, repo);
    assert.equal(preflight.code, 0);
    assert.match(preflight.stdout, /preflight: ok/);
    assert.doesNotMatch(preflight.stderr, /secret/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight fails when a username-only https origin has no credential helper", async () => {
  const env = await checkoutEnvironment();
  try {
    const install = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(install.code, 0);
    const repo = await targetRepository(env.root, "https://someuser@github.com/example/x.git");
    const preflight = await preflightInRepository(env, repo);
    assert.equal(preflight.code, 1);
    assert.match(preflight.stderr, /git has no credential helper for https:\/\/github\.com\/example\/x\.git/);
    assert.match(preflight.stderr, /fix: run: gh auth setup-git/);
    assert.doesNotMatch(preflight.stderr, /someuser@/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("preflight's gh auth fix includes git credential setup", async () => {
  const env = await checkoutEnvironment();
  try {
    const install = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(install.code, 0);
    const repo = await targetRepository(env.root, "https://github.com/example/x.git");
    const preflight = await preflightInRepository(
      env,
      repo,
      [...GIT_IDENTITY, HTTPS_CREDENTIAL_HELPER],
      { authStatusFails: true },
    );
    assert.equal(preflight.code, 1);
    assert.match(preflight.stderr, /gh auth status failed: not logged in/);
    assert.match(preflight.stderr, /fix: run: gh auth login, then gh auth setup-git/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install does not fall back to the checkout when the registry exists without the mattpocock entry", async () => {
  const env = await checkoutEnvironment();
  try {
    const registry = path.join(env.home, ".claude", "plugins", "installed_plugins.json");
    await fs.mkdir(path.dirname(registry), { recursive: true });
    await fs.writeFile(registry, JSON.stringify({ plugins: { "other@x": [{ installPath: "/nowhere", version: "0.0.0" }] } }));

    const result = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /cannot read installPath for mattpocock-skills@mattpocock from .*installed_plugins\.json/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install tolerates a checkout that is not a git repository and preflight warns about the sha", async () => {
  const env = await checkoutEnvironment();
  try {
    await fs.rm(path.join(env.checkout, ".git"), { recursive: true, force: true });
    const install = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });

    assert.equal(install.code, 0);
    for (const name of MATTPCCOCK_SKILLS) {
      assert.equal(
        await fs.readlink(path.join(env.home, ".agents", "skills", name)),
        path.join(env.checkout, "skills", "mattpocock", name),
      );
    }

    const repo = await targetRepository(env.root, "https://github.com/example/x.git");
    const preflight = await preflightInRepository(env, repo, [...GIT_IDENTITY, HTTPS_CREDENTIAL_HELPER]);
    assert.equal(preflight.code, 0);
    assert.match(preflight.stderr, /mattpocock-skills checkout unknown differs from UPSTREAM .*; smoke-test before relying on it/);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install reports a source-neutral error when the selected source path is missing", async () => {
  const env = await environment();
  try {
    await fs.rm(env.plugin, { recursive: true, force: true });
    const result = await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /mattpocock-skills source directory does not exist: /);
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("uninstall removes only checkout-owned mattpocock links", async () => {
  const env = await checkoutEnvironment();
  try {
    assert.equal((await run(["install"], { HOME: env.home, XDG_CONFIG_HOME: env.config })).code, 0);
    await fs.unlink(path.join(env.home, ".agents", "skills", "grilling"));
    await fs.symlink(env.external, path.join(env.home, ".agents", "skills", "grilling"));
    const uninstall = await run(["uninstall"], { HOME: env.home, XDG_CONFIG_HOME: env.config });
    assert.equal(uninstall.code, 0);
    assert.match(uninstall.stdout, /Route table kept: /);
    await assert.rejects(fs.readlink(path.join(env.home, ".claude", "skills", "flow")));
    await assert.rejects(fs.readlink(path.join(env.home, ".agents", "skills", "flow")));
    assert.equal(await fs.readlink(path.join(env.home, ".agents", "skills", "grilling")), env.external);
    for (const name of MATTPCCOCK_SKILLS.filter((skill) => skill !== "grilling")) {
      await assert.rejects(fs.readlink(path.join(env.home, ".agents", "skills", name)));
    }
  } finally {
    await fs.rm(env.root, { recursive: true });
  }
});

test("install clones and pins mattpocock-skills when neither source exists", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-install-missing-"));
  const home = path.join(root, "home");
  const config = path.join(root, "config");
  const routes = path.join(config, "orca-workflow", "routes");
  const previous = ["HOME", "XDG_CONFIG_HOME", "FLOW_ROUTES_FILE"].map((key) => [key, process.env[key]]);
  const calls = [];
  const output = [];
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = config;
    process.env.FLOW_ROUTES_FILE = routes;
    const git = async (args, options = {}) => {
      calls.push({ args, options });
      if (args[0] === "clone") {
        const checkout = args[2];
        for (const name of MATTPCCOCK_SKILLS) {
          await fs.mkdir(path.join(checkout, "skills", "mattpocock", name), { recursive: true });
        }
        return "";
      }
      if (args[0] === "checkout") return "";
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };
    await runInstall([], {
      stdin: { isTTY: false },
      stdout: { write: (text) => output.push(text) },
      git,
      platform: "linux",
    });

    const checkout = path.join(home, ".agents", "mattpocock-skills");
    const temporary = path.join(home, ".agents", `mattpocock-skills.tmp-${process.pid}`);
    const upstream = await fs.readFile(path.resolve("UPSTREAM"), "utf8");
    const sha = upstream.match(/^gitCommitSha=(.+)$/m)?.[1];
    assert.ok(sha);
    assert.deepEqual(calls.map(({ args }) => args[0]), ["clone", "checkout"]);
    assert.deepEqual(calls[0].args, ["clone", "https://github.com/mattpocock/skills", temporary]);
    assert.deepEqual(calls[1].args, ["checkout", sha]);
    assert.ok(calls[0].options.timeout >= 300_000);
    assert.ok(calls[1].options.timeout >= 300_000);
    assert.match(output.join(""), new RegExp(`create: ${checkout}（mattpocock-skills @ ${sha.slice(0, 7)}）`));
    for (const name of MATTPCCOCK_SKILLS) {
      assert.equal(
        await fs.readlink(path.join(home, ".agents", "skills", name)),
        path.join(checkout, "skills", "mattpocock", name),
      );
    }
    await assert.rejects(fs.stat(temporary));
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("install cleans its temporary clone and reports the git failure when cloning fails", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-install-clone-failure-"));
  const home = path.join(root, "home");
  const config = path.join(root, "config");
  const routes = path.join(config, "orca-workflow", "routes");
  const previous = ["HOME", "XDG_CONFIG_HOME", "FLOW_ROUTES_FILE"].map((key) => [key, process.env[key]]);
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = config;
    process.env.FLOW_ROUTES_FILE = routes;
    const git = async (args) => {
      if (args[0] !== "clone") throw new Error(`unexpected git call: ${args.join(" ")}`);
      await fs.mkdir(path.join(args[2], "partial"), { recursive: true });
      throw new Error("offline fixture");
    };
    await assert.rejects(
      runInstall([], { stdin: { isTTY: false }, stdout: { write: () => {} }, git, platform: "linux" }),
      (error) => {
        assert.match(error.message, /no mattpocock-skills source: .* are both missing: offline fixture/);
        assert.match(
          error.fix,
          /install the Claude plugin, or run: git clone https:\/\/github\.com\/mattpocock\/skills/,
        );
        assert.match(error.fix, /checkout /);
        return true;
      },
    );
    await assert.rejects(fs.stat(path.join(home, ".agents", `mattpocock-skills.tmp-${process.pid}`)));
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("install refuses to clone mattpocock-skills without an UPSTREAM sha", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-install-no-sha-"));
  const home = path.join(root, "home");
  const config = path.join(root, "config");
  const routes = path.join(config, "orca-workflow", "routes");
  const previous = ["HOME", "XDG_CONFIG_HOME", "FLOW_ROUTES_FILE"].map((key) => [key, process.env[key]]);
  try {
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = config;
    process.env.FLOW_ROUTES_FILE = routes;
    await assert.rejects(
      runInstall([], {
        stdin: { isTTY: false },
        stdout: { write: () => {} },
        git: async (args) => {
          throw new Error(`unexpected git call: ${args.join(" ")}`);
        },
        platform: "linux",
        upstreamSha: null,
      }),
      (error) => {
        assert.match(error.message, /are both missing: UPSTREAM has no gitCommitSha/);
        assert.match(error.fix, /checkout unknown/);
        return true;
      },
    );
    await assert.rejects(fs.stat(path.join(home, ".agents", `mattpocock-skills.tmp-${process.pid}`)));
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("install refuses to run on native Windows and points to the WSL guide", async () => {
  const root = await trackedMkdtemp(path.join(os.tmpdir(), "flow-install-win32-"));
  const home = path.join(root, "home");
  const previous = process.env.HOME;
  try {
    process.env.HOME = home;
    await assert.rejects(
      runInstall([], {
        git: async (args) => {
          throw new Error(`unexpected git call: ${args.join(" ")}`);
        },
        platform: "win32",
      }),
      (error) => {
        assert.match(error.message, /native Windows is not supported: run install inside a WSL2 distribution/);
        assert.match(error.message, /docs\/setup\/windows\.md/);
        return true;
      },
    );
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});
