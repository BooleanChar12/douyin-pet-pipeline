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

当前基线 v1.0.0（2026-12-20）。版本号三处同步：根目录 `VERSION` 文件、
`space.json` 的 `version` 字段、`client/src/App.tsx` 的 `APP_VERSION` 常量
（设置页「关于」与首页页脚显示）。

以后每次改这个空间，必须同时做完四件事，缺一不可：

1. 升版本号：修 bug 升补丁号（如 1.0.0 → 1.0.1）、新功能升次版本
   （1.0.0 → 1.1.0）、大改（步骤顺序/数据结构不兼容/推倒重做）升主版本
   （1.0.0 → 2.0.0）；三处同步改成同一个新版本号。
2. 在 `CHANGELOG.md` 最上面加一条：版本号 / 日期 / 改了什么 /
   是否动数据结构 / 迁移说明。
3. 重新打复刻包到 `~/workspace/your_files/content-factory/`，
   文件名带版本号：`抖音萌宠视频流水线-复刻包-vX.Y.Z.zip`，
   包内含 VERSION / CHANGELOG.md / UPDATE.md / 安装说明 / 文件清单与哈希，
   只含代码与规则，不含项目数据、图片、视频、API Key 或密钥。
4. 同步建厂模板（空间内 BUILD_FACTORY_TEXT 与外部模板文件）与本文件，
   规则不要删。

别的 Muse 拿到新版复刻包更新本地空间时，按 `UPDATE.md` 走：先比对版本号，
只替换源码文件、保留本地项目数据与图片，跑新增迁移，按验收清单自测，
汇报旧版 → 新版。
