import test from "node:test";
import assert from "node:assert/strict";

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { chmodSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scriptPath = path.join(repoRoot, "scripts", "wsl-bootstrap.sh");

function makeTempDir(label) {
  return mkdtempSync(path.join(os.tmpdir(), `orca-wsl-bootstrap-${label}-`));
}

function writeFile(file, contents) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents, { encoding: "utf8", mode: 0o755 });
}

function writeExecutable(file, contents) {
  writeFile(file, contents);
  chmodSync(file, 0o755);
}

function writeNodeRuntime(prefixDir, version) {
  mkdirSync(prefixDir, { recursive: true });
  writeExecutable(path.join(prefixDir, "node"), [
    "#!/bin/sh",
    'if [ "$1" = --version ]; then',
    `  echo v${version}.0.0`,
    "  exit 0",
    "fi",
    'exec "$ORCA_TEST_NODE" "$@"',
    "",
  ].join("\n"));
  writeExecutable(path.join(prefixDir, "npm"), [
    "#!/bin/sh",
    'if [ "$1" = prefix ] && [ "$2" = -g ]; then',
    '  node_path=$(command -v node 2>/dev/null || true)',
    '  if [ -n "$node_path" ]; then',
    '    dirname "$node_path"',
    "    exit 0",
    "  fi",
    "  exit 1",
    "fi",
    'printf "%s\\n" "$*" >> "$ORCA_TEST_NPM_LOG"',
    'if [ "${ORCA_TEST_NPM_FAIL_FIRST:-0}" = 1 ] && [ ! -f "${ORCA_TEST_NPM_DONE}" ]; then',
    "  touch \"$ORCA_TEST_NPM_DONE\"",
    "  echo npm failed once",
    "  exit 1",
    "fi",
    'node_path=$(command -v node 2>/dev/null || true)',
    'if [ -z "$node_path" ]; then',
    "  exit 1",
    "fi",
    'prefix=$(dirname "$node_path")',
    'mkdir -p "$prefix"',
    'cat > "$prefix/pi" <<\'PI\'',
    "#!/bin/sh",
    'if [ "$1" = --version ]; then',
    "  echo fake-pi-1.2.3",
    "  exit 0",
    "fi",
    "exit 0",
    "PI",
    'chmod +x "$prefix/pi"',
    "exit 0",
    "",
  ].join("\n"));
}

function writeFakeNvm(nvmDir, { defaultVersion = null } = {}) {
  mkdirSync(nvmDir, { recursive: true });
  if (defaultVersion !== null) {
    mkdirSync(path.join(nvmDir, "alias"), { recursive: true });
    writeFileSync(path.join(nvmDir, "alias", "default"), `${defaultVersion}\n`, "utf8");
    writeNodeRuntime(path.join(nvmDir, "versions", "node", `v${defaultVersion}.0.0`, "bin"), defaultVersion);
  }

  writeExecutable(path.join(nvmDir, "nvm.sh"), [
    "#!/bin/sh",
    "nvm() {",
    '  if [ "$1" = use ]; then',
    '    version=$2',
    '    if [ "$version" = default ]; then',
    '      alias_file=$NVM_DIR/alias/default',
    '      if [ ! -r "$alias_file" ]; then',
    '        return 1',
    "      fi",
    '      version=$(cat "$alias_file")',
    "    fi",
    '    version_dir=$NVM_DIR/versions/node/v$version.0.0/bin',
    '    if [ ! -d "$version_dir" ]; then',
    '      echo "N/A: version $version is not installed" >&2',
    "      return 1",
    "    fi",
    '    case ":$PATH:" in',
    '      *":$version_dir:"*) ;;',
    '      *) PATH="$version_dir:$PATH" ;;',
    "    esac",
    "    export PATH",
    "    return 0",
    "  fi",
    '  if [ "$1" = install ]; then',
    '    version=$2',
    '    mirror=${NVM_NODEJS_ORG_MIRROR:-none}',
    '    printf "%s %s\\n" "$mirror" "$2" >> "$ORCA_TEST_NVM_LOG"',
    '    if [ "${ORCA_TEST_NVM_INSTALL_MODE:-ok}" = fail-first ] && [ ! -f "${ORCA_TEST_NVM_DONE}" ]; then',
    "      touch \"$ORCA_TEST_NVM_DONE\"",
    "      return 1",
    "    fi",
    '    if [ "${ORCA_TEST_NVM_INSTALL_MODE:-ok}" = fail ]; then',
    "      return 1",
    "    fi",
    '    if [ "$2" != 22 ]; then',
    "      return 1",
    "    fi",
    '    version_dir=$NVM_DIR/versions/node/v$version.0.0/bin',
    '    mkdir -p "$version_dir"',
    '    cat > "$version_dir/node" <<\'NODE\'',
    "#!/bin/sh",
    'if [ "$1" = --version ]; then',
    "  echo v22.0.0",
    "  exit 0",
    "fi",
    'exec "$ORCA_TEST_NODE" "$@"',
    "NODE",
    'cat > "$version_dir/npm" <<\'NPM\'',
    "#!/bin/sh",
    'if [ "$1" = prefix ] && [ "$2" = -g ]; then',
    '  node_path=$(command -v node 2>/dev/null || true)',
    '  if [ -n "$node_path" ]; then',
    '    dirname "$node_path"',
    "    exit 0",
    "  fi",
    "  exit 1",
    "fi",
    'printf "%s\\n" "$*" >> "$ORCA_TEST_NPM_LOG"',
    'node_path=$(command -v node 2>/dev/null || true)',
    'if [ -z "$node_path" ]; then',
    "  exit 1",
    "fi",
    'prefix=$(dirname "$node_path")',
    'mkdir -p "$prefix"',
    'cat > "$prefix/pi" <<\'PI\'',
    "#!/bin/sh",
    'if [ "$1" = --version ]; then',
    "  echo fake-pi-1.2.3",
    "  exit 0",
    "fi",
    "exit 0",
    "PI",
    'chmod +x "$prefix/pi"',
    "exit 0",
    "NPM",
    'chmod +x "$version_dir/node" "$version_dir/npm"',
    "    return 0",
    "  fi",
    '  if [ "$1" = alias ] && [ "$2" = default ]; then',
    '    mkdir -p "$NVM_DIR/alias"',
    '    printf "%s\\n" "$3" > "$NVM_DIR/alias/default"',
    "    return 0",
    "  fi",
    "  return 1",
    "}",
    'if [ -r "$NVM_DIR/alias/default" ]; then',
    "  nvm use default >/dev/null 2>&1 || true",
    "fi",
    "",
  ].join("\n"));
}

