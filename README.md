<p align="center">
  <img src="docs/assets/hero-banner.jpg" width="900" alt="dsh-freehand：Give the model a Shell, its own memory, and a meter.">
</p>

<p align="center">
  <img src="icon.svg" width="88" height="88" alt="DSH_freehand icon">
</p>

<h1 align="center">DSH_freehand: 把决定权交给模型</h1>

<p align="center"><code>@fox_dream/dsh-freehand</code> · DeepSeek Harness 独立插件</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@fox_dream/dsh-freehand"><img alt="npm" src="https://img.shields.io/npm/v/%40fox_dream%2Fdsh-freehand?style=for-the-badge&color=0E9FD8"></a>
  <img alt="DeepSeek Harness 0.3.0-rc.1" src="https://img.shields.io/badge/DeepSeek_Harness-0.3.0--rc.1-3A78FF?style=for-the-badge">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-546a80?style=for-the-badge"></a>
</p>

**把 [FreeHand](https://github.com/microsoft/FreeHand) 的极简智能体运行框架（Harness）移植为 DeepSeek Harness（DSH）独立插件。**

安装并启用之后，DSH 会多出一个 **`FreeHand`（`freehand`）Agent 预设**。在这个预设里，模型看到的是几行简单提示词和一个前台 Shell，Windows 上用 `pwsh`，其他平台用 `bash`。它会自己维护一份工作副本 `transcript.json`，在需要时把冗长的历史精简掉，让上下文保持在合适的规模。模型怎么接入、会话怎么保存、权限怎么控制，仍然交给 DSH。

## 目录

- [理念对比](#理念对比)
- [安装与启用](#安装与启用)
- [架构与工作流](#架构与工作流)
- [配置与目录结构](#配置与目录结构)
- [测试](#测试)
- [上游](#上游)

---

## 理念对比

FreeHand 的思路很直接：给模型一个 Shell、一份自己的记忆和一块计量表，剩下的交给它判断。

| 维度 | DSH 标准模式 | `freehand` 预设 |
|---|---|---|
| 系统提示词 | 完整系统提示词与多段注入指令 | 极简提示词，关闭 `includeRuntimeContext` |
| 可用工具 | 完整内置工具集与动态作用域工具 | 只保留一个前台 Shell（`pwsh` 或 `bash`），其他工具屏蔽 |
| 上下文管理 | 宿主按固定策略裁剪或压缩 | 模型直接编辑工作副本 `transcript.json`，精简内容或折叠历史 |
| 超限兜底 | 常规阈值自动压缩 | 接近上限时才由 DSH 兜底，同时保留 `/compact` |

---

## 安装与启用

- **适用宿主**：DSH `^0.3.0-rc.1`，见 [package.json](package.json)。
- **Bundle 声明**：插件通过 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` 自动加入 `preset-freehand` 和 `@fox_dream/dsh-freehand`。

在 DSH 的 profile 中直接从 [npm](https://www.npmjs.com/package/@fox_dream/dsh-freehand) 安装（以 Web Profile 为例），然后重启 DSH：

```bash
dsh plugin --profile web add @fox_dream/dsh-freehand
```

卸载：

```bash
dsh plugin --profile web remove @fox_dream/dsh-freehand
```

也可以本地目录加载：

```powershell
# Windows 示例；将路径替换为本地 DSH_freehand 目录
dsh plugin --profile web add E:\path\to\DSH_freehand
```

之后在新建会话的预设选择器里选 **`FreeHand`** 就能使用。切回 `Standard` 等其他预设时，Harness 会自动卸载，原来的工具可见性也会恢复。

上游 [FreeHand](https://github.com/microsoft/FreeHand) 只作为参考，插件不会修改 DSH 本体。

---

## 架构与工作流

<p align="center">
  <img src="docs/assets/architecture.jpg" width="900" alt="DSH_freehand 架构图：1. FreeHand 预设与单 Shell 工具隔离；2. Agent 主循环与模型自主管理 transcript.json；3. 工作区副本保护、事务回滚与 95% 兜底压缩。">
</p>

DSH 负责模型调用、主循环、Session、权限这些运行设施。插件主要做三件事：控制模型能看到的工具，把模型的编辑安全地同步回会话，以及在上下文变长或请求失败时提供兜底。

### 运行时机制

1. **工具隔离**：插件监听 `agent/created` 和 `agent-preset/selected`，在 FreeHand 当前 Agent 的作用域上同时使用 `tools.restrict({ allow: [SHELL] })` 和 `AllowOnlyToolRegistry`。除了全局工具，Agent 自己作用域里注入的工具也会被过滤，例如 CUA 的 `cua_run_code`。

2. **工作副本与来源保护**：
   - 工作区内修改时，工作副本放在 `<workspace>/.freehand/sessions/<session-id>/transcript.json`，同时维护 `.freehand/.gitignore`。
   - 完全权限时，改为放在 `$DSH_HOME/freehand/sessions/<session-id>/transcript.json`。
   - 只读或无法确认写入权限时，文件式上下文编辑暂停，不会向项目目录写副本。
   - 只有工具输出和 FreeHand 自己生成的摘要可以直接改文本。真人消息、项目指令（如 `AGENTS.md`）、运行时上下文以及其他插件注入的内容都标记为 `protected`。assistant 消息不能直接改写，只能随完整的 `summary_of` 范围一起折叠。

3. **迁移与回滚**：工作目录或权限策略变化时，Harness 会处理旧位置里尚未提交的编辑，再切换到新位置；目标位置上原有的旧副本会先归档到 `.state/*.unmerged`。每次提交替换前都会写事务记录，如果模型接口拒绝了编辑后的上下文，会在 `agent/request-error` 中最多回滚一次。

4. **状态反馈**：在 `agent/pre-step` 阶段，Harness 以插件 notice 的形式插入一行 `[harness]` 状态，告诉模型当前步数、上下文估算占用、编辑前后的 Token 变化和耗时。这条状态不是用户消息，也不会被算进可编辑副本。

---

## 配置与目录结构

[cordis.patch.yml](cordis.patch.yml) 里放的是 `preset-freehand` 的默认装配：

- `persona`：`complete: true`、`includeRuntimeContext: false`；
- `tool-bash` / `tool-pwsh`：按平台二选一，`enableRunInBackground: false`、`promoteOnTimeout: false`；
- `compaction-basic`：`thresholdRatio: 0.95`、`headroomTokens: 2048`、`retainRatio: 0.16`、`maxTokens: 4096`；
- `command-compact`：提供手动 `/compact` 命令。

```text
DSH_freehand/
├── cordis.patch.yml    # FreeHand 预设与压缩装配
├── index.js            # 插件入口：提示词变量与 Agent 生命周期绑定
├── package.json        # @fox_dream/dsh-freehand 清单与 DSH bundle 声明
├── src/
│   ├── harness.js      # 工具隔离、目录迁移、编辑提交、事务回滚与状态行
│   ├── transcript.js   # 副本编解码、来源保护、summary_of 校验与合并
│   └── storage.js      # 沙箱路径路由、.gitignore 维护与原子写入
├── tests/
│   └── harness.test.js # 离线集成测试
└── docs/               # 架构、移植清单、路线图与开发文档
```

---

## 测试

### 离线测试

把 `FREEHAND_DSH_PACKAGES` 指向本地 DSH 的 `@deepseek-ai` 包目录后运行：

```powershell
$env:FREEHAND_DSH_PACKAGES = "$env:APPDATA\DSH\data\versions\0.3.0-rc.1\node_modules\@deepseek-ai"
node --test tests/harness.test.js
```

当前 **13/13 通过**；不设该变量时仅跑不依赖宿主的基础 2 项。

### 实测对照（`miniq` 队列工程题）

在 Windows 上用 `DeepSeek V4.1 Flash` 跑同一道 `miniq` + CLI + `unittest` 题目，对比 `FreeHand` 与 `Standard`：

| 指标 | FreeHand（Low · 自动审查） | Standard（High · 工作区内修改） |
|---|---:|---:|
| 交付结果 | 28/28 通过（JSON 原子快照 + 文件锁） | 28/28 通过（SQLite WAL） |
| 步数 / 轮数 | 31 步（6 轮） | 48 步（2 轮） |
| 模型用时 | 18m 45s | 28m 25s |
| 总 Token（缓存命中） | 1.6M（72%） | 5.5M（89%） |
| 结束上下文占用 | 8% | 14% |

- 两边交付质量打平，区别在过程代价：FreeHand 少了工具定义与系统提醒，步数更少、上下文更轻（`8%` vs `14%`）。
- 这轮两边推理档位不同（`Low` vs `High`），总 Token 与用时差距不能全算在 Harness 上；同档位对齐与超长任务的主动裁剪效果仍待补测。

已验证的真实会话行为：只暴露单一 `pwsh`（无 `cua_run_code`）、工作区/完全权限下正常读写副本、`read-only` 自动暂停、手动 `/compact` 后可继续执行。自动阈值压缩、真实目录迁移与故障注入尚待长任务验证。

---

## 上游与致谢

- 运行框架理念与行为对照自 [microsoft/FreeHand](https://github.com/microsoft/FreeHand)（上游为只读参考）。
- 宿主能力基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）。

本项目为非官方移植插件，与上述两个上游仓库无隶属关系；更多细节见 [文档导航](docs/ARCHITECTURE.md)。
