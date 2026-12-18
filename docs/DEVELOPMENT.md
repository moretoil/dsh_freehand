# 开发说明

## 当前阶段

当前已有可加载的插件入口、FreeHand preset、V3.1 transcript Harness 和离线集成测试；尚无真实模型测试命令。
涉及宿主能力时继续以已安装的 DSH `0.3.0-rc.1` 文档和类型定义为准。

## 工作方式

1. 先明确当前阶段要交付的最小结果，对应 [路线图](ROADMAP.md)。
2. 涉及宿主能力时，查当前 DSH 安装版本的文档和源码；涉及移植语义时，查 `../FreeHand/` 实际实现。
3. 核对出的结论先更新 [架构说明](ARCHITECTURE.md) 或 [移植清单](PORTING.md)，再开始写对应代码。
4. 实现时保持改动集中，配套离线测试，记录与 FreeHand 的已知差异。
5. 验证后更新文档状态，不把计划或未执行验证写成已完成。

## 目录约定

当前已有目录：

```text
DSH_freehand/
├── AGENTS.md                 协作指引
├── README.md                 项目概览与状态
└── docs/
    ├── ARCHITECTURE.md       搬运目标与计划职责
    ├── PORTING.md            功能清单与适配事项
    ├── ROADMAP.md            阶段和退出条件
    └── DEVELOPMENT.md        本文件
```

入口为 `index.js`，预设在 `cordis.patch.yml`，逻辑在 `src/`。在项目目录运行 `node --test tests/harness.test.js`。设置 `FREEHAND_DSH_PACKAGES` 指向安装版 `node_modules/@deepseek-ai` 才会运行内存 Session 集成测试，否则该项跳过。V3.1 测试覆盖：工作区工作副本与 DSH home 状态分离、目录迁移、gitignore、真人/agent-instructions/runtime-context 来源保护、工具输出与自产摘要可编辑、developer 跨节点保护、编辑前后上下文估算反馈、事务重建回滚与计量。离线测试不走真实 Agent Loop 或模型请求。

## 文档维护

- 状态变化：更新 README“当前状态”和路线图对应阶段。
- 发现新的宿主能力或限制：更新架构说明的待核实问题，必要时同步移植清单。
- 决定适配方式：在移植清单记录 FreeHand 原行为、DSH 限制、采用的方式及影响。
- 完成一个功能区：把状态改为已验证，并补充验证依据，而不是只勾选名称。

## 已知环境

- 项目工作目录：`E:\dsh_freehand`。
- 项目目录：`E:\dsh_freehand\DSH_freehand`。
- 上游参考：`E:\dsh_freehand\FreeHand`，只读。
- 讨论时记录的 DSH 运行版本：`0.3.0-rc.1`；后续应以实际命令或宿主检查为准。
- 当前开发机为 Windows，FreeHand 原执行器和命令示例面向 POSIX 环境，执行器验证时需特别核对。