function makeFakeBin(tempRoot, { includeNode = true, includeNpm = true, includePi = true, nvmTemplate = null } = {}) {
  const fakeBin = path.join(tempRoot, "bin");
  mkdirSync(fakeBin, { recursive: true });

  if (includeNode) {
    writeNodeRuntime(fakeBin, 22);
  }

  if (includePi) {
    writeExecutable(path.join(fakeBin, "pi"), [
      "#!/bin/sh",
      'if [ "$1" = --version ]; then',
      "  echo fake-pi-1.2.3",
      "  exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n"));
  }

  writeExecutable(path.join(fakeBin, "git"), [
    "#!/bin/sh",
    'state="$ORCA_TEST_GIT_CONFIG"',
    'if [ "$1" = clone ]; then',
    '  target=$1',
    '  shift',
    '  while [ "$#" -gt 0 ]; do',
    '    target=$1',
    '    shift',
    "  done",
    '  if [ -n "${ORCA_TEST_NVM_TEMPLATE:-}" ]; then',
    '    cp -R "$ORCA_TEST_NVM_TEMPLATE/." "$target/"',
    "    exit 0",
    "  fi",
    "  exit 1",
    "fi",
    'if [ "$1" = config ]; then',
    "  shift",
    '  if [ "$1" = --global ]; then',
    "    shift",
    '    if [ "$1" = --get ]; then',
    "      key=$2",
    '      grep "^$key=" "$state" 2>/dev/null | tail -n 1 | cut -d= -f2- || true',
    "      exit 0",
    "    fi",
    "    key=$1",
    "    value=$2",
    '    touch "$state"',
    '    grep -v "^$key=" "$state" > "$state.tmp" 2>/dev/null || true',
    '    printf "%s=%s\\n" "$key" "$value" >> "$state.tmp"',
    '    mv "$state.tmp" "$state"',
    "    exit 0",
    "  fi",
    "fi",
    "exit 0",
    "",
  ].join("\n"));

  writeExecutable(path.join(fakeBin, "curl"), "#!/bin/sh\nexit 0\n");

  return fakeBin;
}

