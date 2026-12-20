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

当前版本 v1.4.2（2026-12-20，基线 v1.0.0）。版本号三处同步：根目录 `VERSION` 文件、
`space.json` 的 `version` 字段、`client/src/App.tsx` 的 `APP_VERSION` 常量
（设置页「关于」与首页页脚显示）。

源码唯一源头是 GitHub 公开仓库 BooleanChar12/douyin-pet-pipeline
（main 分支），任何 Muse 可直接拉取、无需授权（推送仍需仓库主权限），
首次安装与手动拉取更新流程见根目录 `SYNC.md`：别的 Muse 首次安装直接拉取 main
全部源码、逐文件照抄创建
fullstack 空间（不自由发挥）、记录本地 VERSION、按验收清单自测汇报。
没有自动同步：平时打开/使用空间不检查版本、不比对、不拉取；
只有用户明确说拉取/更新/拉最新版时，才读仓库 VERSION 与本地比对，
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
   别的 Muse 等用户手动让它拉取时再按 `SYNC.md` 更新。

别的 Muse 只在用户明确说拉取/更新时才更新本地空间：优先按 `SYNC.md`
从仓库拉取（先比对版本号，只替换源码文件、保留本地项目数据与图片，
跑新增迁移，按验收清单自测，汇报旧版 → 新版）；拉不到仓库才用复刻包，
按 `UPDATE.md` 走。平时不自动检查、不自动拉取。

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

## 创作哲学（v1.2.0 起，最高优先级）

萌宠就是一个小小的人——人会做什么、能做什么，它就能做什么。完整的人类
生活、职业、社交、情绪、表情和动作，正常该是什么就是什么，不按宠物习性
给它设限；主题、剧本、成片想象、资产、分镜、神态、分镜图、视频、封面、
发布包和所有提示词都按这个来，以创作最高质量的自媒体内容为第一目的。
神态像给真人演员写表演：情绪+强度+具体面部/身体动作+变化，该夸张就
夸张、该平静就平静，不预设大多数镜无表情，不限制强表情次数和强度，
负向词只防身份漂移与画面问题、不压表情。保留：身份锁定照参考图、
独立自主不出现主人、定格瞬间、提示词精简、统一数据源与一致性。

## 真实手机拍摄与视频提示词（v1.3.0 起，v1.4.1 起只管成片画面）

成片画面（分镜图/封面/视频）统一追求真实世界手机拍摄：第三人称手机跟拍/自拍/
三脚架视角（镜头后的人不入画、不提主人身份）、场景现有光源、
真实毛发与材质、手机主摄透视与深景深；干净明亮护栏（v1.4.1）：
环境干净明亮整洁、家具崭新整洁、光线充足清爽（正向写 clean
bright tidy home, fresh and well-kept），真实但整洁——真实感来自
手机手持/透视/毛发材质，不来自杂物、磨损、昏暗，负向加
shabby/worn/dirty/cluttered/dim，避免成片破旧；
不过度磨皮美颜、不用影棚布光、不过度电影调色与 HDR。负向词统一：
3D渲染、CGI、动画、卡通、插画、塑料感、玩偶感、过度光滑、
影棚棚拍、过度电影调色、HDR过度、AI感、破旧、磨损、脏污、
杂乱、昏暗（shabby/worn/dirty/cluttered/dim）、漂浮、畸形爪子。
资产锁定步除外（v1.4.1，用户发参考图定调）：资产图是参考素材、
要干净好看，按明亮奶油风家居杂志感生成——米白/奶油色墙面、浅木
地板与家具、米白布艺配一个芥末黄抱枕点缀、浅木茶几、黄麻地毯、
落地窗白纱帘、阳光斜洒进来、墙上细木框抽象画、角落一盆绿植；
整体干净整洁、光线明亮柔和、色彩清爽低饱和，像家居杂志/宜家
样板间照片，家具崭新无磨损、无杂物。统一基调奶油明亮、干净
整洁、样板间质感；场景资产尤其如此（按场所类型适配，不把客厅
家具硬塞进教室/街道），角色/道具同样明亮干净精致（奶油米白干净
背景、明亮柔和光）。不加环境杂物/生活痕迹/磨损破旧感，不追求
手机随手拍的真实杂乱；干净分离不变，服务端无条件拼资产奶油明亮
基线，资产负向词保留动画/CGI/塑料感等身份类并加杂物/磨损/破旧
类，资产增强融合按这个基调，资产步干净整洁自检不拦截（自检只查
成片画面）。分镜图精简两段不变、风格段写具体机位/距离/光线；封面同理。
视频任务包按 Muse Video 2 写法：操作说明（附件顺序/@ImageN 标签
对应、制片备注不进提示词）+干净生成提示词（正向优先、负向精简，
骨架：格式→场景光线风格→主体参考绑定「名字 from @ImageN」→
定时动作（分镜图作开场帧 opens on、道具连续性）→景别运镜→台词
（引号原文、只出现一次）→声音最后（no speech, no music 明说））；
时长匹配动作量（约10秒最佳、长镜只适合单一连续动作、20秒以上
可能自加跳切、一镜到底明说 one continuous shot, no cuts）。
风格自检拦截想象稿/分镜里的动画/CG/影棚词（只查成片画面，
资产步干净整洁不拦截）。萌宠就是人、表情不设限、统一数据源、
无人声规则不变。

