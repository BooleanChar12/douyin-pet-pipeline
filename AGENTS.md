# Building this web artifact

This directory is a web artifact — a TypeScript space: a React client in
`client/`, server actions in `server/src/actions.ts`, the schema in
`server/src/schema.ts`, and Drizzle SQL migrations in `drizzle/` (see
`space.json` for its runtime and slug).

Build, audit, and ship it only through the web-artifact tools your builder
instructions describe. Do not hand-edit the built bundle under
`~/workspace/ts-spaces/<slug>/.space-build/`, and do not `bun run build`:
neither publishes the artifact.

If you are not the builder subagent (for example, the main assistant landed
here), do not build from this directory. List the existing artifacts and
request a change by describing the edit — that spawns a builder to do the
work.

## This artifact's data

This artifact's data lives in `~/workspace/ts-spaces/<slug>/app.db`, managed by
the app. If you are the main agent, follow your own Artifacts instructions for
reading and changing a web artifact's records. Do not run sqlite or scripts
against `~/workspace/ts-spaces/<slug>/app.db`.

## 版本管理（每次改空间必须遵循）

当前版本 v1.1.1（2026-12-20，基线 v1.0.0）。版本号三处同步：根目录 `VERSION` 文件、
`space.json` 的 `version` 字段、`client/src/App.tsx` 的 `APP_VERSION` 常量
（设置页「关于」与首页页脚显示）。

源码唯一源头是 GitHub 公开仓库 BooleanChar12/douyin-pet-pipeline
（main 分支），任何 Muse 可直接拉取、无需授权（推送仍需仓库主权限），
同步机制全文见根目录 `SYNC.md`：别的 Muse 首次安装直接拉取 main
全部源码、逐文件照抄创建
fullstack 空间（不自由发挥）、记录本地 VERSION、按验收清单自测汇报；
以后每次打开空间工作前或用户说更新时，先读仓库 VERSION 与本地比对，
新版则拉取、只换源码保留本地项目数据图片、跑新增迁移、看 CHANGELOG、
自测汇报旧→新，无新版不动不降级。禁止本地私自改源码与仓库分叉，
本地改动先汇报用户。复刻包 zip 只当离线备份。

以后每次改这个空间，必须同时做完五件事，缺一不可：

1. 升版本号：修 bug 升补丁号（如 1.0.0 → 1.0.1）、新功能升次版本
   （1.0.0 → 1.1.0）、大改（步骤顺序/数据结构不兼容/推倒重做）升主版本
   （1.0.0 → 2.0.0）；三处同步改成同一个新版本号。
2. 在 `CHANGELOG.md` 最上面加一条：版本号 / 日期 / 改了什么 /
   是否动数据结构 / 迁移说明。
3. 重新打复刻包到 `~/workspace/your_files/content-factory/`，
   文件名带版本号：`抖音萌宠视频流水线-复刻包-vX.Y.Z.zip`，
   包内含 VERSION / CHANGELOG.md / UPDATE.md / SYNC.md / 安装说明 /
   文件清单与哈希，只含代码与规则，不含项目数据、图片、视频、API Key 或密钥。
4. 同步建厂模板（空间内 BUILD_FACTORY_TEXT 与外部模板文件）与本文件，
   规则不要删。
5. 把源码推回 GitHub 仓库 main（BooleanChar12/douyin-pet-pipeline，
   推送需仓库主权限，推之前先拉最新确认没覆盖别人的新版），
   别的 Muse 按 `SYNC.md` 同步。

别的 Muse 更新本地空间时优先按 `SYNC.md` 从仓库拉取（先比对版本号，
只替换源码文件、保留本地项目数据与图片，跑新增迁移，按验收清单自测，
汇报旧版 → 新版）；拉不到仓库才用复刻包，按 `UPDATE.md` 走。

## 分镜图提示词精简规则（v1.1.0 起）

每镜有「定格瞬间」字段（freezeMoment，一句话、只落一个场景）；
分镜图复制提示词拆两段：【给助手的操作说明】极短（读哪些文件、
生成2张候选发用户选、不要替用户选、不写选图标准括号，用户选定后
再保存到路径、读不到停下、没列的资产不读不画；封面提示词同理）+
【生图提示词】干净版（定格瞬间、本镜实际用到的资产、构图、
单一神态状态、身份照参考图一句、9:16无文字、简短负向词）。
不带想象稿全文（最多摘本镜一句氛围）、字幕/声音/时长/衔接/动作链。
封面提示词同理。视频任务包不变（仍带完整信息）。神态与无表情
矛盾时以定格瞬间状态为准并在分镜步提示修正。
