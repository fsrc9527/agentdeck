# AgentDeck

AgentDeck 是 Windows 上的多智能体协作浮窗。它负责角色分配、派发、审批和任务进度。Codex、Claude、Qoder CN 等客户端仍在各自的窗口里运行，你可以从浮窗随时打开它们。

## 下载与使用

- [Windows x64 安装包](https://github.com/fsrc9527/agentdeck/releases/download/v0.2.1/AgentDeck.Setup.0.2.1.exe) 可选择安装目录，并从开始菜单启动。
- [Portable ZIP](https://github.com/fsrc9527/agentdeck/releases/download/v0.2.1/AgentDeck-Portable-0.2.1-win-x64.zip) 解压后可直接运行。

文件校验值和验证范围见 [v0.2.1 Release](https://github.com/fsrc9527/agentdeck/releases/tag/v0.2.1)。

把 `AgentDeck-Portable-*-win-x64.zip` 完整解压到可写目录，双击里面的 `AgentDeck.exe`。将 EXE、`resources/` 和 `portable.flag` 一起保留。浮窗的位置、置顶状态和协作记录保存在程序同目录的 `data/`。

1. 点「添加 Desktop」，把一个本机客户端设为 **Master**，其余设为 **Worker**。每行都能切换角色。接任 Master 后，原 Master 转为 Worker。
2. 要让 Master 自己指派任务，点该成员的「连接总线」，按原应用的提示重载 MCP 或新开会话。
3. 也可以直接点浮窗底部的「派任务」，选择 Worker 和会话，再输入任务。需要改文件时勾选「申请写入」。
4. 在「活动」中查看执行进度、审批、停止、续问或查看会话记录。点击顶栏的图钉可切换是否置顶，拖动标题栏可移动浮窗。
5. 点击顶栏的「收起浮窗」可切成小浮条。浮条会显示进行中的任务或待审批数量，点击右端的箭头可以展开。

首次启用总线时，AgentDeck 会备份客户端的 MCP 配置。可从「设置 → 协作总线管理」卸载登记并恢复备份。移动 Portable 目录前，先卸载总线登记，再在新位置重新连接。

## 支持的客户端

| Desktop          | 委派与会话                                     |
| ---------------- | ---------------------------------------------- |
| Antigravity      | 桌面会话服务，读取会话及 Artifacts             |
| Codex            | 原生 app-server，增量读取本地会话              |
| Claude           | 使用 Claude Code 执行并读取项目会话            |
| OpenCode         | 本地 OpenCode 服务和会话数据库                 |
| Qoder CN         | 国服运行时和项目会话                           |
| DeepSeek Harness | 桌面随附运行时和 AgentDeck 派发记录            |
| WorkBuddy        | 桌面本地会话服务，可在原应用打开并续问任务     |
| ZCode            | 内置 app-server 和本地会话，真实模型调用待验证 |

后台任务使用对应客户端已配置的模型及账号。WorkBuddy 提示服务未就绪时，可从浮窗打开 WorkBuddy，在本地工作区完成一条任务。必要时从托盘退出 WorkBuddy，再由浮窗启动。

Master 可以用 `hub_dispatch` 派发，用 `hub_wait_tasks` 等待结果，用 `hub_control_task` 续问或取消。需要并行改动 Git 项目时，可在派发中指定 `isolation: "git_worktree"`，并在「活动 → 改动」里审阅合并。

## 开发和打包

需要 Windows x64、Node.js 22.18+ 和 pnpm 12。使用 Git 隔离任务时也需要 Git。

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

```powershell
pnpm typecheck
pnpm test
pnpm test:desktop
pnpm package:portable
pnpm test:package:portable
```

ZIP 和打包后的程序位于 `release/portable/`。安装版的构建入口是 `pnpm package:win`，产物为可选安装目录的 Windows x64 NSIS 安装包。需要时可用 `AGENTDECK_<AGENT>_PATH` 指定 CLI 的绝对路径，例如 `AGENTDECK_OPENCODE_PATH`。
