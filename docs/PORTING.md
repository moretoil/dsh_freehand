# 移植清单

## V3.2 实现约定

沿用[上游的单 Shell 和文件编辑方式](../../FreeHand/src/freehand/prompt.md)。依照 DSH 0.3.0-rc.1 的 `ToolsService.restrict`、`SandboxPolicy.resolve`、`WorkingDirectory.host` 和 `BasicCompactionEngine`，只在 FreeHand Agent 上限制继承工具。保留宿主权限检查。完全权限和 Auto 使用会话私有路径，工作区可写时使用工作区副本，只读、远程执行或无法确认权限时暂停文件编辑。切换路径前保留旧编辑，目标旧文件不得自动成为当前记忆。压缩采用比例保留和小窗口预留，实际触发仍由 DSH 决定。

## V3.1 基线

本清单根据对 [FreeHand 源码](../../FreeHand/) 的只读浏览整理。目的是明确搬运对象；
V3.1 以 DSH 0.3.0-rc.1 的 `dsh-session-store`、`dsh-token-meter`、`dsh-compaction-basic` 与 `dsh-sandbox-policy` 为依据：编辑先于 pre-step 压力检查，按导出基线的 `ref` 合并；有计量器时为替换提供 `compaction/prune` 影子价格，否则不写虚假的零价。先写入 `.state/transaction.json` 再提交替换，按实际留存的事件校验回滚；Harness notice 经 Agent Loop 写入宿主会话，但不会被当作用户输入，也不进入可编辑工作副本。工作副本按会话 cwd 放到 `.freehand/sessions/<session-id>/transcript.json`，`.freehand/.gitignore` 防止提交；内部 `.state` 放在 DSH home。工作副本带 `source`、`editable`、`protected` 元数据；真人、项目指令、运行时上下文和插件注入的 user 消息受保护，工具输出与 FreeHand 自产摘要可直接编辑，assistant 只能折叠。成功编辑后在下一轮 notice 报告消息数与估算上下文差。压缩阈值调为 0.95 / 16384 / 20000，仍需实测校准。

仍与上游不同：不能直接删除、重排或改写 assistant 消息，删除必须用 `summary_of` 折叠为一条摘要。为避免 DSH 自动审查把模型改写后的文字当作授权，V3.1 不再允许修改真人用户消息或宿主/项目指令；折叠只能跨可编辑消息、assistant 与 Harness notice，不能吞掉 protected 用户消息、宿主控制节点或图片；请求拒绝后，一对一文本编辑可回滚，无法重建的摘要范围退化为文本 checkpoint。自动压缩仍由 DSH 阈值触发，V3.1 只是调高阈值，不是原版“默认关闭、仅溢出兜底”。DSH 自动审查器本身未修改，兼容性仍需真实验证。

## 核心功能区

| 功能区 | FreeHand 的行为 | 源码依据 | DSH 侧核实事项 |
|---|---|---|---|
| 行为约定 | 用极简提示词说明运行方式，把任务策略和上下文管理交给模型 | [prompt.md](../../FreeHand/src/freehand/prompt.md)、[提示词加载](../../FreeHand/src/freehand/runtime/agent.py#L930-L942) | 用独立预设承载，并确认与宿主必要的系统信息如何共存 |
| Agent 循环 | 调用模型、记录回复、执行工具、回填结果；无工具调用时结束 | [run_turn](../../FreeHand/src/freehand/runtime/agent.py#L1811-L1994) | 哪些环节可复用 DSH 原生循环，哪些需要插件介入 |
| 工具面 | 默认只暴露 Bash；执行器返回输出、退出码、耗时及超时信息 | [工具定义](../../FreeHand/src/freehand/runtime/agent.py#L282-L327)、[Bash 执行](../../FreeHand/src/freehand/runtime/agent.py#L1533-L1613) | 预设能否限定工具；Windows 下的执行兼容性 |
| 自主管理上下文 | 保存工作上下文、检测编辑、接纳新内容并保留当前轮新增 | [保存与加载](../../FreeHand/src/freehand/runtime/agent.py#L1016-L1070) | DSH 受支持的上下文变更方式；不能直接照搬文件接口 |
| 资源反馈 | 统计 Token、缓存与费用，并在每轮后追加状态行 | [account](../../FreeHand/src/freehand/runtime/agent.py#L1380-L1429)、[status_line](../../FreeHand/src/freehand/runtime/agent.py#L1703-L1712) | DSH 能提供哪些精确数据、反馈应放到哪里 |
| 编辑恢复与配对修复 | API 拒绝已编辑上下文时回退；为中断后缺失结果的调用补错误结果 | [恢复分支](../../FreeHand/src/freehand/runtime/agent.py#L1864-L1875)、[repair_tool_pairs](../../FreeHand/src/freehand/runtime/agent.py#L983-L992) | 在 DSH 的请求、快照、恢复与分支机制下如何等价实现 |
| 兜底与可选压缩 | 正常由模型管理；可选摘要压缩，溢出时仍保留兜底路径 | [compact_context](../../FreeHand/src/freehand/runtime/agent.py#L1435-L1527)、[compaction.py](../../FreeHand/src/freehand/runtime/compaction.py#L1-L34) | 与 DSH 自带压缩功能的边界，避免重复或冲突 |

## 支撑层

| 部分 | 职责 | 移植时的处理 |
|---|---|---|
| Provider | 适配不同模型协议、消息格式与工具调用 | 模型通信优先复用 DSH；不整批搬运 FreeHand 的供应商适配代码 |
| 运行状态与日志 | 保存面向人的事件、原始记录和工具输出 | 以 DSH 原生会话记录为主，核实缺失字段和工具输出位置 |
| 界面与交互 | FreeHand 的 CLI、Web、桌面端和会话操作 | 不属于首版 Harness 移植；使用 DSH 现有界面，按需确认中断、恢复等交互语义 |

## 保持行为一致的最小清单

- 模型只看到一个主要工具入口：Bash；工具描述和调用方式与 DSH 兼容即可，不额外按任务类型增减专用工具。
- 每轮都能查看当前工作上下文，并能通过工具修改；只改下一轮输入，不破坏面向人的历史。
- 每轮结束后模型能看到有用的资源状态，而不是只有面向人的界面显示。
- 默认不强制自动压缩；正常路径由模型自主管理，保留兜底及错误恢复。
- 任务完成条件是模型给出不再调用工具的回复；同时保留框架必要的中断、取消和上限控制。

## 移植时需要明确的差异

以下不是已经确定的新需求，而是核对接口时必须回答的问题：

| 差异点 | 待明确的内容 |
|---|---|
| 请求与存储格式 | DSH 与 FreeHand 的内部上下文结构不同，不能直接比较或覆盖原始文件；应映射到 DSH 的合法表示 |
| Provider 与计量 | DSH 当前模型和计费来源可能无法提供与 FreeHand 相同的字段；缺失时应怎样反馈需要记录 |
| 执行环境 | 当前工作区在 Windows；FreeHand 原执行器面向 POSIX Bash/Python，需核实可用环境并选择忠实且受支持的执行方式 |
| 权限与沙箱 | DSH 自身可能有权限和工具作用域机制；保留宿主安全边界，不为了复刻“无沙箱”而绕过它 |
| 上下文保护 | FreeHand 有可编辑工作记忆；DSH 可能要求消息可重建或受保护内容不可改，需按实际协议实现 |
| 压缩与恢复 | 宿主可能已有压缩、撤销、快照或重试；先核对语义，再决定复用、禁用还是补充，避免双份行为叠加 |