function makeFakeRepo(tempRoot) {
  const repoDir = path.join(tempRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  const installLog = path.join(tempRoot, "install.log");
  writeExecutable(path.join(repoDir, "install.sh"), [
    "#!/bin/sh",
    'printf "install\\n" >> "$ORCA_TEST_INSTALL_LOG"',
    "",
  ].join("\n"));
  mkdirSync(path.join(repoDir, "scripts"), { recursive: true });
  copyFileSync(scriptPath, path.join(repoDir, "scripts", "wsl-bootstrap.sh"));
  chmodSync(path.join(repoDir, "scripts", "wsl-bootstrap.sh"), 0o755);
  return { repoDir, installLog };
}

function runBootstrap({ tempRoot, fakeBin, repoDir, args, wsl = true, env = {} }) {
  const bootstrapScript = path.join(repoDir, "scripts", "wsl-bootstrap.sh");
  const baseEnv = {
    HOME: tempRoot,
    PATH: `${fakeBin}:${process.env.PATH || "/usr/bin:/bin"}`,
    ORCA_WORKFLOW_WINDOWS_MOUNT: path.join(tempRoot, "testmnt"),
    ORCA_TEST_NODE: process.execPath,
    ORCA_TEST_FAKE_BIN: fakeBin,
    ORCA_TEST_NPM_LOG: path.join(tempRoot, "npm.log"),
    ORCA_TEST_NPM_DONE: path.join(tempRoot, "npm-done"),
    ORCA_TEST_NVM_LOG: path.join(tempRoot, "nvm.log"),
    ORCA_TEST_NVM_DONE: path.join(tempRoot, "nvm-done"),
    ORCA_TEST_INSTALL_LOG: path.join(tempRoot, "install.log"),
    ORCA_TEST_GIT_CONFIG: path.join(tempRoot, "git-config"),
    ...(wsl ? { WSL_DISTRO_NAME: "Ubuntu-Test" } : {}),
    ...env,
  };
  return spawnSync(bootstrapScript, args, {
    cwd: repoDir,
    env: baseEnv,
    encoding: "utf8",
  });
}

test("rejects a non-WSL environment", () => {
  const tempRoot = makeTempDir("non-wsl");
  const fakeBin = makeFakeBin(tempRoot);
  const { repoDir } = makeFakeRepo(tempRoot);

  const result = runBootstrap({ tempRoot, fakeBin, repoDir, args: [], wsl: false });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /当前不是 WSL 环境/);
});

test("rejects unknown arguments with usage", () => {
  const tempRoot = makeTempDir("unknown-arg");
  const fakeBin = makeFakeBin(tempRoot);
  const { repoDir } = makeFakeRepo(tempRoot);

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files", "--nope"],
  });

  assert.equal(result.status, 2);
  assert.match(result.stderr, /未知参数：--nope/);
  assert.match(result.stderr, /用法：/);
});

test("a Windows Pi triggers installation", () => {
  const tempRoot = makeTempDir("windows-pi");
  const fakeBin = makeFakeBin(tempRoot, { includePi: false });
  const { repoDir, installLog } = makeFakeRepo(tempRoot);
  const windowsDir = path.join(tempRoot, "testmnt", "windows");
  mkdirSync(windowsDir, { recursive: true });
  writeExecutable(path.join(windowsDir, "pi"), "#!/bin/sh\nexit 0\n");
  const piPath = path.join(windowsDir, "pi");
  const profile = path.join(tempRoot, ".profile");

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
    env: {
      PATH: `${fakeBin}:${windowsDir}:${process.env.PATH || "/usr/bin:/bin"}`,
      ORCA_TEST_WINDOWS_PI: piPath,
    },
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  assert.match(readFileSync(path.join(tempRoot, "npm.log"), "utf8"), /install -g @earendil-works\/pi-coding-agent/);
  assert.match(readFileSync(installLog, "utf8"), /install/);
  assert.match(readFileSync(profile, "utf8"), /orca-workflow/);
});

