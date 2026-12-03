# AgentDeck

AgentDeck 是 Windows 上的多智能体桌面工作区。你可以在各个官方应用里照常对话和使用工具，通过同一侧栏切换应用，并在「协作中心」查看跨应用任务、审批、会话记录和 Git 改动。

## 下载与安装

**[下载 v0.1.0 Windows x64 安装包](https://github.com/fsrc9527/agentdeck/releases/download/v0.1.0/AgentDeck.Setup.0.1.0.exe)** · [版本说明与 SHA-256](https://github.com/fsrc9527/agentdeck/releases/tag/v0.1.0)

运行安装包，选择安装目录，再从开始菜单打开 AgentDeck。提前安装并登录想接入的桌面客户端。后台任务使用各客户端配置的模型和账号。

首个预览版在 Windows 10 22H2、单屏 125% 上测试。Windows 11、多屏、中文输入法以及完整安装卸载仍待验收。具体实测结果见版本说明。

## 快速开始

1. 点击侧栏「打开 Desktop」，选择本机已安装的应用。AgentDeck 优先绑定已经打开的主窗口。用侧栏或 `Ctrl+1` 至 `Ctrl+8` 切换，或在当前 Desktop 菜单选择「拆分为独立窗口」。
2. 打开需要协作的应用，将其设为「只读协作」或「Master」，再点「启用总线」。按提示重载 MCP 或新开会话，直到客户端列出协作工具。Antigravity 支持热刷新。
3. 在 Master 会话里让它将任务派给另一个已打开的 Desktop。也可以将任务派给同一个 Desktop 的新会话，或者续接另一个空闲会话。
4. 在「协作中心」查看进度、审批写入、审阅改动。可在原 Worker 会话续问，也可停止执行。模型和推理强度由目标客户端的能力决定。

## 支持的客户端

| Desktop | 适配说明 |
| --- | --- |
| Antigravity | 通过桌面会话服务委派，支持读取会话及 Artifacts |
| Codex | 通过原生 app-server 委派，增量读取本地会话 |
| Claude | 托管 Claude 桌面窗口，通过 Claude Code 运行后台任务和读取项目会话 |
| OpenCode | 通过本地 OpenCode 服务委派，增量读取会话数据库 |
| Qoder CN | 通过国服运行时委派，读取项目会话 |
| DeepSeek Harness | 使用桌面随附运行时，读取 AgentDeck 派发的记录 |
| WorkBuddy | 委派需要本地会话服务，可在 WorkBuddy 任务列表打开和续问同一任务 |
| ZCode | 使用内置 app-server，读取本地会话。真实模型调用仍待验证 |

WorkBuddy 后台服务未就绪时，从 AgentDeck 启动 WorkBuddy，在本地分组完成一条任务。若服务仍未就绪，可从托盘退出 WorkBuddy，再通过 AgentDeck 启动。

## 协作与项目改动

Master 可用 `hub_dispatch` 发起任务，`hub_wait_tasks` 收取结果，`hub_control_task` 续问或取消，并用 `hub_post_board` 共享结论。只读角色可查询已打开实例的公开记录。打开实例后，历史会话才参与同步和检索。

写入任务需要审批。Git 项目可通过 `isolation: "git_worktree"` 为新任务建立独立副本，后续追问沿用同一副本。在「改动」页可以查看 Diff、审阅合并和处理冲突。

启用总线会备份客户端的 MCP 配置，并登记 `agent_hub`。绑定密钥保存在 AgentDeck 的本地数据目录。关闭实例或退出 AgentDeck 会吊销对应绑定。在「协作总线管理」中可以卸载登记并恢复配置。

## 从源码运行

需要 Windows、Node.js 22.18+ 和 pnpm 12。使用 Git 隔离任务时，还需安装 Git。

~~~powershell
pnpm install --frozen-lockfile
pnpm build
pnpm start
~~~

如果自动检测不到某个 CLI，可用 `AGENTDECK_<AGENT>_PATH` 指定可执行文件的绝对路径，例如 `AGENTDECK_OPENCODE_PATH`。默认数据目录为 `%LOCALAPPDATA%\AgentDeck`。

~~~powershell
pnpm typecheck
pnpm test
pnpm package:win
~~~

构建生成 Windows x64 安装包到 `release/`。用 `pnpm test:embedding:live` 运行实机窗口矩阵。用 `pnpm test:package:win` 在干净的 Windows 用户配置中验证安装和卸载。已有 AgentDeck 安装时，可加 `--runtime-only` 提取安装包载荷并验证运行时。
