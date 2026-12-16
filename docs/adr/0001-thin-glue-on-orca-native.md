---
status: accepted
---

# 薄胶水：建在 Orca 原生编排上，人守 Gate，不做无人值守落地

前身 implement-spec-split 涨到约 9.4 万行、1299 个提交，每次改动的验证成本压垮了开发。根因有五条：追求无人值守的通宵自动落地（自动拍板、停车分类、keeper/sweep、守卫 hook）；不信任便宜编排者，于是用 bash 脚本和 hook 把一切硬控；自建了 Orca 后来原生提供的东西（启动器档案、派发、回执解析、认领、worktree 清理）；模型切换演化三代且背着迁移代码；范围外扩到 Windows、wayfinder 地图、批量波次、看板、release。决定（2026-12-16）从零重写为一层薄胶水：

- 状态与生命周期全交给 Orca 原生 orchestration（run / task / worker-start `--agent --model --effort` / gate），本项目不自存状态、不做清理守护。
- 各 Stage 做什么直接用 mattpocock skills（作为依赖，不 fork）。
- Coordinator 用便宜模型，只派发、等待、转交、开 Gate，不做判断；安全来自它的工作里没有判断，而不是白名单加 hook。
- 人守两个 Gate：确认规格、合并前。不自动合并 main。
- v1 范围：功能 Flow（grill → to-spec → to-tickets → 实现 → 审查 → 修复循环 → 合并前停下）和诊断 Flow；只支持 macOS；规格和票放 GitHub Issues。
- 复杂度预算：胶水代码（不含技能 markdown）总量约 1500 行以内；验收方式是一个真实小功能端到端跑通，不建 fake-orca 测试矩阵。

## Considered Options

- **在旧仓库上做减法**：否决。复杂度长在跨脚本的契约上，删一块要改一圈测试，减法的验证成本和加法一样高。
- **保留无人值守落地**：否决。它是旧项目最大的复杂度来源，合并前停一次的成本远低于维护自动拍板规则。

## Consequences

- 「Claude harness 跑 GLM」（claude-glm、claude-flash）这类组合不再支持，便宜模型走 Orca 原生支持的 agent（codex 的 glm-5.3/5.4、deepseek-flash 等）；Orca 支持新组合时只改 Route table。
- codex Worker 默认读不到 Claude 插件里的 mattpocock skills，安装时要软链进 `~/.agents/skills`。
- 超出预算就是该停下来重新审视的信号，不是该加测试的信号。