test("profile block is written only once across reruns", () => {
  const tempRoot = makeTempDir("path-idempotent");
  const fakeBin = makeFakeBin(tempRoot);
  const { repoDir } = makeFakeRepo(tempRoot);

  for (let index = 0; index < 2; index += 1) {
    const result = runBootstrap({
      tempRoot,
      fakeBin,
      repoDir,
      args: ["--tracker", "github"],
    });
    assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  }

  const profile = readFileSync(path.join(tempRoot, ".profile"), "utf8");
  const bashrc = readFileSync(path.join(tempRoot, ".bashrc"), "utf8");
  assert.equal(profile.match(/# >>> orca-workflow >>>/g).length, 1);
  assert.equal(bashrc.match(/# >>> orca-workflow >>>/g).length, 1);
});

test("cloned nvm provides node and pi in a clean login shell", () => {
  const tempRoot = makeTempDir("nvm-clean-shell");
  const nvmTemplate = path.join(tempRoot, "nvm-template");
  writeFakeNvm(nvmTemplate);
  const fakeBin = makeFakeBin(tempRoot, {
    includeNode: false,
    includeNpm: false,
    includePi: false,
    nvmTemplate,
  });
  const { repoDir } = makeFakeRepo(tempRoot);

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      ORCA_TEST_NVM_TEMPLATE: nvmTemplate,
    },
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  const profile = readFileSync(path.join(tempRoot, ".profile"), "utf8");
  assert.match(profile, /export NVM_DIR="\$\{NVM_DIR:-\$HOME\/\.nvm\}"/);
  assert.match(profile, /if \[ -s "\$NVM_DIR\/nvm\.sh" \]; then/);

  const cleanShell = spawnSync("env", [
    "-i",
    `HOME=${tempRoot}`,
    "PATH=/usr/bin:/bin",
    "bash",
    "-lc",
    "command -v node && command -v pi",
  ], { encoding: "utf8" });

  assert.equal(cleanShell.status, 0, [cleanShell.stdout, cleanShell.stderr].join("\n"));
  const commands = cleanShell.stdout.trim().split("\n");
  assert.equal(commands.length, 2);
  assert.match(commands[0], /\.nvm\/versions\/node\/v22\.0\.0\/bin\/node$/);
  assert.match(commands[1], /\.nvm\/versions\/node\/v22\.0\.0\/bin\/pi$/);
});

test("existing nvm default 18 is upgraded to 22", () => {
  const tempRoot = makeTempDir("nvm-default-18");
  writeFakeNvm(path.join(tempRoot, ".nvm"), { defaultVersion: 18 });
  const fakeBin = makeFakeBin(tempRoot, {
    includeNode: false,
    includeNpm: false,
    includePi: false,
  });
  const { repoDir } = makeFakeRepo(tempRoot);

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
    },
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  assert.equal(readFileSync(path.join(tempRoot, "nvm.log"), "utf8"), "none 22\n");
  assert.equal(
    readFileSync(path.join(tempRoot, ".nvm", "alias", "default"), "utf8"),
    "22\n",
  );
  assert.match(result.stdout, /Node：.*\.nvm\/versions\/node\/v22\.0\.0\/bin\/node/);
});

test("existing nvm default 24 is kept without installing", () => {
  const tempRoot = makeTempDir("nvm-default-24");
  writeFakeNvm(path.join(tempRoot, ".nvm"), { defaultVersion: 24 });
  const fakeBin = makeFakeBin(tempRoot, {
    includeNode: false,
    includeNpm: false,
    includePi: false,
  });
  const { repoDir } = makeFakeRepo(tempRoot);

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
    },
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  assert.equal(existsSync(path.join(tempRoot, "nvm.log")), false);
  assert.equal(
    readFileSync(path.join(tempRoot, ".nvm", "alias", "default"), "utf8"),
    "24\n",
  );
  assert.match(result.stdout, /Node：.*\.nvm\/versions\/node\/v24\.0\.0\/bin\/node/);
});

test("Node 22 installation retries through the Chinese mirror", () => {
  const tempRoot = makeTempDir("nvm-mirror-success");
  writeFakeNvm(path.join(tempRoot, ".nvm"), { defaultVersion: 18 });
  const fakeBin = makeFakeBin(tempRoot, {
    includeNode: false,
    includeNpm: false,
    includePi: false,
  });
  const { repoDir } = makeFakeRepo(tempRoot);

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      ORCA_TEST_NVM_INSTALL_MODE: "fail-first",
    },
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  const nvmCalls = readFileSync(path.join(tempRoot, "nvm.log"), "utf8").split("\n").filter(Boolean);
  assert.deepEqual(nvmCalls, ["none 22", "https://npmmirror.com/mirrors/node 22"]);
});

test("Node 22 mirror retry reports a Chinese network error", () => {
  const tempRoot = makeTempDir("nvm-mirror-failure");
  writeFakeNvm(path.join(tempRoot, ".nvm"), { defaultVersion: 18 });
  const fakeBin = makeFakeBin(tempRoot, {
    includeNode: false,
    includeNpm: false,
    includePi: false,
  });
  const { repoDir } = makeFakeRepo(tempRoot);

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
    env: {
      PATH: `${fakeBin}:/usr/bin:/bin`,
      ORCA_TEST_NVM_INSTALL_MODE: "fail",
    },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Node 22 安装失败/);
  assert.match(result.stderr, /请检查网络或代理/);
  const nvmCalls = readFileSync(path.join(tempRoot, "nvm.log"), "utf8").split("\n").filter(Boolean);
  assert.deepEqual(nvmCalls, ["none 22", "https://npmmirror.com/mirrors/node 22"]);
});

