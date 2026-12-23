import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { trackedMkdtempSync } from "./helpers/tempdir.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { statusFlows } from "../skills/flow/flowctl.mjs";
import { fakeGithub } from "./helpers/fake-github.mjs";

function json(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
}

const runList = json("orca-run-list-flow.json");
const runShow = json("orca-run-show-flow.json");
const terminals = json("orca-terminal-list-flow.json");
const testState = trackedMkdtempSync(join(tmpdir(), "flow-rebase-state-"));
process.env.XDG_STATE_HOME = testState;
let fakeRepoSequence = 0;

test("真实 git rebase 冲突中的 Flow worktree 不会被误报为已中断", async () => {
  const root = realpathSync(trackedMkdtempSync(join(tmpdir(), "flow-rebase-")));
  const main = join(root, "main"), worktree = join(root, "flow-7");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_EDITOR: "true" };
  const sh = (cwd, ...args) =>
    execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe", env }).toString();
  try {
    execFileSync("git", ["init", "-q", "-b", "main", main], { stdio: "pipe", env });
    sh(main, "remote", "add", "origin", "https://github.com/example/rebase.git");
    sh(main, "config", "user.email", "t@t");
    sh(main, "config", "user.name", "t");
    writeFileSync(join(main, "f"), "base\n");
    sh(main, "add", "f");
    sh(main, "commit", "-qm", "base");
    sh(main, "worktree", "add", "-q", "-b", "flow-7", worktree);
    writeFileSync(join(worktree, "f"), "flow\n");
    sh(worktree, "commit", "-qam", "flow change");
    writeFileSync(join(main, "f"), "main\n");
    sh(main, "commit", "-qam", "main change");
    try {
      sh(worktree, "rebase", "main");
      assert.fail("rebase 应停在冲突上");
    } catch {
      /* 冲突让 rebase 停在 detached HEAD，这正是要复现的状态。 */
    }
    const porcelain = sh(main, "worktree", "list", "--porcelain");
    const stanza = porcelain.slice(porcelain.indexOf(`worktree ${worktree}`));
    assert.equal(stanza.includes("detached"), true);
    assert.equal(stanza.includes("branch"), false);

    const issue = {
      number: 7, title: "T", url: "u",
      labels: ["flow:fix", "flow:active", "stage:implement"],
    };
    const github = fakeGithub({
      owner: "example",
      name: `test${++fakeRepoSequence}`,
      issues: [issue],
    });
    const gh = async (args, options = {}) => github.gh(args, options);
    gh.fetch = github.fetch;
    const io = {
      git: async (args) => sh(main, ...args),
      orca: async (command, args) => {
        if (command === "orchestration" && args[0] === "run-list") return runList;
        if (command === "orchestration" && args[0] === "run-show") return runShow;
        if (command === "terminal" && args[0] === "list") return args[2] === `path:${worktree}` ? terminals : { terminals: [] };
        return {};
      },
      gh,
    };
    const [line] = await statusFlows([issue], io);
    assert.equal(line.includes("Coordinator 在线"), true);
    assert.equal(line.includes("已中断"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(existsSync(root), false);
});
