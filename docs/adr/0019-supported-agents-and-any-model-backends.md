---
status: accepted
---

# 支持 4 个 agent，每个 agent 都能接任意厂商的模型；由 setup 向导引导配置

ADR 0001 的原则是“Orca 原生支持什么就用什么”，并因此放弃了“Claude harness 跑 GLM”这一类组合。实际使用中出现了三类需求：用户自己想让讨论用 OpenAI 订阅、实现用 GLM；把 flow 推荐给别人时，对方用的可能是 Kimi、MiniMax 或 Qwen；新用户在 agent 和模型配置这一步就会卡住。Orca 1.4.321 内置约 40 个 agent 插槽，但只有一部分能在派活时指定模型（`supportsWorkerLaunchPreferences`），而且每家的配置方式都不同，“Orca 支持什么就用什么”对一般用户来说门槛太高。

2026-12-24 的实测（Orca 1.4.321、codex 0.177.4、Pi 1.11.0，GLM 在三个 agent 上都跑通）确认了以下事实：

- **claude**：Orca 设置 → Agents → Claude 里配的环境变量，在终端、Chat、worker-start、模型目录探测四条路径上都生效。用 `ANTHROPIC_BASE_URL` 加 key，再用 `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL` 把档位映射到厂商模型，Route 写 `claude / opus / high` 就会调用该厂商的模型。这些设置存在 Orca 的 SQLite profile-state 里，没有 CLI，Orca 运行时直接改库会被内存状态覆盖。
- **codex**：只支持 Responses 接口（`wire_api = "responses"`）。厂商写在 `~/.codex/config.toml` 的顶层 `model_provider`，模型目录写在 `model_catalog_json`（会替换掉内置目录）。provider 按进程选，Orca 不会给 worker 传 provider 或 profile。
- **pi**（`@earendil-works/pi-coding-agent`）：原生支持多家厂商，模型 id 写成 `provider/id`。Orca 通过 JSONL-RPC 的 `get_available_models` 读取模型目录，用 `set_model` / `set_thinking_level` 切换模型和思考强度，所以同一个 Flow 里不同 Stage 可以用不同厂商。
- **dsh**：只接 DeepSeek；模型和 effort 只有在 Chat 模式下才生效。
- 其余插槽（kimi、minimax-code、qwen-code 等）不支持派活时指定模型，没法写进 Route。

决定（2026-12-24，用户拍板）：

- **Supported agent**（支持的 agent）固定为 `claude`、`codex`、`pi`、`dsh`。Route 里写其他 agent 时，flow 直接报错，并提示改用哪个支持的 agent 来接对应厂商（例如“Kimi 请用 pi 接”）。
- **Agent backend**（agent 接哪家厂商）：claude 和 codex 都按插槽整体接一家（Anthropic / OpenAI 或任意兼容厂商）。pi 可以每条 Route 选一家。dsh 固定接 DeepSeek。同一个 claude 或 codex 插槽在不同 Stage 走不同厂商，要等 Orca 支持给每个 worker 单独配置 profile 或环境变量后再做，这次不做。
- **Route 格式**：用两侧带空格的 ` / ` 分隔 agent、模型、effort，模型 id 里可以有 `/`（例如 `pi / zai-coding-cn/glm-5.3 / high`）。不含 ` / ` 的旧写法继续按原规则解析。
- **Provider recipe**（厂商配方）：仓库里放一张数据表，每家厂商写明能接哪些 agent、端点、鉴权变量、推荐模型，以及是“实测”还是“仅文档”。支持新厂商只需加数据，不改代码。
- **setup 向导**（`flowctl setup`）：先探测已装的 agent 和各自当前接的厂商，再询问用户有哪些账号或 key，然后写配置、验证，最后推荐 Route table 并用大白话解释。codex 的非敏感配置由 flow 写入，写之前先备份，key 留占位符由用户自己填。claude 由向导打印一段环境变量，用户粘贴到 Orca 界面（换厂商是低频操作，按 ADR 0004 交给人）。pi 由用户运行 `pi auth login`。密钥一律不经过 agent 对话，也不进仓库。`/flow setup` 只在 SKILL.md 里占一个入口，具体引导由 flowctl 的输出承担（技能 markdown 预算已接近上限）。
- **doctor**：给出中文、能照着做的提示，例如档位映射到了哪个模型、所选 effort 不受支持、PATH 上的 `pi` 不是真 Pi（不支持 RPC 探测）。flow 绝不覆盖用户 PATH 上已有的 `pi` 或其他命令。
- 分两期交付：第一期做 Route 格式、Supported agent 白名单、pi 支持和 doctor 识别；第二期做配方表、setup 向导和 README 快速开始。

## Considered Options

- **跟随 Orca，支持它能派活的所有插槽**：否决。十几种配置方式，每种都要写文档、做验证，新用户依然不知道该选哪个。
- **只支持 claude、codex、opencode**：否决。用户选择用 pi 承担多厂商的角色；Orca 对 pi 有完整的 RPC 模型目录，而且能通过 `set_model` 切换。
- **本地网关按模型名转发到各厂商**：否决。Anthropic 和 OpenAI 订阅的登录凭证都过不了网关，还多出一个要常驻维护的进程。
- **flow 直接写 Orca 的 SQLite 设置**：否决。Orca 运行时会用内存状态覆盖外部修改，风险高于让用户粘贴一次。
- **flow 自带 claude 启动器、换厂商全走命令行**：暂不做。多一个要维护的脚本，而且没有实测；等粘贴方式确实太烦时再考虑。

## Consequences

- 修订 ADR 0001 的 Consequences：“Claude harness 跑 GLM”重新支持，方式是 Orca 设置里的环境变量，而不是旧项目那种自建启动器。
- claude 或 codex 插槽换成第三方厂商后，Orca 里手动打开的该 agent 也会走同一家；这是插槽级配置的固有代价，setup 向导要提前告诉用户。
- 配方表里标“仅文档”的厂商组合，Route 校验通过不代表协议完全兼容（工具调用、effort 映射因厂商而异），setup 的试跑是唯一的验收。
- Pi 和 Orca 之间的 RPC 协议依赖 Pi 的版本；doctor 要检查 Pi 版本和 RPC 探测是否成功。
- GLOSSARY 增加 Supported agent、Agent backend、Provider recipe 三个术语。