test("unwritable system npm prefix falls back to nvm", () => {
  const tempRoot = makeTempDir("system-prefix-unwritable");
  writeFakeNvm(path.join(tempRoot, ".nvm"));
  const fakeBin = makeFakeBin(tempRoot, {
    includeNode: false,
    includeNpm: false,
    includePi: false,
  });
  const systemNodeDir = path.join(tempRoot, "system-node");
  writeNodeRuntime(systemNodeDir, 22);
  chmodSync(systemNodeDir, 0o555);
  const { repoDir } = makeFakeRepo(tempRoot);

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
    env: {
      PATH: `${systemNodeDir}:${fakeBin}:/usr/bin:/bin`,
    },
  });
  chmodSync(systemNodeDir, 0o755);

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  assert.match(result.stdout, /Node：.*\.nvm\/versions\/node\/v22\.0\.0\/bin\/node/);
});

test("existing global git identity is preserved", () => {
  const tempRoot = makeTempDir("git-identity");
  const fakeBin = makeFakeBin(tempRoot);
  const { repoDir } = makeFakeRepo(tempRoot);
  const gitConfig = path.join(tempRoot, "git-config");
  writeFileSync(gitConfig, "user.name=Old Name\nuser.email=old@example.com\n");

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--name", "New Name", "--email", "new@example.com"],
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  assert.match(result.stdout, /保留已有 git user\.name：Old Name/);
  assert.match(result.stdout, /保留已有 git user\.email：old@example\.com/);
  const persisted = readFileSync(gitConfig, "utf8");
  assert.match(persisted, /user\.name=Old Name/);
  assert.match(persisted, /user\.email=old@example\.com/);
});

test("npm installation retries through the Chinese mirror", () => {
  const tempRoot = makeTempDir("npm-retry");
  const fakeBin = makeFakeBin(tempRoot, { includePi: false });
  const { repoDir } = makeFakeRepo(tempRoot);
  const hostPiDir = path.join(tempRoot, "testmnt", "host");
  writeExecutable(path.join(hostPiDir, "pi"), "#!/bin/sh\nexit 0\n");

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
    env: {
      PATH: `${fakeBin}:${hostPiDir}:${process.env.PATH || "/usr/bin:/bin"}`,
      ORCA_TEST_NPM_FAIL_FIRST: "1",
    },
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  const npmCalls = readFileSync(path.join(tempRoot, "npm.log"), "utf8").split("\n").filter(Boolean);
  assert.equal(npmCalls.length, 2);
  assert.match(npmCalls[0], /install -g @earendil-works\/pi-coding-agent/);
  assert.match(npmCalls[1], /install -g @earendil-works\/pi-coding-agent/);
  assert.match(npmCalls[1], /--registry=https:\/\/registry\.npmmirror\.com/);
});

test("Pi retry settings preserve unrelated keys and larger values", () => {
  const tempRoot = makeTempDir("pi-settings");
  const fakeBin = makeFakeBin(tempRoot);
  const { repoDir } = makeFakeRepo(tempRoot);
  const settingsPath = path.join(tempRoot, ".pi", "agent", "settings.json");
  mkdirSync(path.dirname(settingsPath), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({
    model: "glm",
    other: { kept: true },
    retry: { enabled: false, maxRetries: 20, baseDelayMs: 9000, kept: "yes" },
  }, null, 2));

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(settings.model, "glm");
  assert.deepEqual(settings.other, { kept: true });
  assert.deepEqual(settings.retry, {
    enabled: true,
    maxRetries: 20,
    baseDelayMs: 9000,
    kept: "yes",
  });
});

test("corrupt Pi settings are not overwritten", () => {
  const tempRoot = makeTempDir("corrupt-pi-settings");
  const fakeBin = makeFakeBin(tempRoot);
  const { repoDir } = makeFakeRepo(tempRoot);
  const settingsPath = path.join(tempRoot, ".pi", "agent", "settings.json");
  mkdirSync(path.dirname(settingsPath), { recursive: true });
  const corrupted = "{not-json\n";
  writeFileSync(settingsPath, corrupted);

  const result = runBootstrap({
    tempRoot,
    fakeBin,
    repoDir,
    args: ["--tracker", "files"],
  });

  assert.equal(result.status, 0, [result.stdout, result.stderr].join("\n"));
  assert.match(result.stderr, /settings\.json 不是有效 JSON/);
  assert.equal(readFileSync(settingsPath, "utf8"), corrupted);
});
