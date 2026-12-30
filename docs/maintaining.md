# 维护说明

这篇给修改 orca-workflow 本身的人和 agent；只想使用它的话不用读。设计决定在 [adr/](adr/)，词汇在 [GLOSSARY.md](../GLOSSARY.md)。

## 开发环境

新 clone 先启用仓库自带的 hook，提交前会跑 L0 测试和预算检查：

```sh
git config core.hooksPath .githooks
```

`install.sh` 和 `uninstall.sh` 只是 `flowctl install` / `flowctl uninstall` 的薄包装；没有清理旧版本的模式。

## Maintenance

The L2/L3 toy repository defaults to `/Volumes/Datas/orca/orca-workflow-toy`
(`allanpk716/orca-workflow-toy`, private). Prepare it with
`gh repo clone allanpk716/orca-workflow-toy /Volumes/Datas/orca/orca-workflow-toy`,
or export `FLOW_E2E_TOY_REPO=<another clone path>` on machines that keep it
elsewhere. L2/L3 preflight the clone and explain how to prepare it when the
path is missing; `npm run file-smoke` needs no toy repository. Verification layers:
`node --test 'test/*.test.mjs'` (L0), `npm run contract`, `npm run try -- <stage>` (L2),
`npm run smoke` (L3 GitHub), `npm run file-smoke` (L3 file mode), and
`node skills/flow/flowctl.mjs verify [base]`
(selects a layer from the diff; L2/L3 run one by one in a single background Orca tab).

Run `node --test 'test/*.test.mjs'` for L0 tests and
`node test/budget.mjs` for the budget check. Hard limits:

- Code (`skills/flow/flowctl.mjs`, `install.sh`, `uninstall.sh`): at most 5000
  lines total, with every line at most 120 Unicode characters. Keep one
  statement per line, except short guards such as `if (...) return x;`.
- Each `SKILL.md`: at most 150 lines.
- All markdown under `skills/`: at most 650 lines total (ADR 0018).

GitHub Actions runs the L0 tests and budget check on `ubuntu-latest` for every
PR and push to `main`; macOS remains covered by the local pre-commit hook.

When something goes wrong or a feature seems necessary, follow ADR 0004: first
delete something, second hand the rare case to a human Gate, and only last add
code or playbook text. Raising a limit requires an ADR first. Documentation is
limited to README, GLOSSARY, ADRs, each skill's `SKILL.md`, `docs/setup/`,
`docs/usage.md`, and this file. This file holds rules and commands only, not a
growing list of lessons learned.

## Not doing

- 按依赖并行实现、每票子 worktree、票分支合回与冲突 Worker（M2，ADR 0004）。
- `/flow merge` 合并队列、合并前同步 main。
- 自动合并到 main、无人值守落地、自动拍板。
- 原生 Windows（PowerShell/cmd）；自建 claude 启动器（claude-glm、claude-flash）不做；claude 接第三方厂商改走 Orca 设置的环境变量（ADR 0019）。
- 按仓库覆盖 Route；Route 到期、迁移、已验证目录。
- 部署、上线、发版；成本统计（只列 Route 和耗时）；复盘（需要时手动用 retro）；wayfinder 地图与批量规划；看板。
- 本项目自己的 release 流程。
- 经验堆积文件；文档范围见上文和 ADR 0004 的修订。

返回：[项目 README](../README.md)。
