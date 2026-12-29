# dsh-tui-antigravity

> **从 0.2.x 升级**　插件现在显示为 **Antigravity+**，内核 ID 仍为 `antigravity`。dst 0.21.4 起，`/agy`（含带参数的形式）会切换到内置 Antigravity。用 `/kernel antigravity` 进入增强版，启用快捷命令补丁后也可用 `/antigravity`。请将旧的管理命令前缀改为 `/agx`，例如 `/agx repair`。

在 dsh-tui 的终端界面中使用本机 Antigravity CLI。可以复用 Google 登录、用 `/usage` 看配额、审批工具调用，并在 dsh-tui 与官方 agy 之间续聊同一段历史。本项目由社区维护。

![Antigravity 在 dsh-tui 中的启动页](ui/previews/144x52.png)

## 安装

本地开发版 0.3.3 支持 dst 0.22.2，包含跨工作区定位和可选的被动连接复用。下方 npm 和 GitHub 安装示例仍指向已发布的 0.3.2，它的两项 UI 补丁最高支持 0.22.1。

> **升级 DSH 0.4 前先备份**　停止共用同一 `DSH_HOME` 的进程，备份 `storages/workspace.json` 和 `storages/schedule.json`。DSH 0.4 首次启动会单向迁移到 v3，DSH 0.3 无法读取。暂时不能一起升级时可以保留 0.3.0-rc.5。仅更新本插件无需迁移数据。详见 [dst 0.22.0 发布说明](https://github.com/ccch1mneyyy/dsh-TUI/releases/tag/v0.22.0)。

v0.3.2 在 WSL、dsh-tui 0.22.1、dsh 0.4.0-rc.1 和 agy 1.6.4 上验收。先确保当前终端能运行 `dsh-tui`、`dsh`、`pnpm` 和 `agy acp --help`。Node.js 版本遵循 dsh-tui 的要求。首次使用 dsh-tui，请先单独启动一次，完成宿主初始化后退出。

```sh
dsh plugin --profile dsh-tui add dsh-tui-antigravity@0.3.2
dsh-tui --backend antigravity
```

建议指定版本号，避免新版本发布后 pnpm 暂时选中旧版。若 npm 下载节点返回 404，也可以从 [GitHub Release](https://github.com/wuqiuwangtian/dsh-tui-antigravity/releases/tag/v0.3.2) 安装同一份包。

```sh
dsh plugin --profile dsh-tui add https://github.com/wuqiuwangtian/dsh-tui-antigravity/releases/download/v0.3.2/dsh-tui-antigravity-0.3.2.tgz
```

已登录 agy 的用户可以直接发送第一句话，随后输入 `/usage` 检查配额。首次登录时输入 `/login`，按提示完成 Google 授权，回到 TUI 输入 `/new`。浏览器未弹出时，登录页提供打开和复制链接入口。后续也可从启动页或 `/kernel` 选择 Antigravity+。

## 常用功能

- **侧问和摘要**：用 `/btw 问题` 或 `/recap` 在支持分叉的 agy 中发起临时分支查询，消耗模型额度。
- **看配额**：输入 `/usage` 或 `/quota`，结果直接显示在聊天记录里。同一会话在 60 秒内可复用上次的结果；输入 `/usage refresh` 可立即重新查询。优先复用空闲 ACP 连接，无法识别命令或结果时回退到独立 CLI 查询。
- **边访谈边做计划**：输入 `/plan /grill-me 为新用户设计欢迎页`。agy 会提问并根据回答生成待审阅的计划。访谈中可以选推荐项，也可以填写自己的答案。
- **查原生命令**：`/agx commands` 列出当前会话可用的命令。宿主有同名命令时，可用 `/agx hooks` 等形式指定 agy。长报告在末尾显示翻页命令。

## 实验功能：加快会话切换

预热默认关闭。可在 WSL 中选择一种方式试用，下一次启动时省略环境变量即可关闭。

| 启动命令 | 行为 |
|---|---|
| `DSH_AGY_PREWARM=1 dsh-tui --backend antigravity` | 复用已有的目录查询连接。完全权限会话仍走独立连接。 |
| `DSH_AGY_PREWARM=passive DSH_AGY_LIVE_CATALOG=1 dsh-tui --backend antigravity` | 0.3.3 起可用。复用宿主已经发起的目录查询，支持同一配置下的完全权限。跨目录恢复可借空闲会话查询目标位置。详见[实测与限制](docs/idle-catalog.md)。 |
| `DSH_AGY_PREWARM=active dsh-tui --backend antigravity` | 额外尝试提前查一次目录，让随后直接执行的 `/new`、`/resume` 有机会使用准备好的进程。支持完全权限。 |

passive 模式不会主动补充备用进程。前台明确以完全权限启动或已在该模式下空闲时，同目录的查询进程也可能带有 `--dangerously-skip-permissions`。权限与配置不匹配时无法接管该进程。

如需仅为当前 DSH 配置持续开启 passive 和空闲会话查询，可在其 `profiles/dsh-tui` 下创建空文件 `.antigravity-passive`，删除后重启即可关闭。该配置只对本目录安装的插件生效。显式设置任一实验环境变量会优先按环境变量组合运行。临时禁用可执行 `DSH_AGY_PREWARM=0 dst`。

主动模式在会话打开或切换权限后约 1 秒检查是否空闲。符合条件时启动一次后台查询，不发送模型消息。若当前会话和保存的偏好均为完全权限，备用进程同样带有 `--dangerously-skip-permissions`，只允许相同配置目录的完全权限会话接管。开启预热不会替用户选择完全权限。

最多保留一个已完成查询的备用进程，空闲 15 秒后回收，不循环补充。首次启动、预热尚未完成或已经过期时仍需等待。登录凭据、设置文件、工作目录或权限不匹配时放弃复用。指定 agent 或附加目录的连接不参与主动预热。恢复前仍实时检查会话归属。

本机 WSL、agy 1.5.30 实测备用进程的分摊内存约 150 MiB，适合短时间连续切换会话。详见[测试范围和数据](docs/verification.md)。

## 诊断与管理 UI 补丁

从 v0.2.0 起，可运行 `npx dsh-tui-antigravity@0.3.2 doctor` 检查环境。也可直接使用已安装插件中的工具，避免重复下载。

```sh
tool="${DSH_HOME:-$HOME/.dsh}/profiles/dsh-tui/node_modules/dsh-tui-antigravity/cli.mjs"
node "$tool" doctor
node "$tool" doctor --json
```

诊断会检查插件、dsh-tui、Git、agy 版本与 ACP 命令入口，以及两项补丁状态。不会发送对话或测试 Google 登录。从未启用的可选补丁不影响诊断结果。插件会将已启用但丢失的补丁报告为 `brand_missing` 或 `shortcuts_missing`，并返回非零退出码。工具缺失、版本未适配或文件无法识别时返回非零退出码。

退出 dsh-tui 后选用以下操作。只想启用其中一项时，使用下文的独立脚本。

| 命令 | 作用 |
|---|---|
| `node "$tool" install-ui` | 启用启动页和快捷命令 |
| `node "$tool" repair` | 宿主重装后重新启用两项，保留已安装项，不覆盖无法识别的文件 |
| `node "$tool" uninstall-ui` | 撤销两项补丁，保留后端和会话 |

### 宿主更新后的提醒与修复

启动时插件检查当前 profile，发现原先启用的补丁缺失，会在启动页 Antigravity+ 版本旁提示，并在进入 Antigravity+ 会话时提醒一次。

1. 如果 `/antigravity` 失效，用 `/kernel` 选择 Antigravity+。
2. 输入 `/agx repair`，核对版本和补丁列表，选择「确认应用」。默认选中「取消」。宿主版本未适配或文件无法识别时停止。
3. 看到验证成功提示后，重启 dsh-tui。无需重装插件。

插件用 profile 目录下的 `.antigravity-brand` 和 `.antigravity-shortcuts` 分别记住启用状态。只用一项就只恢复该项。用新版脚本撤销后不再提醒。已有补丁会在首次检查时登记。如果更新插件前补丁就已丢失，首次需手动输入 `/agx repair`，没有记录时会询问是否启用两项。终端里的 `node "$tool" repair` 仍会启用两项。

## 启用配套启动页

退出 dsh-tui 后，在 WSL 中运行以下命令。需要 Git。脚本把配色、像素标题和吉祥物应用到当前 profile 的宿主；品牌设置选择「跟随后端」即可看到效果。

```sh
plugin_dir="${DSH_HOME:-$HOME/.dsh}/profiles/dsh-tui/node_modules/dsh-tui-antigravity"
sh "$plugin_dir/ui/brand.sh"
dsh-tui --backend antigravity
```

开发版 0.3.3 的 UI 补丁支持 dsh-tui 0.20.2、0.21.1、0.21.2、0.21.3、0.21.4、0.22.0、0.22.1 和 0.22.2。npm 0.1.1 的启动页仅支持 0.20.2。其他版本可先使用默认界面。宿主升级或重装后可用 `/agx repair` 恢复已登记的补丁。

## 内核快捷切换与会话删除指引

快捷命令补丁支持 dsh-tui 0.20.2、0.21.1、0.21.2、0.21.3、0.21.4、0.22.0、0.22.1 和 0.22.2。安装对应版本后，可单独启用这两项交互（独立于启动页配色）。在 WSL 中运行以下命令，然后重新打开 dsh-tui。

```sh
sh "${DSH_HOME:-$HOME/.dsh}/profiles/dsh-tui/node_modules/dsh-tui-antigravity/ui/kernel-shortcuts.sh"
```

在启动页或聊天框输入 `/ant`，选中 `/antigravity` 后按 Tab 补全、回车切换。也可直接输入 `/Antigravity`。在 Antigravity+ 中，`/agx` 打开功能面板。在 `/resume` 的会话列表中选中一条对话并按 Ctrl+D，可查看官方 agy 的删除步骤。撤销宿主补丁时，给上面的脚本加 `remove` 参数。

在 0.21.1、0.21.2、0.21.3、0.21.4、0.22.0、0.22.1 和 0.22.2 上，两个脚本会先在临时副本中撤销已识别的补丁并核对原始文件。如果版本或文件内容不匹配，脚本会在写入前停止。可先通过 `/kernel` 或 `dsh-tui --backend antigravity` 使用后端。请保留其他本地修改，避免手动绕过校验。

## 卸载

如已应用宿主补丁，先退出 dsh-tui，分别撤销已安装的快捷命令补丁和启动页补丁，再卸载插件。

```sh
plugin_dir="${DSH_HOME:-$HOME/.dsh}/profiles/dsh-tui/node_modules/dsh-tui-antigravity"
# 按已安装的补丁执行对应的撤销命令
sh "$plugin_dir/ui/kernel-shortcuts.sh" remove
sh "$plugin_dir/ui/brand.sh" remove
dsh plugin --profile dsh-tui remove dsh-tui-antigravity
```

## 使用与反馈

- 用 `/agx` 打开 Antigravity 功能菜单，使用 `dsh-tui --backend antigravity --resume <id>` 恢复会话。可通过 `ANTIGRAVITY_EXECUTABLE` 指定 agy 的绝对路径。
- 原生会话改名、分叉和删除等操作仍需在官方 CLI 中完成。Windows 原生和 macOS 端到端流程、两个真实 Google 账号切换尚待实测。详见[功能与限制](docs/usage.md)和[验收记录](docs/verification.md)。
- [提交问题](https://github.com/wuqiuwangtian/dsh-tui-antigravity/issues)时请附系统、终端、dsh-tui 和 agy 的版本，以及出现问题的步骤。贴日志前请删去授权链接、令牌、账号和私有路径。

插件代码采用 [MIT](LICENSE) 许可。启动页吉祥物参考社区流传的猫娘形象，经 AI 辅助生成并制作为像素立绘。素材来源说明与宿主补丁的上游版权条款见[第三方声明](THIRD-PARTY-NOTICES.md)。

## 兼容性

| 组件 | 已验证版本 | 验证范围 |
| --- | --- | --- |
| dsh-tui 与可选补丁 | 0.22.2 | 开发版 0.3.3，WSL、dsh 0.4.0-rc.2、agy 1.6.5，验证品牌、快捷切换、删除提示、撤销与恢复 |
| dsh-tui 与可选补丁 | 0.22.1 | WSL、dsh 0.4.0-rc.1，模拟账号切换、启动页、快捷切换、删除指引、预热和补丁撤销 |
| dsh-tui 与可选补丁 | 0.22.0 | WSL、dsh 0.4.0-rc.1、agy 1.6.4，登录入口、配额、双内核切换、删除指引和两项补丁撤销 |
| dsh-tui 与可选补丁 | 0.21.4 | WSL、dsh 0.3.0-rc.5、agy 1.6.4，双内核共存、补全、删除指引、启动页和撤销 |
| dsh-tui 后端 | 0.21.3 | WSL、dsh 0.3.0-rc.2，隔离安装、模拟账号切换和会话回归 |
| 可选启动页与快捷命令 | 0.21.3 | 80×24 和 144×52 字符回退、双向切换、Ctrl+D 指引、预热、补丁恢复与撤销 |
| agy | 1.5.31 | ACP 握手、真实对话、原生 CLI 续聊与历史恢复，见[验收记录](docs/verification.md) |
| dsh-tui 后端 | 0.21.1、0.21.2 | WSL、dsh 0.3.0-rc.1，使用打包安装的插件验证模拟账号切换 |
| 可选启动页与快捷命令 | 0.21.1、0.21.2 | 80×24 和 144×52 字符回退、双向切换、Ctrl+D 指引、两种顺序撤销 |
| agy | 1.5.30 | 真实对话、历史恢复、插入消息被拒后的队列顺序，见[验收记录](docs/verification.md) |
| dsh-tui 后端 | 0.20.2 | WSL 真实对话、配额、审批、历史恢复 |
| 可选启动页 | 0.20.2 | 图片与字符回退、80×24 布局及补丁撤销 |
| 可选快捷命令补丁 | 0.20.2 | Tab 补全、与 Codex 双向切换、会话删除指引及补丁撤销 |
| agy | 1.5.14 | 实测配额查询与缓存、配置编辑、原生访谈和计划产物；[逐项验收记录](docs/verification.md) |
| agy | 1.5.13 | ACP、登录、模型、配额与原生会话；详细边界见使用手册 |

[上游兼容检查](https://github.com/wuqiuwangtian/dsh-tui-antigravity/actions/workflows/compat.yml) 每天检查 npm 上的 dsh-tui 稳定版和 agy 官方 Linux 版本。新版本在 CI 中分别检查后端、可选补丁安装与撤销、无账号 ACP 握手；真实账号验收及更新上表由维护者完成。[启动页插件接口讨论](https://github.com/ccch1mneyyy/dsh-TUI/discussions/2069)