## 剧本与分镜最佳实践（v1.4.0 起）

剧本仍是一段话完整故事，内部按骨架写：钩子（0-3秒）→铺垫/情境→
升级（2-3个递进）→高潮/兑现→结尾（循环回开头或互动问题引评论）；
先定兑现再倒推升级、钩子最后想，承诺与兑现对等（钩子的问题结尾
必须在画面上回答），一条一个核心冲突/反转。钩子类型库：结果前置、
矛盾反差、未完成动作、具体数字、视觉异常/不可能画面、直视镜头；
禁打招呼式铺垫，第一帧主体+冲突暗示+视觉钩子，静音可读。选题/
灵感一句话说清「承诺+兑现」、陌生人能复述；封面取情绪最强一帧+
悬念标题（只给一半信息、不剧透兑现）；剧本提示词内置自检（钩子
3秒成立/兑现/静音看懂/一个冲突/递进/结尾循环或互动，自检不写进
剧本）；成片想象时间段与骨架对齐（0-3秒钩子、中段递进、高潮兑现、
结尾循环/互动）。

分镜每镜四要素齐全：景别/机位（竖屏主体占比+下方字幕安全区预留）、
主体动作（一个清晰动作串、进行时动词）、运镜（有动机、一个时间段
一个运镜）、时长+转场（切镜点选在动作中 cut on motion）；神态、
定格瞬间、字幕、叫声字段保留。叙事点密度参考 12-15秒4-5个、
25-35秒7-9个、45-60秒10-14个——叙事点≠切镜数，与长镜5/10秒+
调和（长镜内含多个递进动作点，不为凑密度切碎）；每镜必须有新信息
或视觉变化，禁同画面换光重复。景别变化曲线：全景交代→中景动作→
近景/特写情绪与高潮，连续同景别同机位≥3镜自检提醒；首镜=钩子
画面、尾镜=兑现/循环/互动落点。抽象词禁令延伸到剧本与分镜
（沉思/很开心类换可拍具体动作）。一致性自检新增提醒（只警告不拦）：
首镜钩子成立、每镜新信息、景别曲线单调、结尾兑现/循环、叙事点
密度与总时长/动作量匹配、抽象词。萌宠就是人、真实手机拍摄、神态、
运镜、成片想象稿、统一数据源、约10秒一组等既有规则不变。

## 无声无字幕（v1.4.2 起）

生成的视频不要任何角色声音（萌宠叫声、说话、唱歌、旁白、音乐
全不要，只留静音轨或极轻环境底噪 silent audio track / only
faint room tone），也不要字幕和任何画面文字（no subtitles, no
captions, no on-screen text, no watermark）。各种角色的声音和
字幕用户后期手动配。所有方向一致，唱歌/说话方向也不例外：画面
保留张嘴开合的口型表演与身体律动、但不出声，台词/歌词只留在
分镜后期稿字段（subtitle=后期字幕/台词稿，sound=后期声音稿）与
任务包操作说明的「后期配音与字幕稿」里，绝不进干净生成提示词、
不写台词引号段、不附声音参考。干净提示词声音段统一 silent
audio track — no speech, no singing, no dialogue, no voiceover,
no narration, no animal sounds (no meowing, no barking), no
music；画面文字段统一 no subtitles, no captions, no on-screen
text, no watermark, no logo。画面下方字幕安全区预留保留、保持
空净供后期加字幕。分镜动作/神态/衔接里的叫声、台词引号、字幕
落点进提示词前改写成只看得见的张嘴/表情/动作；一致性自检直接
扫实际干净生成提示词，残留台词引号、叫声/歌声/配音要求、字幕
文字要求就拦住复制并指出哪组哪镜哪项（操作说明后期稿不查、
静音无字幕声明行与字幕安全区不算冲突）。分镜图/封面提示词同样
no text；发布包与导出整包的后期配音与字幕时间轴照常产出供后期。
服务端剧本/想象/分镜生成规则同步注入无声无字幕基线（SILENT_GUIDE）。
