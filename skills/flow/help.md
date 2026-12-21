# /flow 帮助

## 常见用法

1. `/flow <description>` 启动一个功能 Flow；`/flow fix <symptom>` 从症状启动修复 Flow。
2. 到 Design session 标签页实时讨论，定稿后自动拆票并派发实现。
3. 输入 `/flow` 查看下一步清单；回复清单里的数字，就执行那一行显示的命令。
4. Gate 出现在 Coordinator 标签页时，回复选项编号做决定。
5. 票全部完成后，用 `/flow merge <ID>` 预检、squash-merge 并清理。

## 命令一览

- `/flow <description>`：启动一个功能 Flow。示例：`/flow 给 greet 加 --version 参数`。
- `/flow #<issue>`：认领一个未认领的 issue 作为 Flow issue。示例：`/flow #42`。
- `/flow fix <symptom>`：从症状启动一个修复 Flow。示例：`/flow fix 登录后偶发白屏`。
- `/flow tracker`：查看或选择本仓库的 Tracker。示例：`/flow tracker`。
- `/flow issue new --title 修复登录提示`：新建一个待办 issue。示例：`/flow issue new --title 修复登录提示`。
- `/flow issue list`：列出 issue。示例：`/flow issue list`。
- `/flow issue show 42`：查看 issue 正文和评论。示例：`/flow issue show 42`。
- `/flow issue comment 42 --body-file notes.md`：给 issue 写评论。示例：`/flow issue comment 42 --body-file notes.md`。
- `/flow issue close 42`：关闭 issue。示例：`/flow issue close 42`。
- `/flow`：显示下一步清单，回复数字执行对应步骤。示例：输入 `/flow` 后回复 `2`。
- `/flow watch`：打开本仓库唯一的只读 Watch 标签页。示例：`/flow watch`。
- `/flow stop watch`：关闭 Watch 标签页。示例：`/flow stop watch`。
- `/flow version`：显示已安装版本。示例：`/flow version`。
- `/flow routes`：查看和修改各 Stage 的 Route 与汇报间隔。示例：进入 `/flow routes` 后说“review 用 sonnet high”。
- `/flow resume <ID>`：恢复一个中断或 PR 已关闭的 Flow。示例：`/flow resume 40`。
- `/flow stop [ID]`：停止一个 Flow。示例：`/flow stop 40`。
- `/flow switch <handle>`：切换到下一步清单指定的标签页。示例：`/flow switch term_7f3c2a`。
- `/flow merge <ID>`：预检、squash-merge 并清理就绪的 Flow。示例：`/flow merge 40`。
- `/flow help`：显示本帮助。示例：`/flow help`。

## Worker 上限

用 `/flow routes set max_workers <N>` 限制本机同时运行的 supervised Worker 数，`N`
必须是正整数；不写 `max_workers` 这一行时默认不限。要取消限制，编辑 Route table，
删掉这一行。上限跨 Flow、跨仓库共用，Local tracker 下同样生效。

已知限制：手动派出的 supervised Worker 会占用名额，但 flowctl 拦不住它们；429
也可能来自请求速率或 token 速率限制，并发上限只能削峰。
