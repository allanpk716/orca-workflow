# /flow 帮助

## 常见用法

1. `/flow <description>` 启动一个功能 Flow；`/flow fix <symptom>` 从症状启动修复 Flow。
2. 到 Design session 标签页实时讨论，定稿后自动拆票并派发实现。
3. 输入 `/flow` 查看下一步清单，回复数字执行对应命令；Gate 出现时回复选项编号做决定。
4. 票全部完成后，用 `/flow merge <ID>` 预检、squash-merge 并清理。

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
- `/flow version`：显示 orca-workflow 和面板插件的当前、最新与较新发布版本。示例：`/flow version --refresh`。
- `/flow upgrade`：先升 orca-workflow 再升面板插件，都是最新时提示无需升级。示例：`/flow upgrade`。
- `/flow upgrade workflow`：把 orca-workflow 切到最新或指定发布版本并重跑 install/doctor。示例：`/flow upgrade workflow v1.4.0`。
- `/flow upgrade plugin`：把面板插件升到最新发布版本，指定版本即回退。示例：`/flow upgrade plugin v0.5.0`。
- `/flow plugin install`：首次安装面板插件，需要授权时先确认权限清单。示例：`/flow plugin install`。
- `/flow routes`：查看和修改各 Stage 的 Route 与汇报间隔。示例：进入 `/flow routes` 后说“review 用 sonnet high”。
- `/flow setup`：根据已有账号配置 agent 与 Route。示例：`/flow setup`。
- `/flow resume <ID>`：恢复一个中断或 PR 已关闭的 Flow。示例：`/flow resume 40`。
- `/flow stop [ID]`：停止一个 Flow。示例：`/flow stop 40`。
- `/flow switch <handle>`：切换到下一步清单指定的标签页。示例：`/flow switch term_7f3c2a`。
- `/flow merge <ID>`：预检、squash-merge 并清理就绪的 Flow。示例：`/flow merge 40`。
- `/flow help`：显示本帮助。示例：`/flow help`。
## Worker 上限

用 `/flow routes set max_workers <N>` 限制本机同时运行的 supervised Worker 数，`N`
是正整数；不写时默认不限，删掉该行即取消。上限跨 Flow、跨仓库共用，文件 Tracker
下同样生效。手动派出的 Worker 也占名额但拦不住；429 也可能来自速率限制，只能削峰。
