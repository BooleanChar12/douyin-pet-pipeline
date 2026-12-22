import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

/** 空间版本号：与源码根目录 VERSION 文件、space.json 的 version 字段三处同步。
 *  每次改空间必须升版本（修bug升补丁号/新功能升次版本/大改升主版本）、
 *  写 CHANGELOG.md、重新打带版本号的复刻包；别的 Muse 更新按 UPDATE.md 走。 */
const APP_VERSION = "1.9.0";

/* 抖音萌宠视频流水线（通用版，v1.8.0 起 8 步：成片想象步已删除，
   剧本之后直接资产锁定、分镜直接按剧本拆）
   选萌宠三视图参考图（一只一张合图）→ 说主题/选题 → 剧本
   → 资产锁定（依据剧本+主题/对白表/账本提取角色/场景/道具，
     只分析能画成一张资产图的具体名词实体，干净分离）
   → 分镜拆解（依据剧本+对白表/账本/已锁定资产名）→ 分镜图融合生成
   → 视频任务包/成片回填 → 发布包导出
   新建项目每步为空。两个项目档（v1.5.0）：经典档为默认旧档
   （9:16、无声后期配、明亮整洁、长镜）；职业对白短剧档在第2步
   顶部二选一开启（默认16:9、约60/90/120秒、真实地点、对白表+
   伏笔账本、社会配角、穿戴身份资产、2–4秒反应/插入镜）。
   切换档位绝不触发生成；旧项目无新字段按经典档打开、内容不回改。 */

type StateData = ApiResponse<typeof api, "getState">;
type Img = StateData["images"][number];
type AiKind = "topic" | "script" | "storyboard" | "camera" | "expression" | "extract" | "publish";
type AiResult = ApiResponse<typeof api, "aiStage">;
type View = "home" | "wizard" | "library" | "settings";
type Purpose = "asset-character" | "asset-scene" | "asset-prop";
/** 已确认存入助手电脑的一张锁定资产快照（服务端逐张记录）。 */
type SavedAssetSnap = ApiResponse<typeof api, "getSaveStatus">["savedAssets"][number];

let uidCounter = 100;
const uid = () => `n${Date.now().toString(36)}${uidCounter++}`;

interface Shot {
  id: string;
  code?: string;
  duration: number;
  /** 景别+机位角度+起始构图（旧项目里可能混着简写运镜）。 */
  shotSize: string;
  /** 运镜：一句话写满方向速度/机位/景别起止/焦点/与动作对位/结尾落点。 */
  camera: string;
  /** 神态：像给真人演员写表演——情绪+强度+具体面部/身体动作+变化，
   *  按剧情正常写，该夸张就夸张、该平静就平静，不设上限。 */
  expression: string;
  action: string;
  /** 定格瞬间：这一镜最有代表性的静图瞬间（一句话：主体姿势+位置+
   *  正在做的那一下，只落在一个场景）。分镜图提示词只画这一瞬间，
   *  不带动作链/字幕/声音/剧本全文，避免干扰生图。旧项目为空，
   *  点「AI一键补神态+定格瞬间」补，或手填。 */
  freezeMoment: string;
  scene: string;
  continuity: string;
  subtitle: string;
  sound: string;
  /** 镜头类型（职业对白短剧档）：对白/反应/插入/动作/交代，经典档可空。 */
  shotType: string;
  /** 本镜说话人（对白短剧档必填于有台词的镜，缺失自检拦截）。 */
  speaker: string;
  /** 声音位置：画内/画外/电话/系统提示/无。 */
  dialogueChannel: string;
  /** 连续性账本（本镜）：关键道具在谁手里/位置/状态、污渍破损是否
   *  保留、手机餐盒等颜色款式、金额数字，写成「道具=持有者/状态；…」。 */
  continuityState: string;
  /** 旧版上传回填锁定的分镜图图（兼容已有项目展示）；新流程分镜图由助手直接存到助手电脑目录，空间里不存图。 */
  keyframeImageId: number | null;
  /** 旧版手动标记（已废弃）：分镜图保存状态改由进入分镜图步时自动检测 keyframes/ 目录决定，此字段只在从未检测过时作临时显示。 */
  keyframeDone?: boolean;
  candidates: number[];
  needsConfirm?: boolean;
}

/** 复用来源：这项资产是从之前哪个项目的哪件锁定资产复制来的（萌宠宇宙）。
 *  保存落盘时按 sourcePath → 本项目目标路径复制成独立副本，不是引用，
 *  源项目以后删除不影响本项目。 */
interface ReuseSource {
  projectId: number;
  projectTitle: string;
  code: string;
  name: string;
  kind: "角色" | "场景" | "道具";
  sourcePath: string;
  sourceImageId: number;
}

interface Asset {
  id: string;
  code?: string;
  kind: "角色" | "场景" | "道具";
  name: string;
  /** 角色 = 该萌宠的三视图参考图（一张合图）；场景/道具 = 锁定图。 */
  imageId: number | null;
  candidates: number[];
  /** 从之前项目复用复制来的来源记录；自己生成/上传的为 null。 */
  reusedFrom?: ReuseSource | null;
  /** 用户明确说「不用，生成新的」的复用候选 key，之后不再提示这些。 */
  reuseDismissed?: string[];
  /** 增强提示词输入：对 AI 生成图不满意时写想要的样子/改哪里，
   *  点「按增强词生成2张」时 AI 把它增强融合进生图提示词。 */
  /** 穿戴/文字锁定说明（对白短剧档）：职业装帽子背带箱包正/侧/背一致性，
   *  招牌/箱体 Logo 等剧情必需文字的准确字样（不可镜像乱码）。 */
  lockNote: string;
  enhancePrompt: string;
  /** 增强生成记录：每次用了什么增强词、AI 融合成什么、出了哪几张候选。 */
  enhanceLog: Array<{ text: string; enhanced: string; at: number; imageIds: number[] }>;
}

interface Scene { id: string; title: string; action: string; dialogue: string; emotion: string }

/** 项目档：classic=经典萌宠短视频（默认旧档），dialogue-drama=职业对白短剧，
 *  solo-life=单人生活档（v1.6.0：明亮精致生活实拍+横屏长片+生活对白+短镜插入，
 *  复用职业档对白表/账本/连续性/短镜基础设施，换风格与剧本规则）。 */
type FormatProfile = "classic" | "dialogue-drama" | "solo-life";
type AspectRatio = "9:16" | "16:9";
const isDramaProfile = (p: { formatProfile?: string } | null | undefined): boolean =>
  p?.formatProfile === "dialogue-drama";
const isSoloLifeProfile = (p: { formatProfile?: string } | null | undefined): boolean =>
  p?.formatProfile === "solo-life";
/** 带对白表/账本/连续性/2–4秒短镜基础设施的档（职业档+单人生活档）。 */
const isDialogueProfile = (p: { formatProfile?: string } | null | undefined): boolean =>
  isDramaProfile(p) || isSoloLifeProfile(p);
const profileLabelOf = (p: { formatProfile?: string } | null | undefined): string =>
  isDramaProfile(p) ? "职业对白短剧" : isSoloLifeProfile(p) ? "单人生活档" : "经典萌宠短视频";

/** 单人生活档结构引擎库（v1.6.1，15种）：没有固定骨架，每集先定引擎。
 *  原 v1.6.0 固定链只是其中「小欲望仪式」一种。服务端 actions.ts 有
 *  同一份 SOLO_ENGINES 常量，两边必须一致（改这里同步改服务端）。 */
const SOLO_ENGINES = [
  { id: "small-desire", name: "小欲望仪式", fit: "想吃/想做一件事并认真兑现", rhythm: "触发→欲望→过程→仪式兑现，节拍可删减重排；只是选项之一，禁止每集默认套用、禁止默认出门采购回家吃饭" },
  { id: "day-collage", name: "一天碎片拼贴", fit: "平凡一天的多个小片段", rhythm: "时间跳跃蒙太奇，片段硬切/声音桥相连，不求完整因果链" },
  { id: "reverse-result", name: "结果前置倒叙", fit: "结局本身有反差/悬念", rhythm: "先给结局或最惨最得意一帧，再倒回讲怎么走到这，结尾回扣首帧" },
  { id: "first-challenge", name: "第一次挑战", fit: "第一次做某件事", rhythm: "紧张抗拒→出糗→摸到门道→小胜利，成长感推进" },
  { id: "misunderstanding", name: "误会小插曲", fit: "把一句话/物件/声音理解错", rhythm: "误会发酵→越描越偏→真相揭晓→自嘲收尾" },
  { id: "outing-adventure", name: "探店/出门小冒险", fit: "去一个没去过的地方", rhythm: "路上见闻+现场小意外，靠场景变化推进，不必回家兑现" },
  { id: "home-makeover", name: "宅家改造整理", fit: "整理/改造家里一个角落", rhythm: "前后对照，过程快剪+细节特写，结尾展示新样子" },
  { id: "weather-season", name: "天气季节限定", fit: "只在某种天气/季节成立的事", rhythm: "环境是主角之一，情绪落点随天气变；季节钩子不是每集必备" },
  { id: "phone-message", name: "电话/消息驱动", fit: "一通电话/一条消息改变原计划", rhythm: "信息分段揭晓，听的反应与执行/反转交替" },
  { id: "checklist-quest", name: "清单任务", fit: "限时凑齐几样东西/完成几项", rhythm: "数字进度推进，最后一项往往出岔子，凑齐或将错就错收尾" },
  { id: "memory-flashback", name: "回忆闪回对照", fit: "同一物件/地点勾起以前", rhythm: "现在与过去双时间线交替，结尾两条线合流" },
  { id: "flop-recovery", name: "翻车补救", fit: "一开始就搞砸了", rhythm: "补救过程即看点，将错就错出一个新结果" },
  { id: "stranger-kindness", name: "偶遇陌生人善意", fit: "路人/店员一句好意或顺手帮忙", rhythm: "对方只出声/手部入画，温暖克制，主角反应收尾" },
  { id: "learn-skill", name: "学一个小技能", fit: "学一个具体小本事", rhythm: "笨拙练习→突然开窍→完整展示一次" },
  { id: "self-celebration", name: "给自己办小仪式/庆祝", fit: "没什么大理由也想庆祝一下", rhythm: "仪式感拉满与规模很小形成反差，情绪自给自足" },
] as const;
const soloEngineOf = (id: string) => SOLO_ENGINES.find((e) => e.id === id);
const soloEngineName = (id: string): string => soloEngineOf(id)?.name ?? "";
const soloEngineLibraryText = SOLO_ENGINES.map((e) => `${e.name}（适用：${e.fit}；节奏：${e.rhythm}）`).join("；");
const SOLO_VARIABLES = "变量维度（每集至少变2项，生成时明确选定并落到剧本与分镜）：开场方式（结果前置/声音先行/特写物件/对镜头一句话/环境空镜）、结尾方式（循环呼应/留白情绪/小反转/互动提问/下集钩子——下集钩子只是选项不是必备）、叙事视角（碎碎念/纯观察少台词/电话消息驱动）、场景数与节奏（单场景深挖/多场景跳跃）、笑点来源（翻车/误会/自嘲/意外物件/数字清单）。";
const SOLO_ANTI_CLICHE = "反套路硬规则：禁止默认「采购→回家→吃饭→洗碗/小代价」链，禁止每集季节钩子，禁止小代价必出现，禁止默认出门采购回家吃饭；每集必须有一个具体怪癖/意外物件/专属细节（只属于这一集、换个主角就不成立的那种），台词避免通用治愈腔（不写放之四海皆准的暖心金句，写它此刻具体在想什么）；结构节拍可删减、重排、跳跃，不要求凑齐任何一套节拍。";
/** 本集引擎说明（拼进剧本/分镜 brief 与 AI 上下文）。 */
const soloEngineBrief = (proj: Project): string => {
  const prim = soloEngineOf(proj.soloEngine.primary);
  const sec = soloEngineOf(proj.soloEngine.secondary);
  if (!prim) return `结构引擎未定：先按主题从引擎库选1个主引擎+至多1个副引擎再写，不得硬套「小欲望仪式」。引擎库：${soloEngineLibraryText}。${SOLO_VARIABLES}${SOLO_ANTI_CLICHE}`;
  return `本集结构引擎：主引擎「${prim.name}」（适用：${prim.fit}；节奏：${prim.rhythm}）${sec ? `，副引擎「${sec.name}」（${sec.fit}；${sec.rhythm}），副引擎只做点缀不抢主线` : "，无副引擎"}。按这个引擎的节奏组织，不要套其他引擎的固定链。${SOLO_VARIABLES}${SOLO_ANTI_CLICHE}`;
};
const soloEngineSigOf = (proj: Project): string =>
  isSoloLifeProfile(proj) ? `${proj.soloEngine.primary}|${proj.soloEngine.secondary}` : "";
/** 固定链自检：采购+回家+吃饭+(洗碗/代价) 齐了且引擎不是小欲望仪式
 *  时提醒（只提醒不硬拦，用户手写内容不拦）。 */
const soloFixedChainHit = (script: string): boolean => {
  const t = script || "";
  const buy = /采购|买菜|超市|市场|下单|囤货|买回|去买/.test(t);
  const home = /回家|到家|进门|回屋/.test(t);
  const eat = /吃饭|开吃|吃完|下锅|摆盘|开饭|做饭|下厨/.test(t);
  const cost = /洗碗|收拾残局|撑到|钱包瘪|代价|四倍碗/.test(t);
  return buy && home && eat && cost;
};

/** 对白表一行（职业对白短剧档，剧本步生成、可编辑）：对白是剧情发动机，
 *  下游分镜从剧本+对白表派生。 */
interface DialogueLine {
  id: string;
  speaker: string;
  line: string;
  channel: "画内" | "画外" | "电话" | "系统提示";
  seconds: number;
  lipSync: boolean;
  reaction: string;
}
/** 伏笔与回收/账本一行：埋点、回收时机、数字或道具状态。 */
interface SetupPayoff {
  id: string;
  setup: string;
  payoff: string;
  timing: string;
  ledger: string;
}

interface QcResult { pass: boolean; summary: string; issues: Array<{ item: string; ok: boolean; detail: string }> }

interface Project {
  v: 3;
  step: number;
  /** 步骤顺序版本：4=选萌宠→说主题→剧本→资产锁定→分镜拆解→分镜图→
   *  生成视频→发布包（共8步，v1.8.0 删除成片想象步）。旧项目打开时按
   *  旧步号映射到对应新步骤（3版9步原第4步成片想象与原第5步资产锁定
   *  都落到新第4步资产锁定、原6-9步顺移为5-8；2版8步顺序与新版一致
   *  不变；更旧版分镜/资产互换），不丢数据。 */
  stepOrderV: number;
  /** 第2步两条路线二选一：manual=我自己想主题（输入+AI想象出选题角度），
   *  inspire=没灵感 AI 帮我想（选方向出灵感卡，点卡即定主题，不再二次生成）。
   *  切路线不触发生成，已定主题两边一致。 */
  topicRoute: "manual" | "inspire";
  /** 项目档（v1.5.0）：旧项目无此字段按 classic 打开，内容不回改。 */
  formatProfile: FormatProfile;
  /** 画幅：经典档固定9:16；职业/单人生活档默认16:9、可切9:16。全流水线读同一字段。 */
  aspectRatio: AspectRatio;
  /** 目标时长秒：经典档约30；职业/单人生活档约60/90/120（默认90）。 */
  targetDuration: number;
  /** 对白表与伏笔/道具账本（职业/单人生活档，经典档为空数组；单人生活档 reaction 可空）。 */
  dialogueLines: DialogueLine[];
  setupPayoffs: SetupPayoff[];
  /** 单人生活档结构引擎（v1.6.1）：primary 主引擎 id（空=未定、AI 按主题选；
   *  "random"=随机组合，生成时抽定）、secondary 至多1个副引擎 id、
   *  locked 锁定后重新生成剧本不换引擎。旧项目无此字段按未定打开。 */
  soloEngine: { primary: string; secondary: string; locked: boolean };
  /** 旧版字段（v1.8.0 起停用）：原成片想象稿的引擎签名。保留在项目
   *  JSON 里不删除、不展示、不参与任何判断，只为旧数据不丢。 */
  visionSoloEngineSig: string;
  /** 上次拆分镜时所依据的剧本+主题/对白表/账本/资产名签名（v1.8.0 起）；
   *  改了而分镜没重拆，界面提示。旧项目为空时不误报过期。 */
  shotsScriptSig: string;
  /** 上次拆分镜时对白表+账本+格式的签名；改了分镜标过期。 */
  shotsDramaSig: string;
  idea: string;
  /** AI 灵感选定的内容方向（方向库名字，空=不限方向），选题/剧本/分镜都按它走。 */
  direction: string;
  topic: string;
  hook: string;
  script: string;
  /** 旧版字段（v1.8.0 起停用）：原成片想象稿。已有内容保留在项目 JSON
   *  里不删除、不回改，但不再展示、不再生成、也不再作为资产分析/分镜
   *  拆解/提示词的依据。 */
  vision: string;
  /** 旧版字段（v1.8.0 起停用）：原想象稿签名，同上只保留不使用。 */
  shotsVisionSig: string;
  scenes: Scene[];
  assets: Asset[];
  shots: Shot[];
  publish: { title: string; body: string; tags: string; pinned: string; coverText: string; aiLabel: boolean };
  groupStatus: Record<string, string>;
  groupVideos: Record<string, number>;
  coverImageId: number | null;
  coverCandidates: number[];
  qcDone: Record<string, boolean>;
  qcByImage: Record<string, QcResult>;
  /** 上次 AI 分析资产时的依据签名（剧本+主题/对白表/账本/档位格式）；变了进资产步就重新自动分析。 */
  extractSig: string;
  /** 已复制出去的分镜图提示词/视频任务包对应的分镜数据签名。
   *  分镜是唯一数据源：下游提示词全部由分镜结构化字段派生；用户改了
   *  分镜后签名对不上，旧提示词/旧任务包标已过期，不静默沿用。 */
  promptSigs: { keyframe: Record<string, string>; video: Record<string, string> };
}

const STEPS = ["选萌宠三视图", "说主题", "剧本", "资产锁定", "分镜拆解", "分镜图", "生成视频", "发布包"];

/** AI 灵感方向库：按抖音 AI 萌宠爆款形态整理（剧情短剧/连载播放量最高，
 *  卡点跳舞、开口说话唱歌、人类日常、旅行打卡、双宠互动、知识小课堂等）。
 *  voice 方向（唱歌/说话）只多一层口型表演：台词歌词写进分镜的
 *  后期配音/字幕稿，画面只保留张嘴开合、不出声。所有方向一致：
 *  生成的视频不要任何角色声音（叫声/说话/唱歌/旁白/音乐全不要）、
 *  不要字幕和画面文字，声音与字幕用户后期手动配。 */
interface DirectionDef { name: string; desc: string; guide: string; voice?: "sing" | "speak" }
const DIRECTIONS: DirectionDef[] = [
  { name: "治愈日常Vlog", desc: "自己起床吃饭晒太阳，慢节奏治愈", guide: "萌宠自己过日子的日常流水账：自己起床、做早餐、出门散步、回家晒太阳，一天里几个小片段串起来，镜头自拍/三脚架/第三人称跟拍，情绪温暖、结尾落在自己窝在沙发睡着的治愈画面。" },
  { name: "第一次挑战", desc: "第一次游泳洗澡坐车，紧张到成功", guide: "第一次做某件事：先抗拒害怕、中间出糗、最后克服成功，反差和成长感是看点，结尾给一个小小的胜利姿势。" },
  { name: "剧情短剧", desc: "宫斗职场家庭情感，可做连载", guide: "有明确冲突和反转的短剧：身份/立场对立、误会、逆袭或情感抉择，结尾留钩子能接下一集；多只萌宠分角色演对手戏。" },
  { name: "唱歌对口型", desc: "按抖音热歌榜选歌，对口型唱", voice: "sing", guide: "萌宠对着镜头唱当前抖音热歌：歌名歌手照主题里定的那首（来自热歌榜搜索，不要换歌、不要编造榜单名次），写清唱哪一段（副歌哪句）、为什么适合它唱、表情和身体律动怎么配合，嘴巴开合对口型。" },
  { name: "卡点跳舞", desc: "跟 BGM 节拍跳舞", guide: "跟着热门 BGM 卡点跳舞，像真人舞者一样编排动作、表情和镜头互动：节拍点明确，表情和肢体动作按音乐情绪正常给足，中间留出其不意的搞笑动作或高光定格。" },
  { name: "开口说话吐槽", desc: "开口吐槽一切：热点、事物、生活", voice: "speak", guide: "萌宠开口说话吐槽：对象任意——时事热点、事物现象、生活里的一切都可以吐槽（天气、物价、堵车、手机、自己上班的日常、网络热梗），不限定主人、也尽量不出现主人；台词短、奶声奶气，每句台词配动作和表情，情绪该上就上、该夸张就夸张，笑点在台词反差和表演上。" },
  { name: "做饭做家务", desc: "自己下厨打扫，翻车是笑点", guide: "萌宠像人一样做饭/做家务：一本正经地操作、中间翻车出糗、最后端出成果或收拾残局，过程感强，情绪和动作正常给足。" },
  { name: "旅行打卡", desc: "自拍视角逛景点、探店", guide: "萌宠旅行自拍打卡：换几个标志性场景、每个场景一个小互动，像真人旅行 Vlog 一样有新鲜感。" },
  { name: "打工日常", desc: "送外卖当店员，上班摸鱼吐槽", guide: "萌宠打工：有工位/制服感道具，认真干活与偷懒摸鱼的反差，结尾领到奖励或累瘫，带打工人共鸣。" },
  { name: "双宠互动", desc: "两只斗嘴抢食，闺蜜日常", guide: "两只萌宠互动：性格一动一静，抢食/斗嘴/互相照顾，笑点在两只的反应对比，结尾和好或一起睡。" },
  { name: "变装秀", desc: "换装走秀、角色扮演", guide: "连续换装走秀：每套造型一个亮相动作和对应表情，节奏快、造型与情绪反差大，像真人模特一样走秀互动。" },
  { name: "知识小课堂", desc: "英语启蒙、生活小知识", guide: "萌宠当小老师：讲一个简单知识点或几个英文单词，配合道具演示和互动提问，适合亲子向。" },
  { name: "节日热点", desc: "节气节日、网络热梗", guide: "蹭节日/节气/近期热梗：把萌宠放进节日场景或热梗桥段里，应景、有分享欲。" },
];
const directionDef = (name: string): DirectionDef | undefined => DIRECTIONS.find((d) => d.name === name);
/** 方向对后续生成（选题/剧本/分镜/视频）的硬规则，拼进 AI 上下文。 */
const directionRule = (name: string): string => {
  const def = directionDef(name);
  if (!def) return "";
  const silent = "生成声音规则（所有方向一致，硬规则）：生成的视频不要任何角色声音——萌宠叫声、说话、唱歌、旁白、音乐全不要，只留静音轨或极轻环境底噪；也不要字幕和任何画面文字。各种角色的声音和字幕都由用户后期手动配，所以台词/歌词/叫声/字幕只写进分镜的后期稿字段（subtitle/sound），绝不写进视频生成提示词。";
  const voice = def.voice === "sing"
    ? `声音规则（唱歌方向）：剧本要写清唱什么歌、歌词大意和情绪走向（供后期配）；分镜 subtitle 写这一镜的歌词句（后期字幕/配音稿），sound 写「后期手动配演唱：<歌词>」，action 只写嘴巴按节奏开合的口型表演和身体律动、明说不出声，不要写唱出声/歌声。${silent}`
    : def.voice === "speak"
      ? `声音规则（说话方向）：剧本要把关键台词写出来（供后期配）；分镜 subtitle 写这一镜的台词（后期字幕/配音稿），sound 写「后期手动配说话：<台词>」，action 只写嘴巴开合的口型表演、明说不出声，表情和肢体动作随台词情绪正常给足，不要写开口说话出声。${silent}`
      : `声音规则：分镜 subtitle 写后期字幕稿，sound 写后期声音稿（如「后期手动配：萌宠叫一声/环境声/音乐」），action 只写看得见的动作和张嘴表情、不写叫出声。${silent}`;
  return `内容方向：${def.name}（${def.desc}）。方向要求：${def.guide}${voice}`;
};

interface Idea { title: string; theme: string; hook: string; why: string; duration: string; difficulty: string; direction: string; basis: string; soloEngine: string; soloEngineSecondary: string }
/** 全局核心人设（用户定）：萌宠就是一个小小的人，完整的人类生活与情感，
 *  自己就是主人、独立自主，尽量不出现主人身份。 */
const PET_PERSONA = "核心人设（硬规则）：萌宠就是一个小小的人——人会做什么、能做什么，它就能做什么。它有完整的人类生活、职业、社交、情绪、表情和动作：自己起床、做饭、出门、上班、旅行、交朋友、谈恋爱、吵架、做决定，喜怒哀乐全都有，正常该是什么就是什么，不按宠物习性给它设限。以创作最高质量的自媒体内容为第一目的，主题、剧本、分镜、神态、动作、台词、字幕和所有提示词都按这个来。它自己就是主人、独立自主过自己的生活，尽量不出现主人身份：不要主人出镜、不要主人视角叙事、不要等主人回家/主人喂食/主人逗它/被主人抱这类桥段，台词和字幕里也不要提主人。镜头是萌宠自拍、三脚架固定机位或第三人称跟拍，不是主人拿手机拍它。";
const STEP_GUIDE = [
  "每只萌宠一张三视图合图：自己上传，或从萌宠宇宙库选之前锁定的角色。多选就是多只，没有也可以跳过，后面 AI 生成。",
  "两条路线选一条：自己写主题点「AI想象」出选题角度；没灵感就选方向让 AI 想，点一张灵感卡就定主题、直接下一步。",
  "AI 自动写一段完整故事，讲清这个故事就行，看一遍可改；下一步直接定资产，镜头字幕细节分镜步再拆。",
  "依据剧本（+主题/对白表/账本）分析角色/场景/道具建卡，只分析能画成一张资产图的具体名词实体：角色、场景地点（客厅/超市/火锅店）、道具物件（雨伞/火锅/桌子）；窗边/桌边/沙发旁这类方位词组和动作、情绪、天气、氛围一律不建卡。每张资产卡可 AI 生成、自己上传、从宇宙库选复用；生成图不满意可在卡上写增强提示词，AI 融合后再生成。资产图是参考素材，按明亮奶油风家居杂志/样板间质感生成：米白奶油色、浅木、芥末黄小点缀、阳光斜洒、色彩清爽低饱和、崭新无磨损无杂物，场景尤其如此、角色/道具同样明亮干净精致；真实手机拍摄只用在分镜图、封面和视频成片。",
  "按剧本拆分镜（+对白表/账本/已锁定资产名）：分镜以 5 秒、10 秒左右的长镜为主，可更长甚至一镜到底（一次最多生成 30 秒），不拆 3 秒碎镜；每镜定一个定格瞬间（分镜图只画那一瞬间）；神态像真人表演一样按剧情写，该夸张就夸张、该平静就平静。资产已在上一步锁定，分镜场景沿用资产名。",
  "复制每镜精简提示词到旁聊图生图（操作说明+生图提示词两段，只画定格瞬间、只列本镜用到的资产，风格统一真实手机拍摄并写具体机位/距离/光线），助手选定后直接存到助手电脑目录，不用上传回来，进这步自动检测目录、有图自动折叠。",
  "一键复制任务包到旁聊，助手把整组生成一条视频（单组最长 30 秒，约10秒遵循最佳、动作多拆约10秒一组）：任务包分操作说明（附件顺序与 @ImageN 对应，后期配音与字幕稿也只放这里）+干净生成提示词（真实手机拍摄动态、参考绑定、开场帧；成片无声无字幕——不要任何角色声音和画面文字，声音字幕后期手动配），成片传回来归档。",
  "抖音发布文案 AI 写好，复制就能发；封面复制提示词到旁聊按锁定资产生成、回传选定；整包导出含资产、封面和每组视频。",
];
/** 步骤说明按档位：对白短剧档的说明覆盖经典档，经典档原样。 */
const stepGuideFor = (proj: Project): string => {
  if (isSoloLifeProfile(proj)) {
    const fmt = `${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏" : "竖屏"} · 约${proj.targetDuration}秒`;
    const guides: Record<number, string> = {
      2: `单人生活档（${fmt}）：一个人过日子的生活片，没有固定结构——每集先定结构引擎（15种引擎库，灵感卡带引擎标签、同批不重复；自己写主题则 AI 按主题选主+副引擎）。主题先定这一集发生什么事、靠什么推进。`,
      3: "先定结构引擎（可改、可随机组合、可锁定；改引擎下游标过期、本身不触发生成），再写一段话完整故事+对白表（自言自语/对镜头碎碎念/电话/店员路人画外音为主，单主角、不写双宠对手戏，对方反应可空）+道具账本。不强制核心冲突和递进升级，按所选引擎的节奏走；重新生成默认换引擎（锁定除外）。",
      4: "资产按场景类型定风格：家里可以明亮奶油，超市/街道/餐馆按场所本身干净明亮生成、不硬塞奶油家具；角色/道具中性干净背景。标志色配饰贯穿全片、换装链（雨衣→家居服→浴帽）写进锁定说明，招牌/包装等剧情文字照资产不可镜像乱码。只分析名词实体：窗边/桌边/沙发旁等方位词组不建卡。干净分离不变。",
      5: "生活节奏拆镜：主镜5–8秒+插入/反应2–3秒，镜头词库用环境交代/跟拍/过肩/第一人称爪子/自拍碎碎念/食物俯拍特写/道具插入/反应近景/情绪空镜；每镜标镜头类型、说话人、声音位置，连续性账本含穿搭状态+标志色配饰。纯食物/道具插入镜标「插入」且不带角色。",
      6: `分镜图按 ${proj.aspectRatio} 构图、精致生活实拍风，只画定格瞬间、只列本镜资产；纯插入镜只画食物/道具特写、不带角色。公共场所背景路人远景虚化不互动。`,
      7: "任务包用精简风格句（不重复全文），操作说明带逐句碎碎念/画外音口型时序与环境声；干净提示词仍无声无字幕。分组按8–12秒一组，组内主镜+插入反应短镜。",
      8: "发布文案之外还有后期清单：配音表（碎碎念+画外音）、字幕时间轴、环境声。封面按项目画幅构图、精致生活实拍风，导出整包带对白表、道具账本与后期清单。",
    };
    return guides[proj.step] ?? STEP_GUIDE[proj.step - 1] ?? "";
  }
  if (!isDramaProfile(proj)) return STEP_GUIDE[proj.step - 1] ?? "";
  const fmt = `${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏" : "竖屏"} · 约${proj.targetDuration}秒`;
  const guides: Record<number, string> = {
    2: `职业对白短剧档（${fmt}）：职业身份+对白推进+伏笔回收。主题先定职业、冲突和结尾算账/回收点，方向和灵感都按这个档想。`,
    3: "一段话完整故事之外，还要定对白表（谁说、画内/画外/电话/系统提示、几秒、露不露嘴、对方反应）和伏笔与回收/账本（埋点、回收时机、数字道具状态）。重复梗要变奏升级，结尾回收主要伏笔。",
    4: "真实地点资产：场景按真实地点生成（老小区/楼道/小餐馆等生活痕迹与适度磨损保留，真实但不脏乱失控），角色做穿戴版三视图（职业装帽子背带箱包正/侧/背一致），招牌/箱体 Logo 等剧情文字写进锁定说明、不可镜像乱码。只分析名词实体：窗边/桌边/沙发旁等方位词组不建卡。干净分离不变：场景无主角、道具单件、角色单独。",
    5: "对白节奏拆镜：允许2–4秒对白镜/反应镜/插入镜，切点落在台词转折与表情反应；每镜标镜头类型、说话人、声音位置和连续性账本。复杂动作拆成可生成的动作段，不在一镜塞满。",
    6: `分镜图按 ${proj.aspectRatio} 构图，只画定格瞬间、只列本镜资产与本镜连续性；剧情配角露多少、剧情文字照资产写清，不塞对白表全文。`,
    7: "任务包操作说明带逐句对白与口型时序、画外/电话/系统声标记、环境声拟音清单；干净生成提示词仍无声无字幕，只演口型与动作，剧情文字照资产。组内可含多个短镜，约10秒一组遵循最佳。",
    8: "发布文案之外还有后期清单：多角色配音表、字幕时间轴、金额/招牌等图形特效、环境声。封面按项目画幅构图，导出整包带对白表、伏笔账本与后期清单。",
  };
  return guides[proj.step] ?? STEP_GUIDE[proj.step - 1] ?? "";
};
const GROUP_STATUS = ["待生成", "生成中", "已生成", "需返工"];
/** 真实手机拍摄风格基线（v1.3.0，v1.4.1 起只管成片画面）：分镜图、
 *  封面、视频追求真实世界里真人拿手机拍到的画面，不是渲染图/动画/
 *  影棚棚拍。资产锁定步除外：资产图是参考素材，按明亮奶油风家居
 *  杂志/样板间质感生成（ASSET_STYLE），不加杂物痕迹磨损破旧。
 *  镜头身份不变：萌宠自拍/三脚架/第三人称手机跟拍，镜头后的人
 *  不入画、不提主人身份（萌宠自己就是主人、独立自主）。 */
const REAL_PHONE_STYLE = "真实手机拍摄：像真人用手机在真实生活里随手拍到的照片——手机主摄透视（近大远小自然、画面边缘带一点手机广角透视），光线只用场景里现有的光（窗边自然光或室内真实灯光，有方向、有明暗衰减，允许轻微混合色温，但光线充足清爽、不过曝也不昏暗），真实毛发一根根分明带自然蓬松与杂毛、眼睛有真实反光、鼻头爪垫和衣物材质纹理都在，环境干净明亮整洁、家具崭新整洁（clean bright tidy home, fresh and well-kept）——真实但整洁，真实感来自手机手持/透视/毛发材质，不来自杂物、磨损、昏暗，景深以手机的深景深为主（背景只在贴近拍时轻微变软，不做电影式大虚化），构图带一点随手拍的不完美（主体不必正中、边缘可有真实环境入画）。不过度磨皮美颜、不用影棚布光、不过度电影调色、不做 HDR 过度提亮。镜头是萌宠自拍/三脚架固定机位/第三人称手机跟拍，镜头后的人不入画、不提主人身份。";
/** 视频版真实手机动态：在静态基线之上加手持与运动的真实感。 */
const REAL_PHONE_VIDEO_STYLE = "真实手机拍摄（全组统一，和表情表演、运镜同等重要）：整条视频要像真人拿着手机在真实生活里跟拍到的——手机主摄透视、场景现有光源（窗边自然光/室内真实灯光，有明暗衰减与轻微混合色温，曝光随光线变化有轻微自动适应，但光线充足清爽不昏暗）、真实毛发与材质、环境干净明亮整洁、家具崭新整洁（clean bright tidy home, fresh and well-kept；真实但整洁，真实感来自手机手持/透视/毛发材质，不来自杂物、磨损、昏暗）、手机深景深为主（不做电影式浅景深大虚化）。动态必须真实：手持跟拍带绑着呼吸和脚步的轻微微晃与小幅构图修正、跟随有半拍延迟和重新对准主体的过程，不要云台/滑轨式的完美平滑；三脚架固定机位则真稳定、自拍带手臂距离的轻微晃动。快速动作（挥爪、甩头、尾巴、跑动）带真实运动模糊，毛发和衣物随动作有惯性摆动与滞后，焦点在主体与前景之间切换时有手机自动对焦的短暂寻找与锁定。允许随手拍的不完美：主体偶尔靠近画面边缘、构图先偏一点再修正、曝光和对焦有轻微呼吸感；但主体身份、动作和表情必须始终看得清。光线只用场景现有光源，毛发皮肤保留真实纹理，色彩是手机直出的自然色。镜头后的人不入画、不提主人身份。";
/** 无声无字幕（v1.4.2，用户定）：生成的视频不要任何角色声音、不要
 *  字幕/画面文字，各种角色的声音和字幕用户后期手动配。干净生成
 *  提示词的声音段与画面文字段统一用这两句（所有方向一致，唱歌/
 *  说话方向也只保留张嘴口型表演、不出声）；台词/歌词/叫声/字幕
 *  只留在任务包操作说明的后期稿里，绝不进干净提示词。 */
const SILENT_AUDIO_LINE = "声音（最后）：silent audio track — no speech, no singing, no dialogue, no voiceover, no narration, no animal sounds (no meowing, no barking, no pet vocalization of any kind), no music, no character sound effects; at most an extremely faint room tone. Every character stays completely silent even while their mouth moves; all voices, singing, pet sounds and music will be added manually in post-production.";
const NO_TEXT_LINE = "画面文字（全程）：no subtitles, no captions, no on-screen text, no watermark, no logo — the generated frames contain no words or lettering of any kind. Keep the bottom subtitle-safe area of every shot empty and uncluttered so captions can be added manually in post-production.";
/** 资产锁定生成风格（v1.4.1，用户发参考图定调）：明亮奶油风家居
 *  杂志感——米白/奶油色墙面、浅木地板家具、米白布艺配芥末黄抱枕
 *  点缀、浅木茶几、黄麻地毯、落地窗白纱帘、阳光斜洒、细木框抽象
 *  画、角落绿植；干净整洁、光线明亮柔和、色彩清爽低饱和，像家居
 *  杂志/宜家样板间照片，家具崭新无磨损、无杂物。场景尤其如此，
 *  角色/道具同样明亮干净精致（奶油米白干净背景、明亮柔和光）。 */
const ASSET_STYLE = "bright cream home-magazine asset reference image, clean tidy and refined like a home-magazine / IKEA showroom photo, cream and off-white tones, light natural wood, cream fabric, warm jute and natural fibers, one soft mustard-yellow accent, sheer white curtains, bright soft daylight slanting in, fresh low-saturation colors, brand-new furniture and objects with no wear and no clutter, crisp well-defined materials and textures, photorealistic real fur and real materials, groomed and presentable, no traces of use, no shabbiness, no candid snapshot messiness, no text, no watermark";
const ASSET_NEGATIVE = "text, watermark, logo, 3D render, CGI, animation, cartoon, anime, illustration, plastic look, plush toy look, overly smooth airbrushed fur, beauty filter, excessive cinematic color grading, overdone HDR, artificial AI-generated look, clutter, mess, dirty, stained, scuffed, worn, shabby, worn-out, traces of everyday use, floating subject, floating objects, deformed paws, extra limbs";
/** 职业对白短剧档风格（v1.5.0）：真实地点、生活痕迹与适度磨损是
 *  喜剧与真实感来源——干净明亮护栏和奶油样板间基线只适用于经典档，
 *  不得在本档拦截或洗掉地点特征；真实但不脏乱失控、不猎奇贫穷。
 *  社会配角（顾客/老板/路人）以画外音、电话另一端、第一人称手部、
 *  腿部/背影背景出现，不等于主人身份；负向词只防多余无关人物。
 *  剧情必需文字（招牌/箱体Logo）照资产、不可镜像乱码，只禁无关文字。 */
const REAL_LOCATION_STYLE = "真实地点实拍：像真人拿手机在真实生活地点拍到的照片——老小区、水泥楼道、锈栏杆、裂墙、小餐馆菜单墙、街边摊位这类真实空间，保留生活痕迹与适度磨损（墙面污渍、旧瓷砖、锈迹、贴纸残角、日常杂物各就其位），真实但不脏乱失控、不猎奇贫穷；光线只用场景现有光（楼道窗光、店内灯管、街边天光，有明暗衰减与混合色温），真实毛发与衣物材质、手机主摄透视与深景深，构图带随手拍的不完美。剧情配角按分镜写清露多少（第一人称手部入画、腿部/背影背景、柜台后身影），不出现主人身份。招牌、箱体Logo等剧情必需文字严格照参考资产、清晰可读、不可镜像不可乱码；除此之外画面无字幕无水印无无关文字。";
const REAL_LOCATION_VIDEO_STYLE = "真实地点手机实拍（全组统一）：整条视频像真人拿手机在真实地点跟拍——老小区街道、水泥楼道、锈楼梯、天台、小餐馆这类真实空间，保留生活痕迹与适度磨损（真实但不脏乱失控），场景现有光源（窗光/店内灯管/街边天光，有明暗衰减、曝光轻微自动适应），真实毛发与衣物材质、手机主摄透视与深景深；手持微晃绑呼吸脚步、构图修正与半拍延迟、快速动作真实运动模糊、毛发衣物惯性、自动对焦轻微寻找。低角度拍建筑显高度差、门框第一人称、街道跟拍这类横屏空间构图按分镜走。剧情配角只按分镜露手部/腿部/背影或只出声（后期配），不出现主人身份；招牌与箱体Logo等剧情文字全程照参考资产、不可镜像乱码。";
const DRAMA_NEGATIVE = "watermark, subtitles, captions, unrelated text, mirrored text, garbled lettering, 3D render, CGI, animation, cartoon, anime, illustration, plastic look, plush toy look, overly smooth airbrushed fur, beauty filter, studio lighting, staged studio shoot, excessive cinematic color grading, overdone HDR, artificial AI-generated look, floating subject, floating objects, deformed paws, extra limbs, extra unrelated people, changed identity";
const DRAMA_ASSET_STYLE = "photorealistic real-location asset reference, lived-in real place with everyday traces and moderate wear kept honest (scuffed walls, old tiles, rusted rails, worn furniture, daily objects in place), real available light, real fur and material texture, true-to-life colors, tidy enough to read clearly but never showroom-new, never shabby for spectacle, story-required signage or logo lettering exactly as specified and readable, no watermark, no unrelated text";
const DRAMA_ASSET_NEGATIVE = "watermark, unrelated text, mirrored text, garbled lettering, 3D render, CGI, animation, cartoon, anime, illustration, plastic look, plush toy look, overly smooth airbrushed fur, beauty filter, excessive cinematic color grading, overdone HDR, artificial AI-generated look, floating subject, floating objects, deformed paws, extra limbs";
const DRAMA_NO_TEXT_LINE = "画面文字（全程）：no subtitles, no captions, no watermark and no unrelated on-screen text — the only lettering allowed is story-required signage/logo text exactly as shown in the reference assets, readable, never mirrored and never garbled. Keep the bottom subtitle-safe area empty so captions can be added manually in post-production.";
/** 对白短剧档硬规则（拼进 AI 上下文，覆盖经典档冲突处）。 */
const DRAMA_RULE = "项目档：职业对白短剧（硬规则，覆盖经典档冲突处）。对白是剧情发动机：每个转折靠台词推进，先有对白表（说话人/台词/画内画外电话系统提示/预估秒数/是否露嘴对口型/对方反应）再拆分镜；伏笔与回收/账本先定（埋点、回收时机、数字或道具状态），重复梗变奏升级、结尾回收主要伏笔、算账闭环。场景是真实地点：老小区、水泥楼道、锈栏杆、裂墙、小餐馆菜单墙、街边杂物等生活痕迹与适度磨损保留，真实但不脏乱失控、不猎奇贫穷；干净明亮护栏与奶油样板间基线在本档不适用。社会配角允许出现（顾客/老板/路人：画外音、电话另一端、第一人称手部、腿部/背影背景、柜台后声音），这不等于主人身份，仍不写主人桥段；分镜写清谁入画、露多少、谁只出声。职业身份靠穿戴版三视图锁定（职业装、帽子、背带、随身箱包正/侧/背一致），招牌/箱体Logo等剧情文字照资产、不可镜像乱码，只禁无关文字水印。分镜允许2–4秒对白镜/反应镜/插入镜，切点落在台词转折与表情反应；每镜带连续性账本（道具在谁手里/状态/位置、污渍破损、颜色款式、金额数字）。生成视频仍无声无字幕供后期配音：台词只进对白表与任务包操作说明，干净提示词只演口型动作。";
/** 单人生活档风格（v1.6.0）：真实生活实拍但精致——明亮干净、自然光、
 *  主体清晰居中可读、背景适度柔化、轻微手持感、食物道具特写有质感。
 *  不用业余抓拍词（不完美构图/贴边/对焦寻找/曝光呼吸那一套全不要）；
 *  公共场所背景路人远景虚化不互动、店员只出声；剧情文字照资产。 */
const SOLO_LIFE_STYLE = "真实生活实拍但精致：明亮干净的真实生活画面，自然光/场景现有光充足柔和，主体清晰居中可读、构图干净，背景适度柔化但空间关系清楚，轻微手持感（稳定不晃），真实毛发一根根分明、衣物与食物材质纹理真实，食物与道具特写有质感（热气蒸汽、油光、纹理细节都拍出来）。家里、超市、街道、餐馆都整洁明亮；公共场所允许背景路人远景虚化路过、不与主角互动，店员只出声不抢镜。招牌、包装等剧情文字照参考资产、清晰可读、不可镜像乱码；除此之外无字幕无水印无无关文字。";
const SOLO_LIFE_VIDEO_STYLE = "真实生活实拍但精致（全组统一）：明亮干净、自然光充足，主体清晰居中可读、背景适度柔化，轻微手持感且运镜平稳，真实毛发与食物道具材质，食物特写带热气与纹理质感；公共场所背景路人远景虚化不互动，剧情文字照资产不可镜像乱码。";
const SOLO_NEGATIVE = "watermark, subtitles, captions, unrelated text, mirrored text, garbled lettering, 3D render, CGI, animation, cartoon, anime, illustration, plastic look, plush toy look, overly smooth airbrushed fur, beauty filter, studio lighting, staged studio shoot, excessive cinematic color grading, overdone HDR, artificial AI-generated look, shabby, worn, dirty, cluttered, dim, floating subject, floating objects, deformed paws, extra limbs, close-up unrelated people, people stealing focus, changed identity";
const SOLO_NO_TEXT_LINE = "画面文字（全程）：no subtitles, no captions, no watermark and no unrelated on-screen text — the only lettering allowed is story-required signage/packaging text exactly as shown in the reference assets, readable, never mirrored and never garbled. Keep the bottom subtitle-safe area empty so captions can be added manually in post-production.";
const SOLO_ASSET_STYLE = "neutral clean bright asset reference, photorealistic, true-to-life colors, bright even daylight, tidy and refined; home scenes may use a warm cream home-magazine tone, while supermarkets, streets and restaurants keep their own real place character clean and bright (no forced cream furniture, no mustard-yellow accents outside the home); character and prop assets on a clean neutral background";
const SOLO_RULE = "项目档：单人生活档（硬规则，覆盖经典档冲突处）。单主角一个人过日子，没有固定剧本骨架：每集先定结构引擎（15种引擎库选1个主引擎+至多1个副引擎），原「日常触发→小欲望→出门采购→回家仪式→小代价→情绪收尾」只是引擎库中的「小欲望仪式」一种，禁止每集默认套用、禁止默认出门采购回家吃饭。不强制核心冲突/递进升级/钩子类型库，不写双宠对手戏。对白以自言自语、对镜头碎碎念、电话、店员/路人画外音为主，对白表 reaction 可空。成片是真实生活实拍但精致：明亮干净、自然光、主体清晰居中可读、背景适度柔化、轻微手持感、食物道具特写有质感；公共场所背景路人远景虚化不互动、店员只出声。表情强度是题材分布不是克制规则：大半镜1–2档微表情、高潮3档、5档只留真笑点。每镜连续性账本含穿搭状态（雨衣/家居服/浴帽等）+标志色配饰贯穿全片，换装要有交代。资产按场景类型：奶油样板间只适用于家里，超市/街道/餐馆按场所本身干净明亮。生成视频仍无声无字幕供后期配音，台词只进对白表与任务包操作说明。引擎库："+soloEngineLibraryText+"。"+SOLO_VARIABLES+SOLO_ANTI_CLICHE;
const NEGATIVE = "text, watermark, logo, 3D render, CGI, animation, cartoon, anime, illustration, plastic look, plush toy look, overly smooth airbrushed fur, beauty filter, studio lighting, staged studio shoot, excessive cinematic color grading, overdone HDR, artificial AI-generated look, shabby, worn, dirty, cluttered, dim, messy, floating subject, floating objects, deformed paws, extra limbs";
/** 按景别给分镜图一个具体的手机机位/距离（精简提示词里写具体，
 *  不只写「写实」）：距离按景别估，角度照 shotSize 里已写的机位，
 *  没写就默认蹲下在萌宠眼睛高度附近拿手机拍。 */
const phoneFramingOf = (shot: Shot): string => {
  const size = shot.shotSize;
  const dist = /特写/.test(size) ? "手机距主体约0.3–0.6米贴近拍"
    : /中近景/.test(size) ? "手机距主体约1–1.8米"
    : /近景/.test(size) ? "手机距主体约0.6–1.2米"
    : /全景|远景/.test(size) ? "手机距主体约2.5–4.5米把环境一起拍进来"
    : "手机距主体约1.5–2.5米";
  const angle = /自拍/.test(size) ? "手臂距离的自拍角度、轻微俯拍"
    : /俯/.test(size) ? "手机在主体上方俯拍"
    : /仰|低机位|贴地/.test(size) ? "手机放低、接近地面仰拍"
    : "机位约在萌宠眼睛高度、略高于它一点，像人蹲下拿手机拍";
  return `机位：${angle}，${dist}；光线按场景现有光源的方向和明暗来，不要另加补光。`;
};
/** 一键生成全部的并发：实测 5 项并行（每项2张、共10张图同时生成）全部成功，
 *  按最大值的 80% 定为同时生成 4 项（8 张），其余按顺序排队、空位出来自动进入下一轮。 */
const BATCH_CONCURRENCY = 4;
/** 文本签名：依据文本改了，下游提示词/任务包签名对不上、标已过期。 */
const textSigOf = (text: string): string => {
  const str = text.trim();
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return str ? `${str.length}:${h.toString(36)}` : "";
};
/** 资产分析依据签名：剧本+主题/选题（资产锁定在分镜之前，不依赖分镜）；
 *  再含档位/格式/引擎/对白表/账本，切换档位或改对白后资产步会重新分析。 */
const assetBasisSig = (proj: Project): string =>
  textSigOf([proj.script.trim(), proj.topic.trim(), proj.hook.trim(), proj.idea.trim(), proj.direction,
    proj.formatProfile, proj.aspectRatio, soloEngineSigOf(proj),
    String(proj.targetDuration),
    proj.dialogueLines.map((d) => `${d.speaker}:${d.line}`).join(";"),
    proj.setupPayoffs.map((x) => `${x.setup}->${x.payoff}`).join(";")].join("\n---\n"));
/** 对白表+账本+格式签名：改动后已拆分镜/已复制任务包标过期。 */
const dramaSigOf = (proj: Project): string =>
  textSigOf(JSON.stringify({
    p: proj.formatProfile, a: proj.aspectRatio, t: proj.targetDuration,
    d: proj.dialogueLines, s: proj.setupPayoffs,
    e: soloEngineSigOf(proj),
  }));
/** 分镜拆解依据签名：剧本+主题/对白表/账本/档位格式/引擎/资产名。
 *  改了而分镜没重拆，界面提示；下游提示词签名也含剧本签名。 */
const storyboardBasisSig = (proj: Project): string =>
  textSigOf(JSON.stringify({
    script: proj.script.trim(), topic: proj.topic.trim(), hook: proj.hook.trim(),
    idea: proj.idea.trim(), direction: proj.direction,
    p: proj.formatProfile, a: proj.aspectRatio, t: proj.targetDuration,
    d: proj.dialogueLines, s: proj.setupPayoffs, e: soloEngineSigOf(proj),
    assets: proj.assets.map((x) => `${x.kind}:${x.name.trim()}`),
  }));

/* ---- 资产名词过滤（v1.8.0，客户端与服务端同一份，改这里同步改服务端）----
   资产分析只分析名词实体：能画成一张资产图的具体角色/场景地点/道具
   物件。方位/位置词组（窗边/桌边/沙发旁/桌子上/屋里/门外/身后/中间
   等一切 X边/X旁/X上/X下/X里/X外/X前/X后）、动作、状态、情绪、时间、
   天气、光线、氛围、声音、关系、抽象概念、身体部位、镜头说法一律
   不建卡。服务端提取提示词先写死规则，这里再做确定性兜底：AI 漏出
   方位词组也自动丢弃；能独立成景的地点名词规范化（海边→海滩、
   湖边→湖畔等），「桌子上的火锅」这类方位修饰+名词取后面的名词。
   只过滤 AI 分析结果；用户手动新建/改名的资产卡、已有项目已建的卡
   都不受影响，绝不自动删除用户数据。 */
/* asset-noun-filter:start */
const ASSET_NOUN_NORMALIZE: Record<string, string> = {
  "海边": "海滩", "湖边": "湖畔", "河边": "河畔", "江边": "江畔", "溪边": "溪畔",
  "海边场景": "海滩", "湖边场景": "湖畔", "河边场景": "河畔",
};
const ASSET_NON_NOUN_EXACT = new Set([
  "开心", "难过", "生气", "害怕", "委屈", "得意", "害羞", "崩溃", "惊讶", "好奇",
  "撒娇", "抗拒", "警惕", "沉思", "氛围", "气氛", "氛围感", "阳光", "月光", "灯光",
  "光线", "阴影", "天气", "下雨", "下雪", "晴天", "雨天", "雪天", "阴天", "清晨",
  "傍晚", "夜晚", "中午", "早上", "晚上", "上午", "下午", "时间", "声音", "音乐",
  "关系", "友情", "爱情", "梦想", "回忆", "心情", "情绪", "状态", "动作", "镜头",
  "特写", "近景", "远景", "全景", "中景", "画面", "背景", "前景", "爪子", "尾巴",
  "胡须", "眼睛", "耳朵", "鼻子", "嘴巴", "脸颊", "身体", "头发", "手指", "脚趾",
  "中间", "附近", "周围", "旁边", "上面", "下面", "里面", "外面", "前面", "后面",
  "角落", "屋里", "门外", "身后", "雨", "雪", "风", "云", "头", "手", "脚", "日出", "日落",
]);
const normalizeAssetNounName = (raw: string): string | null => {
  const name = raw.trim().replace(/\s+/g, "");
  if (!name) return null;
  const core = name.replace(/[（(][^）)]*[）)]$/, "").trim();
  if (!core) return null;
  const normalized = ASSET_NOUN_NORMALIZE[core];
  if (normalized) return normalized;
  // 「桌子上的火锅/窗边的沙发/屋里的桌子」：方位修饰丢掉，取后面的名词。
  const ofMatch = core.match(/^.+?(?:旁边|上面|下面|里面|外面|前面|后面|中间|附近|周围|边|旁|上|下|里|外|前|后|中|处)的(.{2,})$/);
  if (ofMatch?.[1]) return normalizeAssetNounName(ofMatch[1]);
  if (ASSET_NON_NOUN_EXACT.has(core)) return null;
  if (/^(坐在|站在|躺在|放在|拿着|看着|走向|跑向|来到|进入|离开|望着|盯着)/.test(core)) return null;
  // 方位后缀结尾的依附词组丢弃；花边/裙边/毛边/高中/初中是真名词，保留。
  if (/(?:旁边|附近|周围|上面|下面|里面|外面|前面|后面|中间|上方|下方|前方|后方|内侧|外侧|一侧|两侧|角落|边|旁|上|下|里|外|前|后|中|处)$/.test(core)
    && !["花边", "裙边", "毛边", "高中", "初中", "中专"].includes(core)) return null;
  return name;
};
const filterAssetNounEntities = <T extends { name: string; category?: string }>(entities: T[]): T[] => {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const e of entities) {
    const name = normalizeAssetNounName(e.name);
    if (!name) continue;
    const key = `${e.category ?? ""}:${name.replace(/[（(][^）)]*[）)]$/, "").trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...e, name });
  }
  return out;
};
/* asset-noun-filter:end */

/** 后期清单（对白短剧档发布/导出）：多角色配音表、字幕时间轴、
 *  金额/招牌等图形特效、环境声拟音——全部由对白表+分镜派生。 */
const postProductionText = (proj: Project, title: string): string => {
  const speakers = [...new Set([
    ...proj.dialogueLines.map((d) => d.speaker.trim()),
    ...proj.shots.map((x) => x.speaker.trim()),
  ].filter(Boolean))];
  const voiceRows = speakers.map((name) => {
    const lines = proj.dialogueLines.filter((d) => d.speaker.trim() === name);
    const shotLines = proj.shots.filter((x) => x.speaker.trim() === name && x.subtitle.trim());
    const total = lines.reduce((sum, d) => sum + (d.seconds || 0), 0);
    return `- ${name}：对白表 ${lines.length} 句${total ? `约${total}秒` : ""}，分镜落点 ${shotLines.length} 镜；渠道 ${[...new Set([...lines.map((d) => d.channel), ...shotLines.map((x) => x.dialogueChannel || "画内")])].join("/") || "画内"}${lines.some((d) => d.channel === "电话") ? "（电话声做听筒滤波）" : ""}${lines.some((d) => d.channel === "系统提示") ? "（系统提示用电子提示音+合成声）" : ""}`;
  });
  let acc = 0;
  const subRows = proj.shots.map((x, i) => {
    const row = `- ${acc}–${acc + x.duration}秒 镜${i + 1}${x.speaker.trim() ? ` ${x.speaker.trim()}${x.dialogueChannel ? `（${x.dialogueChannel}）` : ""}` : ""}：「${x.subtitle.trim() || "（无字幕）"}」`;
    acc += x.duration;
    return row;
  });
  const fxRows = [
    ...proj.setupPayoffs.filter((x) => x.ledger.trim()).map((x) => `- 账本特效：${x.ledger.trim()}（埋点：${x.setup.trim()}；回收：${x.payoff.trim()}${x.timing.trim() ? `，时机 ${x.timing.trim()}` : ""}）`),
    ...proj.shots.map((x, i) => ({ x, i })).filter(({ x }) => x.shotType === "插入" || /金额|招牌|Logo|数字|特效/.test(`${x.action} ${x.continuityState}`))
      .map(({ x, i }) => `- 镜${i + 1}插入/图形：${x.action.trim()}${x.continuityState.trim() ? `（连续性：${x.continuityState.trim()}）` : ""}`),
  ];
  const ambRows = proj.shots.map((x, i) => ({ x, i })).filter(({ x }) => x.sound.trim())
    .map(({ x, i }) => `- 镜${i + 1}：${x.sound.trim()}`);
  return [
    `《${title}》后期清单（${profileLabelOf(proj)} · ${proj.aspectRatio} · 约${proj.targetDuration}秒）`,
    "生成视频无声无字幕，以下全部后期手动配：",
    "",
    "【多角色配音表】",
    ...(voiceRows.length > 0 ? voiceRows : ["- （对白表还没填说话人）"]),
    "",
    "【字幕时间轴】",
    ...(subRows.length > 0 ? subRows : ["- （还没有分镜）"]),
    "",
    "【图形特效（金额/招牌/账本）】",
    ...(fxRows.length > 0 ? fxRows : ["- （无）"]),
    "",
    "【环境声与拟音】",
    ...(ambRows.length > 0 ? ambRows : ["- （分镜声音稿还没填）"]),
  ].join("\n");
};
/** 无表情镜判断：神态明确写了「无表情」，这一镜就按平静状态演。 */
const isCalmShot = (shot: Shot): boolean =>
  /无表情/.test(shot.expression) && !/情绪[:：]/.test(shot.expression);

/** 定格瞬间（分镜图只画这一瞬间）：优先用 freezeMoment 字段；旧项目
 *  没填时从动作串取第一段兜底，绝不把整条箭头动作链塞给生图。 */
const freezeMomentOf = (shot: Shot): string => {
  const f = shot.freezeMoment.trim();
  if (f) return f;
  const first = shot.action.split(/→|->|；|;/)[0]?.trim() ?? "";
  return first;
};
/** 神态矛盾：写了无表情又写了具体情绪/面部动作，或定格瞬间里有
 *  明显表情而神态写无表情——分镜图以定格瞬间那一刻的状态为准，
 *  界面在分镜步提示修正神态字段。 */
const expressionConflict = (shot: Shot): boolean => {
  if (!isCalmShot(shot)) return false;
  if (/情绪[:：]|强度\s*[1-5]|面部[:：]/.test(shot.expression)) return true;
  return /惊讶|警惕|害怕|生气|委屈|得意|撒娇|抗拒|瞪大眼|咧嘴|炸毛/.test(shot.freezeMoment);
};
/** 定格那一刻的单一神态状态：从神态字段提取，不写变化过程。
 *  矛盾时以定格瞬间为准；无表情就一句自然平静。 */
const freezeExpressionState = (shot: Shot): string => {
  if (expressionConflict(shot)) {
    return "以定格瞬间那一刻的表情为准（神态字段与无表情标记矛盾，已按定格瞬间取状态）";
  }
  const expr = shot.expression.trim();
  if (!expr) return "按定格瞬间和剧情演这一刻的神态";
  if (isCalmShot(shot)) return "无表情，自然平静，眼神放松/专注，呼吸平稳";
  const parts = expr.split(/[；;]/).map((x) => x.trim()).filter(Boolean)
    .filter((x) => !x.startsWith("变化"))
    .map((x) => x.replace(/（强度\s*[1-5]\/5）|\(强度\s*[1-5]\/5\)/g, ""));
  return `${parts.join("；")}（只画定格这一刻的状态）`;
};
/** 资产名是否在本镜文本里被提到（过滤未用到资产用）：去掉括号
 *  说明后整名或分段名出现在文本里算用到。 */
const assetMentionedIn = (name: string, text: string): boolean => {
  const core = name.replace(/[（(].*?[）)]/g, "").trim();
  if (!core || !text) return false;
  if (text.includes(core)) return true;
  return core.split(/[·・、,，/／\s]+/).filter((x) => x.length >= 2).some((x) => text.includes(x));
};

function mkShot(p: Partial<Shot>): Shot {
  return { id: uid(), duration: 5, shotSize: "", camera: "", expression: "", action: "", freezeMoment: "", scene: "", continuity: "", subtitle: "", sound: "", shotType: "", speaker: "", dialogueChannel: "", continuityState: "", keyframeImageId: null, keyframeDone: false, candidates: [], ...p };
}
function mkAsset(p: Partial<Asset>): Asset {
  return { id: uid(), kind: "角色", name: "", imageId: null, candidates: [], reusedFrom: null, reuseDismissed: [], lockNote: "", enhancePrompt: "", enhanceLog: [], ...p };
}
function mkDialogueLine(p: Partial<DialogueLine>): DialogueLine {
  return { id: uid(), speaker: "", line: "", channel: "画内", seconds: 3, lipSync: true, reaction: "", ...p };
}
function mkSetupPayoff(p: Partial<SetupPayoff>): SetupPayoff {
  return { id: uid(), setup: "", payoff: "", timing: "", ledger: "", ...p };
}
function mkScene(p: Partial<Scene>): Scene {
  return { id: uid(), title: "", action: "", dialogue: "", emotion: "", ...p };
}

/** 剧本就是一段完整故事。进入第三步为空时 AI 自动生成；已有内容（含旧版详细剧本）不自动覆盖。 */
const SCRIPT_BRIEF = "基于已选萌宠参考图信息、主题与选定选题方向，写一段完整故事：一段话约150-300字，起因、经过、转折或笑点、结尾讲清楚。萌宠就是一个小小的人，按完整人类生活、职业、社交和情感写，性格、情绪和动作在故事里正常带出。不要场次、时间段、镜头、字幕、叫声这些细节，那些后面资产/分镜步再拆。";
const scriptBriefFor = (proj: Project): string => isSoloLifeProfile(proj)
  ? `单人生活档：先定结构引擎再写一段完整故事（约400-700字一段话，${proj.aspectRatio}、约${proj.targetDuration}秒能演完），按所选引擎的节奏写顺，不强制核心冲突/递进升级；${soloEngineBrief(proj)}同时给出对白表（逐句：说话人、台词、画内/画外/电话/系统提示、预估秒数、是否露嘴对口型、对方反应可空——自言自语/对镜头碎碎念/电话/店员路人画外音为主，单主角不写双宠对手戏）和道具账本（关键道具/食物的来源、状态与去向），并把选定的主/副引擎 id 填回 soloPrimaryEngine/soloSecondaryEngine。`
  : isDramaProfile(proj)
  ? `职业对白短剧：写一段完整故事（约400-700字一段话，${proj.aspectRatio}、约${proj.targetDuration}秒能演完），职业身份、冲突升级、重复梗变奏、结尾回收伏笔/算账闭环都讲清；同时给出对白表（逐句：说话人、台词、画内/画外/电话/系统提示、预估秒数、是否露嘴对口型、对方反应）和伏笔与回收/账本（埋点、回收时机、数字或道具状态）。社会配角以画外音/电话/手部入画出现，不写主人。`
  : SCRIPT_BRIEF;
const storyboardBriefFor = (proj: Project): string => isSoloLifeProfile(proj)
  ? `按剧本+对白表+道具账本拆分镜（${proj.aspectRatio}、总时长约${proj.targetDuration}秒）：主镜5–8秒+插入/反应2–3秒，镜头词库（环境交代/跟拍/过肩/第一人称爪子/自拍碎碎念/食物俯拍特写/道具插入/反应近景/情绪空镜）；每镜标镜头类型（对白/反应/插入/动作/交代）、说话人、声音位置、连续性账本（含穿搭状态+标志色配饰+道具食物状态）；纯食物/道具/空镜插入标「插入」且动作定格不提主角名字、不带角色；有主角的镜在动作与定格里写主角名字；表情大半1–2档微表情、高潮3档；分镜节奏服从本集结构引擎（节拍可删减重排跳跃，不把分镜凑成采购-回家-吃饭-代价链，除非引擎就是小欲望仪式）；场景名沿用已锁定资产名。`
  : isDramaProfile(proj)
  ? `按剧本+对白表+伏笔账本拆分镜（${proj.aspectRatio}、总时长约${proj.targetDuration}秒）：对白镜/反应镜/插入镜允许2–4秒，切点落在台词转折与表情反应；每镜标镜头类型（对白/反应/插入/动作/交代）、说话人、声音位置（画内/画外/电话/系统提示）、连续性账本（道具持有者/状态/位置、污渍破损、颜色款式、金额数字）；复杂动作拆成可生成的动作段；场景名沿用已锁定资产名。`
  : "按剧本拆分镜：严格照剧本的故事顺序、画面和表演拆，长镜为主（5秒、10秒左右起，可更长甚至一镜到底，单镜最长30秒），不拆碎镜；萌宠就是一个小小的人，神态和动作按剧情正常写，该夸张就夸张、该平静就平静；场景名沿用已锁定资产的名字";

/** 新项目：每步为空，不带任何默认内容或示例。 */
function emptyProject(idea = "", direction = ""): Project {
  return {
    v: 3, step: 1, stepOrderV: 4, topicRoute: "manual", formatProfile: "classic", aspectRatio: "9:16", targetDuration: 30, dialogueLines: [], setupPayoffs: [], shotsDramaSig: "", soloEngine: { primary: "", secondary: "", locked: false }, visionSoloEngineSig: "", shotsScriptSig: "", idea, direction: directionDef(direction) ? direction : "", topic: "", hook: "", script: "", vision: "", shotsVisionSig: "", scenes: [], assets: [], shots: [],
    publish: { title: "", body: "", tags: "", pinned: "", coverText: "", aiLabel: true },
    groupStatus: {}, groupVideos: {}, coverImageId: null, coverCandidates: [], qcDone: {}, qcByImage: {}, extractSig: "",
    promptSigs: { keyframe: {}, video: {} },
  };
}

/** 打开已有项目：保留用户自己的内容，只做结构迁移。 */
function normalizeProject(raw: unknown): Project {
  const base = emptyProject();
  if (!raw || typeof raw !== "object") return base;
  const o = raw as Record<string, unknown>;
  const src = (o.factory && typeof o.factory === "object" ? o.factory : o) as Record<string, unknown>;
  const oldStep = typeof src.step === "number" ? src.step : 1;
  const stepMap: Record<number, number> = { 1: 1, 2: 2, 3: 2, 4: 3, 5: 5, 6: 6, 7: 7, 8: 8, 9: 7, 10: 9 };
  const assets = (Array.isArray(src.assets) ? src.assets : []) as Array<Record<string, unknown>>;
  const shots = (Array.isArray(src.shots) ? src.shots : []) as Array<Record<string, unknown>>;
  const scenes = (Array.isArray(src.scenes) ? src.scenes : []) as Array<Record<string, unknown>>;
  const publish = (src.publish ?? {}) as Record<string, unknown>;
  // 步号映射到8步新顺序（v1.8.0 删除成片想象步）：3版9步（成片想象4/
  // 资产5/分镜6/分镜图7/视频8/发布9）原4、5步都落到新第4步资产锁定，
  // 原6-9步顺移为5-8；2版8步（资产4/分镜5/分镜图6/视频7/发布8）与新
  // 顺序一致、不动；更旧版（分镜4/资产5，无 stepOrderV）分镜→5、资产→4，
  // 其余不变；非 v3 先按 stepMap 换算到3版9步再顺移。数据原样保留
  // （含旧 vision 字段），保存后带 stepOrderV=4 不再重复映射。
  const toEightSteps = (n: number): number =>
    n <= 3 ? n : n <= 5 ? 4 : Math.min(8, n - 1);
  const rawStep = src.v === 3 ? Math.min(9, Math.max(1, oldStep)) : (stepMap[oldStep] ?? 1);
  const mapStep = (n: number): number => {
    if (src.stepOrderV === 4) return Math.min(8, Math.max(1, n));
    if (src.v !== 3) return toEightSteps(n);
    if (src.stepOrderV === 3) return toEightSteps(n);
    if (src.stepOrderV === 2) return Math.min(8, Math.max(1, n));
    return n === 4 ? 5 : n === 5 ? 4 : Math.min(8, Math.max(1, n));
  };
  return {
    ...base,
    stepOrderV: 4,
    step: mapStep(rawStep),
    // 旧项目没有路线字段：已带方向+主题的是灵感卡定下的，回到灵感路线
    // 显示已定主题（不再冒出 AI想象要二次生成）；其余默认自己想主题。
    topicRoute: src.topicRoute === "inspire" || src.topicRoute === "manual"
      ? src.topicRoute
      : directionDef(String(src.direction ?? "")) && String(src.idea ?? "").trim() ? "inspire" : "manual",
    // 旧项目无档位字段按经典档打开（9:16/约30秒），内容不回改。
    formatProfile: src.formatProfile === "dialogue-drama" ? "dialogue-drama" : src.formatProfile === "solo-life" ? "solo-life" : "classic",
    aspectRatio: src.aspectRatio === "16:9" ? "16:9" : "9:16",
    targetDuration: typeof src.targetDuration === "number" && src.targetDuration > 0 ? src.targetDuration : 30,
    dialogueLines: (Array.isArray(src.dialogueLines) ? src.dialogueLines : [])
      .filter((x) => x && typeof x === "object")
      .map((x) => { const d = x as Record<string, unknown>; return mkDialogueLine({
        id: String(d.id ?? uid()), speaker: String(d.speaker ?? ""), line: String(d.line ?? ""),
        channel: (["画内", "画外", "电话", "系统提示"].includes(String(d.channel)) ? String(d.channel) : "画内") as DialogueLine["channel"],
        seconds: typeof d.seconds === "number" ? d.seconds : 3,
        lipSync: d.lipSync !== false, reaction: String(d.reaction ?? ""),
      }); }),
    setupPayoffs: (Array.isArray(src.setupPayoffs) ? src.setupPayoffs : [])
      .filter((x) => x && typeof x === "object")
      .map((x) => { const d = x as Record<string, unknown>; return mkSetupPayoff({
        id: String(d.id ?? uid()), setup: String(d.setup ?? ""), payoff: String(d.payoff ?? ""),
        timing: String(d.timing ?? ""), ledger: String(d.ledger ?? ""),
      }); }),
    shotsDramaSig: String(src.shotsDramaSig ?? ""),
    // v1.6.1 结构引擎：旧项目无字段按未定打开、内容不回改；非法 id 丢弃。
    soloEngine: (() => {
      const se = (src.soloEngine ?? {}) as Record<string, unknown>;
      const prim = String(se.primary ?? "");
      const sec = String(se.secondary ?? "");
      return {
        primary: prim === "random" || soloEngineOf(prim) ? prim : "",
        secondary: soloEngineOf(sec) && sec !== prim ? sec : "",
        locked: se.locked === true,
      };
    })(),
    visionSoloEngineSig: String(src.visionSoloEngineSig ?? ""),
    shotsScriptSig: String(src.shotsScriptSig ?? ""),
    idea: String(src.idea ?? src.topic ?? ""),
    direction: directionDef(String(src.direction ?? "")) ? String(src.direction) : "",
    topic: String(src.topic ?? ""),
    hook: String(src.hook ?? ""),
    script: String(src.script ?? ""),
    vision: String(src.vision ?? ""),
    shotsVisionSig: String(src.shotsVisionSig ?? ""),
    scenes: scenes.map((s) => mkScene({ id: String(s.id ?? uid()), title: String(s.title ?? ""), action: String(s.action ?? ""), dialogue: String(s.dialogue ?? ""), emotion: String(s.emotion ?? "") })),
    assets: assets
      .filter((a) => a.kind === "角色" || a.kind === "场景" || a.kind === "道具")
      .map((a, i) => {
        // 旧版正/侧/背三槽位迁移：原正面图（没有则依次取已锁定图/侧面/背面）成为该萌宠的三视图参考图，不丢图。
        const slots = (a.slots ?? {}) as Record<string, unknown>;
        const imageId = typeof slots.front === "number" ? slots.front
          : typeof a.imageId === "number" ? a.imageId
          : typeof slots.side === "number" ? slots.side
          : typeof slots.back === "number" ? slots.back : null;
        const rf = (a.reusedFrom ?? null) as Record<string, unknown> | null;
        const reusedFrom: ReuseSource | null = rf && typeof rf.projectId === "number"
          && typeof rf.sourcePath === "string" && rf.sourcePath
          ? {
              projectId: rf.projectId,
              projectTitle: String(rf.projectTitle ?? ""),
              code: String(rf.code ?? ""),
              name: String(rf.name ?? ""),
              kind: (rf.kind === "场景" || rf.kind === "道具" ? rf.kind : "角色") as Asset["kind"],
              sourcePath: rf.sourcePath,
              sourceImageId: typeof rf.sourceImageId === "number" ? rf.sourceImageId : 0,
            }
          : null;
        return mkAsset({
          id: String(a.id ?? uid()),
          code: typeof a.code === "string" && a.code ? a.code : `A${String(i + 1).padStart(2, "0")}`,
          kind: a.kind as Asset["kind"],
          name: String(a.name ?? ""),
          imageId,
          candidates: Array.isArray(a.candidates) ? (a.candidates as number[]) : [],
          reusedFrom,
          reuseDismissed: Array.isArray(a.reuseDismissed)
            ? (a.reuseDismissed as unknown[]).filter((x): x is string => typeof x === "string")
            : [],
          lockNote: String(a.lockNote ?? ""),
          enhancePrompt: String(a.enhancePrompt ?? ""),
          enhanceLog: Array.isArray(a.enhanceLog)
            ? (a.enhanceLog as Array<Record<string, unknown>>)
                .filter((x) => x && typeof x.text === "string")
                .map((x) => ({
                  text: String(x.text), enhanced: String(x.enhanced ?? ""),
                  at: typeof x.at === "number" ? x.at : 0,
                  imageIds: Array.isArray(x.imageIds) ? (x.imageIds as number[]) : [],
                }))
            : [],
        });
      }),
    shots: shots.map((s, i) => mkShot({
      id: String(s.id ?? uid()),
      code: typeof s.code === "string" && s.code ? s.code : `K${String(i + 1).padStart(2, "0")}`,
      duration: typeof s.duration === "number" ? s.duration : 5,
      shotSize: String(s.shotSize ?? ""), camera: String(s.camera ?? ""), expression: String(s.expression ?? ""), action: String(s.action ?? ""), freezeMoment: String(s.freezeMoment ?? ""), scene: String(s.scene ?? ""),
      continuity: String(s.continuity ?? ""), subtitle: String(s.subtitle ?? ""),
      sound: String(s.sound ?? s.meow ?? ""),
      shotType: String(s.shotType ?? ""), speaker: String(s.speaker ?? ""),
      dialogueChannel: String(s.dialogueChannel ?? ""), continuityState: String(s.continuityState ?? ""),
      keyframeImageId: typeof s.keyframeImageId === "number" ? s.keyframeImageId : null,
      // 旧版已上传回填锁定的分镜图在检测前临时视为已保存。
      keyframeDone: s.keyframeDone === true || typeof s.keyframeImageId === "number",
      candidates: Array.isArray(s.candidates) ? (s.candidates as number[]) : [],
    })),
    publish: {
      title: String(publish.title ?? ""), body: String(publish.body ?? ""), tags: String(publish.tags ?? ""),
      pinned: String(publish.pinned ?? ""), coverText: String(publish.coverText ?? ""),
      aiLabel: publish.aiLabel !== false,
    },
    groupStatus: (src.groupStatus ?? {}) as Record<string, string>,
    groupVideos: (src.groupVideos ?? {}) as Record<string, number>,
    coverImageId: typeof src.coverImageId === "number" ? src.coverImageId : null,
    coverCandidates: Array.isArray(src.coverCandidates) ? (src.coverCandidates as number[]) : [],
    qcDone: (src.qcDone ?? {}) as Record<string, boolean>,
    qcByImage: (src.qcByImage ?? {}) as Record<string, QcResult>,
    extractSig: String(src.extractSig ?? ""),
    promptSigs: (() => {
      const ps = (src.promptSigs ?? {}) as Record<string, unknown>;
      const rec = (v: unknown): Record<string, string> =>
        v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x === "string")) as Record<string, string>
          : {};
      return { keyframe: rec(ps.keyframe), video: rec(ps.video) };
    })(),
  };
}

/** 视频分组（v1.6.0 修复贪心塞满30秒）：经典档总时长≤30秒仍1组
 *  （既有承诺不变）；长片（职业/单人生活档，及经典档超30秒）按
 *  场景/动作单元分8–12秒一组——累计到8秒以上遇场景变化就断组，
 *  累计加下一镜超过12秒就断组；单镜本身超12秒单独成组。 */
function groupShots(shots: Shot[], profile?: string): Array<{ group: number; shots: Shot[]; seconds: number }> {
  const total = shots.reduce((sum, x) => sum + x.duration, 0);
  const longForm = profile === "dialogue-drama" || profile === "solo-life" || total > 30;
  if (!longForm) {
    return shots.length > 0 ? [{ group: 1, shots: [...shots], seconds: total }] : [];
  }
  const groups: Array<{ group: number; shots: Shot[]; seconds: number }> = [];
  for (const shot of shots) {
    const cur = groups[groups.length - 1];
    const lastInCur = cur?.shots[cur.shots.length - 1];
    const sceneBreak = Boolean(cur && cur.seconds >= 8 && lastInCur && shot.scene.trim()
      && lastInCur.scene.trim() && shot.scene.trim() !== lastInCur.scene.trim());
    if (!cur || cur.seconds + shot.duration > 12 || sceneBreak) {
      groups.push({ group: groups.length + 1, shots: [shot], seconds: shot.duration });
    } else {
      cur.shots.push(shot);
      cur.seconds += shot.duration;
    }
  }
  return groups;
}


/** 资产生图的故事上下文：剧本全文 + 主题/对白表/账本（资产锁定在
 *  分镜拆解之前，不依赖分镜）。资产卡没有锁定特征描述，生图靠这份上下文
 *  判断这项资产在剧情里到底是什么——形态、真实尺度、材质、用法
 *  （剧情要真校车就不能生成汽车小模型）。 */
function assetStoryContext(proj: Project, asset: Asset): string {
  const name = asset.name.trim();
  const lines = [
    PET_PERSONA,
    isDramaProfile(proj) ? DRAMA_RULE : isSoloLifeProfile(proj) ? SOLO_RULE : "",
    `项目格式：${profileLabelOf(proj)} · ${proj.aspectRatio} · 约${proj.targetDuration}秒`,
    `要生成的资产：[${asset.kind}] ${name || "未命名"}`,
    asset.lockNote.trim() && `穿戴/文字锁定说明（必须照此）：${asset.lockNote.trim()}`,
    isDialogueProfile(proj) && proj.setupPayoffs.length > 0 && `${isSoloLifeProfile(proj) ? "道具账本" : "伏笔与回收/账本"}：${proj.setupPayoffs.map((x) => `埋「${x.setup}」→收「${x.payoff}」${x.ledger ? `（${x.ledger}）` : ""}`).join("；")}`,
    proj.topic && `选题：${proj.topic}`,
    proj.script.trim() && `剧本（一段完整故事）：${proj.script.trim()}`,
    isDialogueProfile(proj) && proj.dialogueLines.length > 0 && `对白表：${proj.dialogueLines.map((d) => `${d.speaker}（${d.channel}）：「${d.line}」`).join("；")}`,
    proj.assets.length > 0 && `本集全部资产：${proj.assets.map((a) => `[${a.kind}]${a.name || "未命名"}`).join("、")}`,
  ].filter(Boolean);
  return lines.join("\n").slice(0, 9000);
}

/* ---- 素材落盘约定（全空间一致，服务端同款） ----
   ~/workspace/your_files/pet-factory/p<项目ID>/
     assets/characters/A01-character-threeview.png（每只萌宠一张三视图合图）
     assets/scenes/A02-scene-<slug>.png、assets/props/A03-prop-<slug>.png
     keyframes/K01-shot01.png、cover/cover.png、videos/group01.mp4
     manifest.json + 素材清单.txt */
const projectDir = (projectId: number | null) =>
  `~/workspace/your_files/pet-factory/p${projectId ?? 0}/`;
const slugAscii = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
// 文件名统一 .png；保存/导出时客户端把像素转成 PNG，路径全程一致。
const extOfImg = (_img: Img) => "png";
const assetCode = (a: Asset, i: number) => a.code ?? `A${String(i + 1).padStart(2, "0")}`;
const shotCode = (s: Shot, i: number) => s.code ?? `K${String(i + 1).padStart(2, "0")}`;
/** 旧手动标记（检测返回前的临时显示）；正式状态以 keyframes/ 目录自动检测为准，见 shotDoneAt。 */
const shotKeyframeDone = (s: Shot) => Boolean(s.keyframeDone || s.keyframeImageId);

/** 资产锁定图在项目目录里的相对路径（与服务端 buildMaterials 同款）。 */
const assetRelativePath = (kind: Asset["kind"], code: string, name: string): string =>
  kind === "角色"
    ? `assets/characters/${code}-character-threeview.png`
    : `assets/${kind === "场景" ? "scenes" : "props"}/${code}-${kind === "场景" ? "scene" : "prop"}-${slugAscii(name) || (kind === "场景" ? "scene" : "prop")}.png`;

/* ---- 萌宠宇宙：跨项目已锁定资产复用 ----
   资产锁定优先检查之前项目的锁定资产：同一角色/场景/道具复用旧图，
   长期创作形成一个宇宙、同一事物一直一致。只提示、用户确认才复制，
   绝不自动套用。宇宙库只收锁定图，未锁定候选不算。 */
interface UniverseAsset {
  key: string;
  projectId: number;
  projectTitle: string;
  code: string;
  kind: Asset["kind"];
  name: string;
  imageId: number;
  img: Img;
  sourcePath: string;
  /** 本项目内已锁定资产作匹配源时，带它原本的复用来源（没有则 null）。 */
  reusedFrom?: ReuseSource | null;
  /** 资产身份：沿复用来源链追溯到最初原件的 key（原件与它的全部
   *  复用副本共享同一个 identity，宇宙库按它去重只显示一份）。 */
  identity: string;
  /** 同一资产在各项目里的全部 key（原件+各副本+各副本记的来源 key）：
   *  「已在本项目」「不用复用」等标记按别名比对，去重保留哪条都不漏标。 */
  aliases: string[];
  /** 图片内容指纹（服务端 blob etag+字节数）：来源记录缺失的旧数据
   *  靠字节一致兜底去重；不同图片指纹不同、同名也不会误合并。 */
  contentTag: string | null;
}

/** 资产在某项目里的 key：项目+编号+锁定图。复用来源记录里的
 *  projectId/code/sourceImageId 拼出来正是源资产的这个 key。 */
const universeKeyOf = (projectId: number, code: string, imageId: number) =>
  `${projectId}:${code}:${imageId}`;
const reuseSourceKeyOf = (rf: ReuseSource) =>
  universeKeyOf(rf.projectId, rf.code, rf.sourceImageId);

/** 这件宇宙资产是否已经在本项目里（原件或任一复用副本都算）：
 *  本项目资产的自身 key / 复用来源 key 命中别名，或图片内容指纹一致。 */
function universeAlreadyInProject(
  uni: UniverseAsset,
  assets: Asset[],
  projectId: number | null,
  imagesById: Map<number, Img>,
): boolean {
  const aliasSet = new Set(uni.aliases);
  return assets.some((a, ai) => {
    if (!a.imageId) return false;
    if (a.imageId === uni.imageId) return true;
    if (projectId !== null && aliasSet.has(universeKeyOf(projectId, assetCode(a, ai), a.imageId))) return true;
    if (a.reusedFrom && aliasSet.has(reuseSourceKeyOf(a.reusedFrom))) return true;
    const tag = imagesById.get(a.imageId)?.contentTag;
    return Boolean(tag && uni.contentTag && tag === uni.contentTag);
  });
}

interface ReuseMatch {
  uni: UniverseAsset;
  score: number;
  reason: string;
}

const normAssetName = (t: string) =>
  t.replace(/（[^）]*）|\([^)]*\)/g, "").replace(/[\s·・、,，:：/／\-_—~～「」『』""'']/g, "").toLowerCase();

/** 常见同一事物的不同叫法（通用，不带任何特定宠物设定）。 */
const SYNONYM_GROUPS: string[][] = [
  ["客厅", "起居室"],
  ["卧室", "睡房", "主卧"],
  ["阳台", "露台"],
  ["院子", "庭院", "花园", "小院"],
  ["厨房", "灶房"],
  ["浴室", "卫生间", "洗手间"],
  ["游泳池", "泳池", "浅水区", "浅水池"],
  ["沙发", "沙发椅"],
  ["小黄鸭", "橡皮鸭", "黄色小鸭", "小鸭子"],
  ["校车", "巴士", "大巴"],
  ["猫窝", "小窝", "窝垫"],
  ["食盆", "饭盆", "猫碗", "食碗"],
  ["水盆", "水碗", "饮水器"],
  ["猫爬架", "爬架"],
  ["逗猫棒", "逗猫杆"],
  ["地毯", "毯子"],
  ["窗台", "飘窗"],
  ["楼梯", "台阶"],
  ["草地", "草坪"],
  ["海滩", "沙滩"],
];

/** 本地匹配：同类型才比，同名/名称互含/近义叫法优先。AI 语义匹配再补充。 */
function localReuseScore(asset: Asset, uni: UniverseAsset): { score: number; reason: string } | null {
  if (asset.kind !== uni.kind) return null;
  const a = normAssetName(asset.name);
  const b = normAssetName(uni.name);
  if (!a || !b) return null;
  if (a === b) return { score: 100, reason: asset.kind === "角色" ? "同名角色，同一只萌宠" : "同名，同一事物" };
  if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) {
    return { score: 88, reason: "名称相近，很可能是同一事物" };
  }
  for (const group of SYNONYM_GROUPS) {
    const hitA = group.some((w) => a.includes(w));
    const hitB = group.some((w) => b.includes(w));
    if (hitA && hitB) return { score: 80, reason: "叫法不同，可能是同一事物" };
  }
  // 共享的连续片段（如「游泳馆浅水区」与「游泳馆浅水池边」共享「游泳馆浅水」）。
  let shared = 0;
  for (let len = Math.min(a.length, b.length); len >= 3; len--) {
    let found = false;
    for (let i = 0; i + len <= a.length && !found; i++) {
      if (b.includes(a.slice(i, i + len))) found = true;
    }
    if (found) { shared = len; break; }
  }
  if (shared >= 4) return { score: 78, reason: "名称大半相同，可能是同一事物" };
  if (shared === 3) return { score: 65, reason: "名称部分相同，看看是不是同一事物" };
  return null;
}

interface MaterialEntry {
  code: string; name: string; kind: string; note: string;
  img: Img; relativePath: string; fullPath: string;
  reusedFrom?: ReuseSource | null;
}

/* ---------------- file helpers ---------------- */

async function fileToJpeg(file: File, maxEdge = 1600): Promise<{ dataBase64: string; width: number; height: number }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("图片读取失败"));
      i.src = url;
    });
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) throw new Error("图片处理失败");
    ctx2d.fillStyle = "#ffffff";
    ctx2d.fillRect(0, 0, w, h);
    ctx2d.drawImage(img, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.85));
    if (!blob) throw new Error("图片压缩失败");
    return { dataBase64: await blobToBase64(blob), width: w, height: h };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(blob);
  });
}

/** 把图片 blob 转成 PNG 字节（落盘/导出统一 .png）。 */
async function blobToPngBytes(blob: Blob): Promise<Uint8Array> {
  if (blob.type.includes("png")) return new Uint8Array(await blob.arrayBuffer());
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("图片读取失败"));
      i.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) throw new Error("图片处理失败");
    ctx2d.drawImage(img, 0, 0);
    const png = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    if (!png) throw new Error("PNG 转换失败");
    return new Uint8Array(await png.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function urlToJpegBase64(url: string, maxEdge = 1280): Promise<string> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("读取已存图片失败");
  const blob = await res.blob();
  const file = new File([blob], "image.jpg", { type: blob.type || "image/jpeg" });
  return (await fileToJpeg(file, maxEdge)).dataBase64;
}

async function saveImageToPhone(img: Img): Promise<string> {
  const res = await fetch(img.url);
  if (!res.ok) throw new Error("图片读取失败");
  const blob = await res.blob();
  const ext = blob.type.includes("png") ? "png" : blob.type.includes("video") ? "mp4" : "jpg";
  const file = new File([blob], img.filename.replace(/\.[^.]+$/, "") + "." + ext, { type: blob.type || "image/jpeg" });
  const nav = navigator as Navigator & { canShare?: (data: { files: File[] }) => boolean };
  if (nav.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file] });
    return "已打开系统分享，可存入相册";
  }
  window.open(img.url, "_blank");
  return "已打开原图，长按图片即可保存";
}

async function shareOrDownload(blob: Blob, filename: string): Promise<string> {
  const file = new File([blob], filename, { type: blob.type || "application/octet-stream" });
  const nav = navigator as Navigator & { canShare?: (d: { files: File[] }) => boolean };
  if (nav.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file] });
    return "已打开系统分享，可保存文件";
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return "文件已开始下载";
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function buildZip(files: Array<{ name: string; bytes: Uint8Array }>): Blob {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const crc = crc32(f.bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, f.bytes.length, true);
    local.setUint32(22, f.bytes.length, true);
    local.setUint16(26, nameBytes.length, true);
    chunks.push(new Uint8Array(local.buffer), nameBytes, f.bytes);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, f.bytes.length, true);
    cen.setUint32(24, f.bytes.length, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + f.bytes.length;
  }
  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, new Uint8Array(end.buffer)] as BlobPart[], { type: "application/zip" });
}

/** 整包导出专用：文件以 Blob 分片组装（视频不整段读进内存转字节），
 *  CRC 按 4MB 分片计算并让出主线程，几十 MB 的成片也不会把页面卡死。 */
async function crc32Blob(blob: Blob, onChunk?: () => void): Promise<number> {
  let crc = 0xffffffff;
  const CHUNK = 4 * 1024 * 1024;
  for (let off = 0; off < blob.size; off += CHUNK) {
    const bytes = new Uint8Array(await blob.slice(off, off + CHUNK).arrayBuffer());
    for (const b of bytes) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
    onChunk?.();
    await new Promise((r) => setTimeout(r, 0));
  }
  return (crc ^ 0xffffffff) >>> 0;
}
async function buildZipStreaming(
  files: Array<{ name: string; blob: Blob }>,
  onFile?: (name: string, index: number, total: number) => void,
): Promise<Blob> {
  const enc = new TextEncoder();
  const parts: BlobPart[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i]!;
    onFile?.(f.name, i, files.length);
    const nameBytes = enc.encode(f.name);
    const crc = await crc32Blob(f.blob);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, f.blob.size, true);
    local.setUint32(22, f.blob.size, true);
    local.setUint16(26, nameBytes.length, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, f.blob);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, f.blob.size, true);
    cen.setUint32(24, f.blob.size, true);
    cen.setUint16(28, nameBytes.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameBytes);
    offset += 30 + nameBytes.length + f.blob.size;
  }
  const centralSize = central.reduce((sum, c) => sum + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}

const BUILD_FACTORY_TEXT = `请帮我建一个「抖音萌宠视频流水线」空间，一步一步向导，通用版，任何人打开就能用。完整规格：

- 只做一件事：抖音萌宠短视频，三个项目档可选（第2步说主题顶部，切换档位绝不触发生成、已有内容保留）：经典萌宠短视频（默认旧档，9:16竖屏、约30秒、明亮整洁、长镜、无声后期配）、单人生活档（v1.6.0 新增，见下条）与职业对白短剧（v1.5.0 新增，见下条）。打开就是选参考图+说主题，AI 先出草案，用户只做选择确认；新建项目初始为空、无默认示例，不带入任何具体角色/品牌。
- 创作哲学（最高优先级）：萌宠就是一个小小的人——人会做什么、能做什么，它就能做什么。完整的人类生活、职业、社交、情绪、表情和动作，正常该是什么就是什么，不按宠物习性给它设限；主题、剧本、资产、分镜、神态、分镜图、视频、封面、发布包和所有提示词都按这个来，以创作最高质量的自媒体内容为第一目的。
- 真实手机拍摄风格（重要，只管成片画面）：分镜图/封面/视频等成片画面追求真实世界手机拍摄——像真人拿手机在真实生活里拍到的：第三人称手机跟拍/自拍/三脚架视角（镜头后的人不入画、不提主人身份，萌宠自己就是主人），场景现有光源（窗边自然光或室内真实灯光，有方向有明暗衰减、轻微混合色温、暗部不补光），真实毛发一根根分明带杂毛、眼睛真实反光、鼻头爪垫与材质纹理，干净明亮护栏（重要）：环境干净明亮整洁、家具崭新整洁、光线充足清爽（正向写 clean bright tidy home, fresh and well-kept），真实但整洁——真实感来自手机手持/透视/毛发材质，不来自杂物、磨损、昏暗，避免成片破旧；手机主摄透视与深景深为主（背景只在贴近拍时轻微变软、不做电影式大虚化），构图带随手拍的不完美；视频再加真实动态：手持微晃绑呼吸脚步、构图修正与跟随半拍延迟、快速动作真实运动模糊、毛发衣物惯性摆动、手机自动对焦与曝光的轻微适应，不追求云台/滑轨式完美平滑（三脚架真稳定、自拍带手臂晃动）。不过度磨皮美颜、不用影棚布光、不过度电影调色与 HDR。负向词统一加：3D渲染、CGI、动画、卡通、插画、塑料感、玩偶感、过度光滑、影棚棚拍、过度电影调色、HDR过度、AI感、破旧、磨损、脏污、杂乱、昏暗（shabby/worn/dirty/cluttered/dim）、漂浮、畸形爪子。分镜图/封面/视频任务包/分镜拆解/运镜按此基线，剧本与分镜字段不写动画风/卡通风格/3D渲染/CGI/影棚布光/棚拍/电影调色/塑料感/玩偶感/过度磨皮/美颜滤镜这类风格说法，视频步一致性自检拦截（只查成片画面；剧情里出现动画片/卡通图案/玩偶道具本身不算，「不要动画风」否定说法不算）。资产锁定步除外（重要，用户发参考图定调）：资产图是参考素材、要干净好看，按明亮奶油风家居杂志感生成——米白/奶油色墙面、浅木地板与家具、米白布艺配一个芥末黄抱枕点缀、浅木茶几、黄麻地毯、落地窗白纱帘、阳光斜洒进来、墙上细木框抽象画、角落一盆绿植；整体干净整洁、光线明亮柔和、色彩清爽低饱和，像家居杂志/宜家样板间照片，家具崭新无磨损、无杂物。统一基调：奶油明亮、干净整洁、样板间质感；场景资产尤其如此（按场所类型适配奶油明亮基调，不把客厅家具硬塞进教室/街道），角色/道具同样明亮干净精致（奶油米白干净背景、明亮柔和光）；不加环境杂物/生活痕迹/磨损破旧感，不追求手机随手拍的真实杂乱（太真实会让素材显得破旧）；资产增强融合也按这个基调；资产负向词保留动画/CGI/塑料感等身份类并加杂物/磨损/破旧类，资产步干净整洁不拦截。萌宠就是人、表情不设限、统一数据源等其他规则不变。
- 剧本与分镜最佳实践（v1.4.0 起）：剧本仍是一段话完整故事，内部按骨架写——钩子（0-3秒）→铺垫/情境→升级（2-3个递进）→高潮/兑现→结尾（循环回开头或留互动问题引评论）；创作顺序先定兑现再倒推升级、钩子最后想，承诺与兑现对等（钩子的问题结尾必须在画面上回答），一条视频一个核心冲突/一个反转。钩子类型库：结果前置（先闪现结局再倒回）、矛盾反差、未完成动作、具体数字、视觉异常/不可能画面、直视镜头；禁止打招呼式铺垫，第一帧主体+冲突暗示+视觉钩子，静音也能看懂（关键信息落动作/表情/道具状态）。选题一句话说清「承诺+兑现」、陌生人能复述；封面取情绪最强一帧+悬念标题（只给一半信息、不剧透兑现）。剧本生成提示词内置自检（钩子3秒成立吗/兑现了吗/静音看懂吗/一个冲突吗/递进够吗/结尾循环或互动吗），自检不写进剧本。分镜每镜四要素齐全：景别/机位（竖屏主体占比+下方字幕安全区预留）、主体动作（一个清晰动作串、进行时动词）、运镜（有动机、一个时间段一个运镜）、时长+转场（切镜点选在动作中 cut on motion）；另保留神态、定格瞬间、后期字幕稿、后期声音稿字段（声音字幕后期手动配、不进生成提示词）。节奏密度参考：12-15秒约4-5个叙事点、25-35秒约7-9个、45-60秒约10-14个——叙事点≠切镜数，长镜内可含多个递进动作点，不为凑密度切碎；每镜必须有新信息或视觉变化，禁同画面换光重复。景别变化曲线：全景交代→中景动作→近景/特写情绪与高潮，连续同景别同机位≥3镜自检提醒，高潮镜近景特写。首镜=钩子画面、尾镜=兑现/循环/互动落点。抽象词禁令延伸到剧本与分镜：禁「沉思/很开心」类无效描述，一律可拍的具体动作与画面。分镜自检新增：首镜钩子是否成立、每镜是否有新信息、景别曲线是否单调、结尾是否兑现/循环、总时长与动作量/叙事点密度是否匹配（约10秒一组视频生成最佳），只提醒不拦复制。萌宠就是人、真实手机拍摄、神态、运镜、长镜5/10秒+、统一数据源等既有规则全部兼容不变。
- 无声无字幕（v1.4.2 起，重要）：生成的视频不要任何角色声音——萌宠叫声、说话、唱歌、旁白、音乐全不要，只留静音轨或极轻环境底噪（silent audio track / only faint room tone）；也不要字幕和任何画面文字（no subtitles, no captions, no on-screen text, no watermark）。各种角色的声音和字幕由用户后期手动配。所有方向一致，唱歌/说话方向也不例外：画面保留张嘴开合的口型表演和身体律动、但不出声，台词/歌词只留在分镜后期稿字段（subtitle/sound）与任务包操作说明的「后期配音与字幕稿」里，绝不进干净生成提示词、不写台词引号段（引号台词会诱导模型出声和上字幕）、不附声音参考。分镜 subtitle 字段保留作后期字幕/台词稿、sound 字段保留作后期声音稿（叫声/台词/歌词/音乐后期手动配），复制任务包时只进操作说明区；画面下方字幕安全区预留保留、保持空净供后期加字幕。干净提示词声音段统一写：silent audio track — no speech, no singing, no dialogue, no voiceover, no narration, no animal sounds (no meowing, no barking, no pet vocalization), no music；画面文字段统一写 no subtitles, no captions, no on-screen text, no watermark, no logo。分镜动作/神态/衔接里写的叫声、台词引号、字幕落点进提示词前改写成只看得见的张嘴/表情/动作；一致性自检直接扫实际干净生成提示词，残留台词引号、叫声/歌声/配音要求、字幕文字要求就拦住复制并指出哪组哪镜哪项（操作说明里的后期稿不查、静音无字幕声明行与字幕安全区不算冲突）。分镜图/封面提示词同样 no subtitles/no captions/no on-screen text/no watermark；发布包与导出整包的字幕时间轴照常产出供后期手动配。
- 职业对白短剧档（v1.5.0 起，重要）：不推翻经典档，新增项目档贯穿全流水线。格式：可选16:9横屏（此档默认）/9:16竖屏，目标时长约60/90/120秒，选题、分镜总时长与叙事密度、分镜图构图、视频任务包、封面构图全部读同一项目格式（formatProfile/aspectRatio/targetDuration 存项目 JSON），不再写死9:16/30秒；旧项目无新字段按经典档打开、内容不回改，无数据库迁移。剧本：仍一段话完整故事，额外生成可编辑对白表（说话人、台词、画内/画外/电话/系统提示、预估秒数、是否露嘴对口型、对方反应）与伏笔与回收/账本清单（埋点、回收时机、数字或道具状态），重复梗变奏升级、结尾回收主要伏笔；下游分镜从剧本+对白表派生，改动签名标过期。场景风格：成片与场景资产按真实地点生成，允许老小区、水泥楼道、锈栏杆、裂墙、小餐馆菜单墙、街边杂物等生活痕迹与适度磨损，真实但不脏乱失控、不猎奇贫穷；干净明亮护栏与奶油样板间资产基线只适用于经典档，不得在本档拦截或洗掉地点特征；资产仍干净分离（场景无主角、道具单件、角色单独）。配角系统：顾客/老板/路人等社会配角以画外音、电话另一端、第一人称手部、腿部/背影背景、柜台后声音出现，不等于主人身份；分镜与提示词写清谁入画、露多少、谁只出声，负向词只防多余无关人物。职业身份资产：穿戴版角色三视图（职业装、帽子、背带、随身箱包正/侧/背一致）作为身份资产，资产卡有「穿戴/文字锁定说明」，招牌/箱体Logo等剧情必需文字照资产、不可镜像乱码，无文字规则改为只禁无关文字/水印；车辆/大道具真实尺度。连续性账本：每镜 continuityState 字段（关键道具在谁手里/状态/位置、污渍破损是否保留、手机餐盒等颜色款式、金额数字），分镜图与视频任务包只带本镜相关连续性。分镜节奏：允许2–4秒对白镜/反应镜/插入镜，镜头类型字段（对白/反应/插入/动作/交代）+说话人+声音位置，切点落在台词转折与表情反应；经典档每镜至少5秒长镜不变；视频分组仍约10秒遵循最佳、组内可含多个短镜并写清切镜与每句说话人；复杂动作拆成可生成的动作段。声音与后期：生成视频仍无声无字幕供后期配音，任务包操作说明带逐句对白与口型时序、画外/电话/系统声标记、环境声与拟音清单（制片备注不进生成提示词正文，操作说明与生成提示词分离不变）；发布/导出包增加后期清单（多角色配音表、字幕时间轴、金额/招牌等图形特效、环境声）与对白表/伏笔账本文本。自检分档：经典档原有拦截不变；对白短剧档放行真实磨损、剧情配角、剧情文字、2–4秒短镜，反而拦截/提醒缺说话人、伏笔未回收、连续性矛盾（账本项变化无交接说明）、格式与提示词不一致、总时长与对白量不匹配；分镜图提示词继续精简（只画定格瞬间、只列本镜资产，不塞对白表全文）。界面手机优先、长表折叠、档位与格式一眼能懂。
- 单人生活档（v1.6.0 起、v1.6.1 结构引擎库，重要）：中间档，不推翻经典/职业档。formatProfile=solo-life，默认16:9横屏可选9:16、目标约60/90/120秒默认90，格式贯穿选题/分镜/分镜图/任务包/封面；旧项目按原档打开、无数据库迁移。复用职业档基础设施（对白表、道具账本、连续性账本、2–4秒插入/反应镜、镜头类型字段）。没有固定剧本骨架：15种结构引擎库（小欲望仪式/一天碎片拼贴/结果前置倒叙/第一次挑战/误会小插曲/探店出门小冒险/宅家改造整理/天气季节限定/电话消息驱动/清单任务/回忆闪回对照/翻车补救/偶遇陌生人善意/学一个小技能/给自己办小仪式庆祝，每种一句适用主题与节奏特征），原固定链只是「小欲望仪式」一种、禁止每集默认套用、禁止默认出门采购回家吃饭；每集先定1个主引擎+至多1个副引擎（项目字段 soloEngine 主/副/锁定，剧本步可见可改含随机组合与锁定开关，改引擎标分镜/提示词过期、本身不触发生成；灵感卡带引擎标签且同批不重复、选卡带入项目；自写主题 AI 按主题选引擎不得硬套小欲望仪式；生成灵感/剧本带其他单人生活档项目已用引擎避重、最近用过降权，没有历史不编造；同项目重新生成剧本默认换引擎、锁定除外）。变量维度每集至少变2项：开场（结果前置/声音先行/特写物件/对镜头一句话/环境空镜）、结尾（循环呼应/留白情绪/小反转/互动提问/下集钩子只是选项）、视角（碎碎念/纯观察少台词/电话消息驱动）、场景数与节奏（单场景深挖/多场景跳跃）、笑点来源（翻车/误会/自嘲/意外物件/数字清单）。反套路：禁止默认采购-回家-吃饭-洗碗代价链、禁止每集季节钩子、禁止小代价必出现；每集一个具体怪癖/意外物件/专属细节，台词避免通用治愈腔；节拍可删减重排跳跃不凑齐。剧本若套固定链且引擎不是小欲望仪式只提醒不硬拦。不强制核心冲突/递进升级/钩子类型库；对白以自言自语、对镜头碎碎念、电话、店员/路人画外音为主，单主角不写双宠对手戏，对白表 reaction 可空；分镜按目标时长与引擎节奏分段；灵感不推双宠互动。成片风格：真实生活实拍但精致——明亮干净、自然光、主体清晰居中可读、背景适度柔化、轻微手持感、真实毛发材质、食物道具特写有质感（蒸汽纹理）；不得出现随手拍不完美/主体贴边/自动对焦寻找/曝光呼吸/深景深禁令等业余抓拍词；公共场所背景路人远景虚化不互动、店员只出声，负向只防无关近景人物；剧情文字（招牌/包装）照资产不可镜像乱码，只禁无关文字字幕水印；生成仍无声无字幕后期配。表情强度分布（题材分布不是克制）：大半镜1–2档微表情、高潮3档、5档只留真笑点；经典/职业档神态不变。换装连续性：每镜 continuityState 含穿搭状态（雨衣/家居服/浴帽）+标志色配饰贯穿全片，换装要有交代，自检提醒穿搭无故跳变。分镜镜头词库：环境交代/跟拍/过肩/第一人称爪子/自拍碎碎念/食物俯拍特写/道具插入/反应近景/情绪空镜，主镜5–8秒+插入反应2–3秒。资产按场景类型：中性干净明亮，奶油样板间只适用于家里，超市/街道/餐馆按场所本身干净明亮不硬塞奶油家具芥末黄，角色/道具中性干净背景，服务端资产生图 style 分流同步。提示词瘦身：分镜图/视频用精简风格句不重复全文，场景绑定只写一处，衔接与切镜合并一句。自检分档：放行背景路人虚化/剧情文字/短镜/插入无角色，拦截提醒画内台词缺说话人、穿搭跳变、对白秒数超镜时长、分组超长（>12秒且非单镜长镜）、格式不一致。
- 删除成片想象步与资产只分析名词（v1.8.0 起，重要）：流水线从9步变8步——选萌宠→说主题→剧本→资产锁定→分镜拆解→分镜图→生成视频→发布包，剧本之后直接资产锁定、分镜直接按剧本拆（+对白表/账本/已锁定资产名），不再生成/展示/依赖成片想象稿：资产分析依据剧本+主题/对白表/账本/档位格式，分镜图提示词不摘氛围句，视频任务包操作说明不带想象稿，资产生图故事上下文只带剧本+主题/对白表/账本，签名/过期逻辑去掉 vision 依赖（改剧本/对白表/账本/资产名仍标下游过期），导出整包不再含成片想象稿.txt。旧项目兼容：已有 vision 数据保留在项目 JSON 里不删除、不展示、不回改内容，旧步号映射到新8步（原第4步成片想象与原第5步资产锁定都落到新第4步资产锁定，原6-9步顺移为5-8），已有资产/分镜/分镜图/视频不丢，无破坏性数据库迁移。资产分析只分析名词实体（见第4步资产锁定条）：只建能画成一张资产图的具体角色/场景地点/道具物件，方位词组与非名词一律不建卡，提示词规则+确定性过滤双层把关，手动卡不受限、已有卡不自动删。
- 视频分组与插入镜（v1.6.0 P0 修复，全档）：经典档总时长≤30秒仍1组；长片（职业/单人生活档及超30秒）按场景/动作单元分8–12秒一组，不再贪心塞满30秒，单镜超12秒单独成组，任务包时长提醒与新分组一致。插入镜无角色：lockedRefsForShot 角色兜底修正——shotType=插入或明确无角色的纯食物/道具/空镜插入不得带入角色资产，只有本镜确有主角（提到角色名/说话人，或非插入镜的经典单主角长镜）才带角色，视频附件同理；分镜图提示词对无角色插入镜不写神态/身份句、写插入主体特写。
- 新建项目所有步骤内容为空，不带任何默认内容、示例角色、示例场景或预填文本，不预设任何特定宠物；第一步只上传三视图，不做识图、不显示锁定描述，形象以三视图为准。
- 参考图优先、提示词不复述（重要）：只要生成时带了参考图（分镜图/视频任务包引用素材文件、质检带参考图），提示词里只写参考图路径/名称和「严格照参考图」，绝不把毛色、眼色、配饰、场景布局、道具外观这些锁定描述再抄一遍——参考图本身就是标准，复述是冗余还会和图打架。资产卡不设「锁定特征」描述框（第一步和资产步都不显示）：生成资产图本身时不靠一段孤立的文字定义，而是把剧本内容（+主题/对白表/账本）作为故事上下文一起带给生图 AI，让它结合剧情判断这项资产到底是什么（见第4步）。空间内原生生图带不了参考像素时，生成当下才临时把参考图识图成描述带入，且只写一份、不重复。
- 手机优先步骤向导：顶部进度（第几步/共8步），底部「上一步/下一步」，可跳回已完成步骤修改，自动保存、刷新恢复。视觉（v1.7.0 黑曜石展厅，重要）：像深夜美术馆发布会——近黑空间里骨白大字是展品、荧光黄绿只亮一次。令牌：底色 obsidian #090B10、次级面 gallery #10131A、主文字 bone #F2EFE6、次文字 ash #9CA3AF、发丝线 rgba(242,239,230,.14)、唯一强调色 signal #D8FF3E；signal 每视口最多出现3次（主CTA、当前选中/状态小点、一个关键词或图形），不铺满标签图标，选中态用骨白底obsidian字，状态色不借signal。展示标题 Georgia/Songti SC/Noto Serif SC 衬线大字（字重500、字距-0.02em、行高1.05–1.1），正文 PingFang SC 15px/1.65，导航与元信息12px字距0.14em。顶部极简导航（品牌/当前步/主行动，手机端保留这三样），8步索引为文字行、当前步骨白字+signal小点不用整块荧光底；主按钮 signal底obsidian字胶囊形带箭头、一个视口一个，次按钮透明底骨白描边胶囊。卡片只用于真实对象（项目、资产图、分镜图），纯文字区块用发丝线与留白分组；媒体/大面板圆角18–24px、输入框12px、按钮胶囊。动效只留一个招牌动作（标题逐行升起），常规入场 translateY(16px)→0、750ms、cubic-bezier(.22,1,.36,1)、错峰60ms，尊重 prefers-reduced-motion。深色底下输入框/文本域/下拉/折叠/表格/状态提示必须可读可操作，正文对比度≥4.5:1；资产图与分镜图本身不加滤镜不改色。禁忌：紫蓝渐变、渐变文字、玻璃拟态、发光阴影、漂浮光球、三张等宽卡片排排坐、荧光色到处点缀、Emoji当图标、把展示页长滚动叙事塞进工具。
- 入口顺序（重要）：首页只有「新建项目」入口+我的项目列表+图片库/设置，首页不放主题输入框、不放灵感生成、不放开始制作。点新建项目直接进第1步先选萌宠三视图（上传或从宇宙库选，可跳过），第2步说主题时才出现两条路线（我自己想主题/没灵感AI帮我想，见第2步）；项目标题在主题确定后随主题更新（用户自己改过标题则不覆盖）。
- 项目按条存档：新建/继续/删除，服务端持久化。删除要二次确认（先说明删除范围、再确认一次才执行）：确认后项目数据、空间内该项目独占的图片/视频素材与素材准备数据一并删除（被其他项目共用的图保留），助手电脑上的素材目录 ~/workspace/your_files/pet-factory/p<项目ID>/ 由助手任务递归删除全部文件（空间服务端删不到真实磁盘；先启动助手任务、启动失败就什么都不删可重试），助手删完校验目录不存在后回写确认，界面轮询到回写才提示目录已删，未确认只说还没确认。

八步流程：选萌宠→说主题→剧本→资产锁定→分镜拆解→分镜图→生成视频→发布包。
1. 选萌宠三视图参考图：每只萌宠只上传一张三视图合图（正面/侧面/背面在同一张图里），不分正/侧/背三个槽位；可多选上传，多张=多只萌宠、每只一张三视图、各自建卡命名；没图可跳过，资产步 AI 生成三视图合图。卡片只留名字、三视图和更换/删除，不做识图、不显示锁定特征文本。「再添加一只萌宠（三视图合图）」旁并列按钮「从宇宙库选萌宠（N只）」：点开面板只列其他项目已锁定的角色三视图资产（缩略图、名字、来源项目/原编号），可勾选多只，确认后每只建一张萌宠卡，名字带入、三视图合图真复制进来、记录来源（源项目/原编号/原路径 reusedFrom）；已在本项目选过的标「已添加」不可重复选；空库在面板里明说还没有可复用的萌宠。后续资产锁定步要识别这只萌宠：它本身就是本项目的角色资产卡、已带锁定三视图，AI 分析建卡只补缺、不为它另建一张要重新生成的角色卡（同名/名称互含视为已有；提取到的角色数不超过已选萌宠数时不再新增角色卡），万一另有同名未锁定角色卡，自动匹配要命中这张已选三视图提示直接复用同一张，不要让用户重新生成。
2. 说主题/选题（两条路线，重要）：第2步顶部二选一分段切换，两条路线互不串扰、切路线绝不触发生成，已定主题在两边一致显示（路线存入项目，刷新/重开恢复）。路线A「我自己想主题」：一句话主题输入框+「AI想象」按钮，点一下才按输入主题生成选题角度卡（多个选题方向+开头钩子，钩子从类型库选：结果前置/矛盾反差/未完成动作/具体数字/视觉异常/直视镜头，写成具体画面禁打招呼铺垫；一句话梗概说清承诺+兑现、陌生人能复述；选一张定选题/钩子，也可以不选直接下一步剧本）；打字过程绝不自动生成；这条路线不显示方向格和灵感卡。路线B「没灵感，AI帮我想」：方向格（13方向+随机）点方向只是选中高亮、不生成也不改已定主题，再点「AI帮我想」才按选中方向生成灵感卡（没选方向点按钮只提示先选方向，绝不默认随机抢跑）。生成必须先联网搜索再想：唱歌对口型搜抖音热歌榜/热门BGM，3张卡各对应一首搜到的当前热歌（歌名+歌手+为什么适合萌宠唱+对口型段落建议）；开口说话吐槽/节日热点搜时事热点热梗，吐槽对象任意（时事热点、事物现象、生活一切，不限定主人）；其他方向搜该类爆款选题，随机搜萌宠爆款+今日热点。基于搜索结果生成恰好3张灵感卡（随机文案「13个方向混搭出3个」），每张卡标注依据的热点/歌曲及出处，界面显示已搜的查询与来源链接；搜索失败要明说用了通用爆款形态兜底，绝不编造榜单名次/播放量（搜索原文没写的数字不许写）；点一张灵感卡即定主题——主题、方向、选题、钩子一次定好，卡高亮已选并显示「已定主题」，直接点下一步剧本，绝不再出现「AI想象」或任何二次生成；想换就点「换一批」（不重复上一批，把已出标题传给AI避开）或改选其他卡，换一批后已定主题保留显示直到改选。灵感功能只放在这一步，首页没有。方向库13种——治愈日常Vlog（起床吃饭晒太阳慢日常）、第一次挑战（第一次游泳洗澡坐车、紧张到成功）、剧情短剧（宫斗/职场逆袭/家庭情感、可连载，系列播放量最高）、唱歌对口型（按抖音热歌榜选歌对口型唱）、卡点跳舞（跟BGM节拍扭动）、开口说话吐槽（奶声奶气开口吐槽一切：时事热点、事物、生活，不限定主人）、做饭做家务（自己下厨打扫、翻车笑点）、旅行打卡（自拍视角逛景点探店）、打工日常（送外卖当店员上班摸鱼）、双宠互动（两只斗嘴抢食闺蜜日常）、变装秀（换装走秀角色扮演）、知识小课堂（英语启蒙/生活小知识）、节日热点（节气节日网络热梗），每个方向一句说明适合什么。灵感卡含标题、一句话主题（说清承诺+兑现、陌生人能复述）、开头钩子（钩子类型库选一种写成具体画面、静音可读）、为什么容易火、建议时长、制作难度、依据的热点/歌曲，带差异化钩子、不套同质化模板（猫挤地铁/猫做饭/猫打工这类模板化内容已难拿流量）。方向只在点灵感卡时存入项目（随机混搭用卡上标的方向），供剧本分镜用，本步不放方向下拉框。声音规则所有方向一致无声无字幕（见上）：唱歌对口型/开口说话吐槽方向，剧本要写台词/歌词供后期配，分镜subtitle写台词/歌词句（后期字幕/配音稿）、sound写「后期手动配演唱/说话：台词/歌词」、动作只写嘴巴开合口型表演并明说不出声；其他方向subtitle写后期字幕稿、sound写后期声音稿（如后期手动配叫声/环境声/音乐），动作不写叫出声。台词/歌词/叫声/字幕绝不进视频干净生成提示词。全局核心人设（重要）：萌宠就是一个小小的人——人会做什么、能做什么，它就能做什么，有完整的人类生活、职业、社交、情绪、表情和动作，正常该是什么就是什么，不按宠物习性给它设限；它自己就是主人、独立自主生活，尽量不出现主人身份——无主人出镜、无主人视角叙事、无等主人回家/主人喂食/主人逗它桥段，台词字幕不提主人；镜头用萌宠自拍/三脚架固定机位/第三人称跟拍，不写主人手机跟拍。灵感、选题、剧本、资产、分镜、神态、分镜图、视频、封面、发布包和所有提示词全部按此人设，以创作最高质量的自媒体内容为第一目的，已有项目内容不回改。灵感的萌宠称呼只认本项目（重要，通用版、别的Muse/别人也要用）：灵感在第2步生成，此时用户已在第1步选过萌宠——本项目已选定并命名的萌宠（上传三视图命名，或从宇宙库选带入名字），灵感标题/主题/钩子就用它的名字；第1步跳过/没选/没命名，就只用小猫/小狗/萌宠泛称、不现编昵称。绝不把萌宠宇宙库里其他萌宠、之前项目已有萌宠的名字自动带进灵感。选题/剧本/分镜/发布包同理只用本项目已选萌宠名或用户主题里自己写的名字；资产提取只给场景/道具沿用旧名做复用匹配，角色名只照本项目已选萌宠/剧本称呼。
3. 剧本：就是一段话，讲清楚这个故事就行，不要详细。进入这一步剧本为空时 AI 自动生成一段完整故事（约150-300字一段话，内部按骨架写：钩子0-3秒→铺垫→2-3个递进升级→高潮兑现→循环/互动结尾，先定兑现再写钩子、承诺与兑现对等、一个核心冲突、禁打招呼铺垫、静音可读、抽象词换具体动作，提示词内置自检；萌宠按完整人类生活写，性格、情绪、社交和动作在故事里正常带出；选题卡只选方向、一句话梗概不写入剧本字段）；不要场次、时间段、镜头、字幕、叫声等详细字段，那些是后面分镜步的事。界面就是这段故事文本，可编辑；剧本框高度随内容自适应、全文直接可见，不要固定高度让用户在框内滚动查看（重新生成的新故事预览同样全文展开）。已有剧本不自动覆盖，「重新生成」先预览确认才应用。剧本步不要再放「按剧本拆分镜」之类按钮（和底部「下一步」重复、多余）：点下一步直接进入资产锁定（第4步），分镜拆解在第5步。
4. 资产锁定（定素材，绝不融合；紧跟剧本之后、分镜拆解之前）：依据剧本（+主题/对白表/账本）自动分析全部角色/场景地点/道具物件建卡，只分析能画成一张资产图的具体名词实体（角色/场景地点如客厅超市火锅店/道具物件如雨伞火锅桌子），明确禁止方位位置词组（窗边/桌边/路边/沙发旁/桌子上/屋里/门外/身后/中间等一切X边/X旁/X上/X下/X里/X外/X前/X后）、动作、状态、情绪、时间、天气、光线、氛围、声音、关系、抽象概念、身体部位、镜头说法建卡——「坐在窗边」只提取场景名词（如客厅）或道具窗户（窗户本身是剧情物件时），绝不建「窗边」卡；「桌边放着火锅」只建桌子/火锅。资产名用规范名词，可带必要身份限定（黄色校车/红色雨伞/职业装），不带方位动作状态修饰，同物异名保守合并去重不重复建同名。服务端提取提示词写死此规则并给正反例，客户端/服务端再加确定性过滤兜底（方位后缀结尾或明显非名词自动丢弃不建卡；海边等可独立成景的地点名词规范化为海滩/湖畔，「桌子上的火锅」取火锅；花边/高中等真名词不误杀）；用户手动新建/改名的卡不受过滤拦截，已有项目已建的卡不自动删除。（只补缺的、剧本/对白表/账本变了自动再分析，不依赖分镜；提取资产时只把之前项目已锁定场景/道具的名字带进上下文做命名对齐，同一场景/道具沿用同名不要换叫法，角色名不从宇宙库带、只照本项目已选萌宠/剧本称呼）；资产名要把剧情里的真实形态写清楚，如萌宠要坐的校车叫「黄色校车（真车）」不要只叫「汽车」，明确是玩具/模型才叫玩具模型）。资产卡留编号、类型、名称、图、保存路径/已存状态、生成/上传/从宇宙库选三按钮和「增强提示词」输入（见下），不设「锁定特征」描述框，也不显示说明段落（生成规则只写进服务端生图提示词，不在界面展示）。增强提示词（重要）：用户对 AI 生成图不满意时在卡上输入文本附加信息（想要的样子/改哪里，如场景换黄昏暖光、道具换红色木头），点「按增强词生成2张」，AI 先把用户文本增强融合成英文生图片段（展开成具体颜色/材质/光线/构图细节、与剧本一致）再拼进生图提示词生成2张候选；增强词优先执行、候选要明显按增强词变化，但绝不破坏干净分离（场景增强后仍无猫/无任何动物人物、角色仍同一只三视图合图且已有参考图不改身份、道具仍单个干净背景）；每次增强生成记录用了什么增强词（原文+融合片段+时间+候选图）保留在卡上可看；三按钮与候选折叠规则不变，增强生成自动展开候选区。生图必须带故事上下文（重要）：每次生成（单项、一键全部、重新生成、增强生成都一样）把剧本全文（+主题/对白表/账本）一起拼进生图提示词，并写明上下文只用来判断这项资产的真实形态、尺度、材质和用法，不是用来画剧情场面的，干净分离规则不变。形态尺度必须合剧情：萌宠过的是完整人类生活，场景和道具就是人用的真实场所与物件；剧情里它要坐/等/上的校车是真车、绝不能生成汽车小模型/玩具/微缩模型，除非剧本明确写了玩具/模型才生成玩具模型；食物、建筑、家具、工具同理，真东西按真实尺度，不缩成宠物用品或迷你版。提供「一键生成全部」：同时生成4项（每项2张、共8张；实测5项/10张并行可全成，取最大值的80%），其余按顺序排队、空位出来自动进入下一轮，可停止；已锁定/已有候选的跳过。每项也可单独上传或 AI 生成2张选1、可重新生成，不做自动对比质检；资产一旦锁定，候选区（候选大图+选定按钮）默认折叠成一行「已锁定 · 候选N张」+展开按钮，重新打开页面已锁定的卡也默认折叠，锁定图本身和生成/上传/从宇宙库选三按钮保留可见；点展开才显示候选大图可换选、点收起折回，点重新生成/上传/从宇宙库选自动展开对应区，选定/上传/复用锁定后自动折回，未锁定的卡候选区正常展开；角色项 AI 生成的是三视图合图（同一只萌宠正/侧/背在一张图里）。资产图必须干净分离并写死提示词与负向词，生成风格是明亮奶油风家居杂志/样板间质感（资产是参考素材、要干净好看，不按成片的真实手机拍摄走）：角色图只有角色（三视图合图，干净精致的角色设定图——毛发蓬松整洁、眼睛明亮有反光、鼻头爪垫纹理清晰，不是建模图/玩偶/插画，奶油米白干净背景、明亮柔和光，不脏不破旧）、场景图只有空场景（明亮奶油风场景设定图：米白/奶油色墙面、浅木地板与家具、米白布艺配芥末黄抱枕点缀、浅木茶几、黄麻地毯、落地窗白纱帘、阳光斜洒、细木框抽象画、角落绿植，色彩清爽低饱和、家具崭新无磨损、表面干净摆放到位，像家居杂志/宜家样板间照片，写实不是CGI/室内设计渲染图，不加杂物/污渍/磨损/使用痕迹，按场所类型适配奶油明亮基调不硬塞客厅家具，严禁出现猫/任何动物/人物）、道具图只有道具（同基调的干净产品图：崭新整洁状态、材质纹理清晰、色彩清爽低饱和、奶油米白或浅木背景、明亮柔和光带柔和影子，不是3D渲染/塑料复制品/磨损破旧的二手物，剧情明确写旧物才做旧，无角色无场景杂物）。服务端生图无条件拼资产奶油明亮基线与资产负向词（3D渲染/CGI/动画/卡通/插画/塑料感/玩偶感/过度光滑/杂物/脏污/磨损/破旧/生活痕迹/AI感/漂浮/畸形爪子），不依赖客户端 style；增强提示词融合也必须保持明亮奶油风家居杂志/样板间质感，用户要求动画/CG/塑料感时改写成最接近的干净写实版本，用户明确要求做旧/破旧状态时才按他的来。融合只发生在分镜图步。优先复用旧资产（重要，萌宠宇宙）：建卡后、生成新图之前，先扫描其他所有项目已锁定的资产（角色/场景/道具，只算锁定图，未锁定候选不算），按类型+名称+故事上下文与本项目需要的资产匹配（同名/名称互含/近义叫法本地匹配立刻提示，再用 AI 语义匹配补充同一事物不同叫法，保守判断、类型不同绝不匹配）。有可复用候选时在资产卡上明确提示「发现可复用资产」，显示缩略图、来源项目名与 p 编号、原资产编号与名字、原目录完整路径 ~/workspace/your_files/pet-factory/p<源项目ID>/assets/...，强匹配标「推荐复用」；每项由用户选「复用这个 / 不用，生成新的 / 自己上传 / 从宇宙库选」，绝不自动套用，必须用户确认；点一键生成全部或单项生成时若还有可复用项，先提醒用户选择。确认复用后把图片真复制一份进本项目资产卡并锁定（空间里新建图片记录、原图字节复制不重压缩），分配本项目编号，记录来源（源项目、原编号、原名字、原路径 reusedFrom/copyFrom）进 manifest 与素材清单；保存到助手电脑时按源路径→本项目目标路径 ~/workspace/your_files/pet-factory/p<本项目ID>/assets/对应类型/ 复制成独立副本（源文件在就直接复制并核对大小，源文件不在就用空间里已复制的图片数据写入），是复制不是引用/软链接，源项目以后删除不影响本项目；用户换成自己生成/上传的图时清掉来源记录。手动选图入口放在每张资产卡的按钮行（重要，位置不要放错）：「AI生成2张」「自己上传」旁边并列第三个按钮「从宇宙库选（同类型件数）」，三种来源并列，资产步顶部不要放宇宙库大按钮。点开是资产库面板：其他所有项目已锁定的资产（本项目自己的不在库里），默认只显示与本卡同类型的资产，可切换全部/按角色/场景/道具筛选+搜索，网格缩略图标名字、来源项目、原编号；选一件并确认后图片真复制填入本卡锁定、记录来源、算待存，本卡已有锁定图时先确认替换，选了不同类型的图则本卡类型随图改；已在本项目锁定的同源资产标「已在本项目」不可重复选；空库时在面板里明说还没有可复用资产（其他项目还没锁定资产、本项目锁定的下一集才进库）。自动匹配也是从这个库里匹配并在卡上提示推荐复用，与手动选并存，AI 没匹配上的用户靠卡上「从宇宙库选」手动选图复用。每项资产分配稳定编号（A01、A02…），界面显示编号与将保存的完整路径；保存与导出放在这一步页面最后：资产一锁定就后台自动存入助手电脑目录（进入资产步起有待存停3秒自动交、原图直存快速通道，见下方素材落盘约定），不用等全部锁定，页面最后的按钮只补剩余待存，也可导出资产包 zip（按目录结构+manifest.json+素材清单.txt）。保存按钮括号里是待存张数、不是锁定总数：逐张记录已确认存入助手电脑的锁定资产（以助手回写的 savedPaths 为准，保存时快照每张的编号/路径/imageId/blobKey），待存=当前锁定资产中未确认保存、或保存后又换图/重新锁定/新复用复制进来的张数；待存大于0按钮可点、文案「立即保存待存资产（待存N张）」、只交待存的那几张已存的不重复交，部分成功也逐张记账待存数字实时递减；待存为0且有锁定资产按钮变灰禁用、文案「已全部存入助手电脑」；资产卡上标小状态「已存入助手电脑/待存/后台保存中」，保存区逐张进度+总进度条；旧数据只有整批 done 记录时按当时锁定图快照迁移为已存，之后换图才变待存。
5. 分镜拆解（资产锁定之后）：分镜直接按剧本拆（+对白表/账本/已锁定资产名），场景名沿用第4步已锁定资产的名字，时长切镜点表演运镜都照剧本与对白表；以剧本+分镜为据，改剧本/对白表/账本/资产名或分镜下游标过期。每镜除动作串外必须定一个「定格瞬间」字段（freezeMoment）：这一镜最有代表性的静图瞬间，一句话写清主体姿势+位置+正在做的那一下，只落在一个场景（一镜跨两场景选最有代表性的那个定格），不写动作链；分镜步逐镜可编辑，旧项目「AI一键补神态+定格瞬间」合并补齐。神态与定格瞬间必须一致：神态写无表情而定格里有明显表情（或反过来）算矛盾，分镜图以定格瞬间状态为准、分镜步提示修正神态字段。分镜时长按剧本内容定（重要）：Muse 一口气最多生成30秒，分镜优先5秒、10秒左右一个，可更长（12/15/20秒）甚至一镜到底（单镜最长30秒），禁止默认拆成一堆2-3秒碎镜、每镜至少5秒；一个分镜可含一串连续动作与表情变化（action 按先后写清），切镜只在换场景/换景别看细节/时间跳跃/笑点切近景时；总时长由内容定，30秒视频通常3-5镜甚至1镜，视频分组单组最长30秒、能一口气生成就不切碎。神态像给真人演员写表演（重要）：萌宠就是一个小小的人，表情、情绪和肢体动作按剧情正常写——该开心大笑、震惊瞪眼张嘴、委屈落泪、生气拍桌、得意扬眉、害羞脸红、崩溃抱头就照实写，该平静专注就写平静，不预设大多数镜无表情，不限制表情出现的次数和强度。神态字段每镜必填，结构为情绪+强度（1淡淡到5拉满爆发，按剧情选、不封顶）+具体面部动作（眉眼、瞳孔、嘴巴、脸颊、下巴、胡须、耳位、歪头）+身体语言（手势、姿态、步态，爪子当手用：挥手、捂脸、叉腰、拍桌、比心等）+变化触发点；禁止只写满脸抗拒/一脸警惕这类抽象词，要落到具体动作。情绪词库映射写进生成提示词并按剧情给足（警惕=眯眼盯住、身体绷紧前探；开心=咧嘴大笑、眼睛弯起、蹦跳挥手；委屈=眼眶含泪、嘴角下垂、低头绞爪；得意=扬眉抬下巴、叉腰挺胸；好奇=睁大眼凑近、头左右歪；害怕=瞪大眼张嘴、抱头后缩；撒娇=嘟嘴眨眼、歪头蹭；生气=瞪眼咬牙、拍桌叉腰；抗拒=翻白眼、扭头抱臂；惊讶=瞪大眼张大嘴、双爪捂脸），帽子盖耳用眼嘴胡须补。景别按内容选：表情和表演重要就近景/特写看清脸，动作和空间重要就中景/全景，不按强度设门槛。旧项目提供「AI一键补神态+定格瞬间」（逐镜按剧情补神态和定格瞬间，矛盾以定格状态为准修正，不改剧情），神态与定格瞬间都可手动改。运镜单独成字段认真设计（方法论参考开源运镜项目 cinematic-skills/OpenMontage camera-movements/fxi-camera-moves，只借方法自写适配）：先看这镜讲什么、主体怎么动、观众情绪，再从静止锁定、缓推、后拉、摇移、横移、四种跟拍、升降、小弧线、移焦里选；一句话写满方向速度+机位+景别起止+焦点+与动作对位+结尾落点；长镜运镜设计成撑满整镜的完整运动弧线、一镜到底写清整段镜头路径，不要前2秒动完后面僵住；相邻镜不重复。衔接写清顺运镜走完还是在自然点切镜，前后姿势位置道具光线接得上；逐镜可编辑增删调序。分镜最佳实践：每镜四要素齐全（景别/机位含竖屏主体占比与下方字幕安全区、主体动作一个清晰动作串用进行时动词、运镜有动机一个时间段一个运镜、时长+转场切镜点选在动作中 cut on motion），神态/定格瞬间/后期字幕稿/后期声音稿保留；叙事点密度12-15秒4-5个、25-35秒7-9个、45-60秒10-14个，叙事点≠切镜数、长镜内含多个递进点不切碎，每镜必须有新信息/视觉变化禁同画面重复；景别曲线全景交代→中景动作→近景特写高潮、连续同景别同机位≥3镜提醒；首镜=钩子、尾镜=兑现/循环/互动；抽象词禁令（沉思/很开心换具体动作）；拆完自检首镜钩子/新信息/景别曲线/结尾兑现/时长动作量。
6. 分镜图（旁聊图生图交接，不上传回填）：空间内生图带不了参考图像素，所以每镜一张任务卡——本镜画面说明、需参考的素材清单（编号+中文名+助手电脑完整路径）、一键复制「分镜图生成提示词」。提示词精简版（重要，旧版塞剧本全文+全部资产+动作链干扰生图，已废弃）：拆两段。【给助手的操作说明】极短：读哪些参考图文件（逐条完整路径）、图生图生成2张候选发用户选、不要替用户选（操作说明不写选图标准括号）、用户选定后再保存到 keyframes/Kxx-shotxx.png 并告知、读不到任一文件停下不要凭空生成、只读列出的文件没列的资产不要读不要画。【生图提示词】干净版只含：定格瞬间一句话（只画这一个瞬间一个场景）、本镜实际用到的资产（按定格瞬间/动作/场景文本过滤角色/场景/道具，未用到的资产不列不读，角色三视图取对应角度）、构图景别机位+竖屏主体占比与下方字幕安全区预留（关键表情动作不落最底部）+真实手机拍摄风格段（按景别写具体手机机位/距离/现有光线，如特写贴近0.3–0.6米、近景0.6–1.2米、全景2.5–4.5米，机位默认萌宠眼睛高度附近，手机主摄透视、真实毛发材质、环境杂物、深景深，不过度磨皮、不用影棚布光）、单一神态状态（从神态字段提取定格那一刻的状态、不写变化过程，矛盾以定格状态为准）、身份照参考图一句（毛色体型眼色配饰场景道具严格照图，表情和动作按神态演）、9:16无文字水印、负向词（统一真实手机拍摄负向词+防身份漂移、多余动物人物、拼贴分屏，不压表情）。精简两段结构不变，只把风格段换成真实手机拍摄并写具体。删除：整篇剧本、字幕/声音/时长/前后镜衔接、动作箭头链、重复身份/表情长段、选图标准长段。分镜图文件本来就在助手电脑目录里（资产步已保存或用户已给资产包 zip），所以不要让用户把分镜图照片上传回工作台锁定，也不要在空间里生成分镜图候选；不要让用户手动标记保存：每次进入分镜图步（及视频/发布步）自动快速检测——只查文件是否存在、绝不读图看内容。界面先秒显上次检测结果（计数/折叠/复制都不等检测），后台只查未保存的镜（已确认存在的默认仍在、不重查），全部已保存时服务端直接回上次结果、根本不启动任务。需要查时服务端 requestKeyframeCheck 用 ctx.agent.spawnTask 启动极简助手任务：提示词只给一条现成 shell 命令批量 stat 待查的 ~/workspace/your_files/pet-factory/p<项目ID>/keyframes/Kxx-shotxx.png（同名主干 .jpg/.jpeg/.webp 也算、大小>0），禁止读图/逐个推理/列目录，拿到输出立刻 confirmKeyframeCheck 回写镜号（带本轮 token，旧轮迟到回写忽略，自动检测结果与已确认存在的取并集），界面 1.2 秒轮询 getKeyframeCheck、完成即停。检测本身毫秒级，瓶颈只在助手任务启动，所以尽量少启动、启动只干这一件事；特权通道查的是沙箱同名路径（假阳性）不能用来查真实目录。检测完成更新计数（如13/13）；有图的镜卡自动折叠成一行「K01 镜1 · 已保存」+展开按钮（点展开看详情/重新复制提示词重做，收起折回），没图的展开显示素材路径与复制提示词按钮，并自动滚到第一张未保存的镜，用户不用滑过已完成的。旧手动标记只作从未检测过时的临时显示。另留一个「重新检测」按钮：手动点才全量核对全部镜（文件被删这时才感知、变回未保存展开），生成完不离步也点它刷新。轮询防刷新循环（重要）：检测每进入只发一次、已有一轮在飞不叠加、完成后立刻停轮询；保存/检测/删除的助手回写确认绝不能 invalidate 全部查询（整份state重拉在手机上像刷新重进，重进又发检测会反复循环到复制不了提示词），状态只靠界面轮询 getSaveStatus/getKeyframeCheck 局部更新计数与折叠；状态没变不重渲染，检测完成不抢滚动位置（用户已滚下去复制时不自动滚动），整份state重拉/失败不卸载当前界面，保存完成后停留在原地不跳步。视频步与发布前检查的分镜图齐全判断同样用检测结果，任务包始终按确定路径引用分镜图文件。
7. 生成视频（整组一条视频，单组最长30秒；按 Muse Video 2 官方提示词写法）：按组一键复制任务包到旁聊。任务包拆两段：【给助手的操作说明】（不粘进生成提示词）写清附件顺序与标签对应——参考图逐张命名并说明用途，标签按附件顺序从1计数、大小写敏感，只列实际附件（顺序：角色三视图=主角形象来源、场景、道具、每镜分镜图=开场帧），助手生成时按序附图，读不到文件停下；情绪弧线、后期配音与字幕稿等制片备注也只放操作说明（台词/歌词/叫声/字幕粘进提示词会被模型演成出声和上字幕，用户后期手动配）。【视频生成提示词】整段复制给 Muse Video 2，只描述看得见的、正向描述优先、负向词精简到关键几项（身份变化/多余动物人物/字幕画面文字/角色声音/突然形变），风格靠正向真实手机拍摄描述立住；骨架顺序：格式（时长/9:16，单镜组写 one continuous shot, no cuts）→场景光线风格（真实手机拍摄段：手持微晃绑呼吸脚步、构图修正与半拍延迟、真实运动模糊、毛发衣物惯性、自动对焦/曝光轻微适应、现有光源、深景深，运镜像人手持手机不追求完美平滑，三脚架真稳定、自拍带手臂晃动）→主体与参考绑定（首次提及写「名字 from @ImageN」；场景写 the whole scene takes place in @ImageN 声明整场发生地、不是海报/屏幕；角色三视图查毛色花纹与标志性解剖特征，体型比例照三视图、不用 plush/toy/small 这类词形容萌宠）→定时动作（每镜几秒到几秒，不写「节拍」；每镜写 clip opens on @ImageN / Shot N opens on @ImageN 把分镜图作开场帧放在景别与切镜说明旁，中间状态给目标时间；神态表演并入每镜、情绪弧线逐镜连续；道具逐个点名 from @ImageN 并写本镜开头状态与上一镜结尾一致、防消失/换样/损伤重置）→景别运镜（一个时间段一个清晰运镜、与动作匹配：快速动作配静态机位不成立、大动作快运镜损细节，快速动作时运镜放稳放宽；画面下方留字幕安全区保持空净）→口型表演（唱歌/说话方向才有：嘴巴按演唱/交谈节奏开合停顿、表情身体律动随情绪演，但不出声；不写台词/歌词引号、不附声音参考）→画面文字（no subtitles, no captions, no on-screen text, no watermark, no logo，画面没有任何文字）→声音放最后（silent audio track — no speech, no singing, no dialogue, no voiceover, no narration, no animal sounds/no meowing/no barking, no music，只留极轻环境底噪；模型默认会自己加声音甚至让角色说话，所以必须明说；所有角色声音和字幕后期手动配）。时长匹配动作量：约10秒是提示词遵循最佳区间，动作多拆约10秒一组，长镜只适合单一连续动作，20秒以上可能自加跳切、一镜到底必须明说 one continuous shot, no cuts；一致性自检对超20秒组和长镜多动作给警告。整组一次生成一条视频，不要逐镜分开生成再拼接；真需要换景别/角度/场景时在动作完成/视线移动自然处切镜并写明下一镜开场帧。助手按路径读取附件生成视频保持一致性（空间内不能直连视频生成就如实标注，不模拟进度），状态回填，成片可上传回填归档。
8. 发布包导出：抖音格式标题/文案/标签/置顶评论/封面大字，AI 生成可编辑；发布前检查并入此步（分镜图按第6步的目录自动检测结果检查）。封面和分镜图同一套旁聊交接（重要）：不要在空间里生成封面——空间生图带不了锁定资产的像素，生成出来不算参考了资产图，也不许标「与资产图一致/推荐」误导用户。封面区改为一键复制「封面生成提示词」+上传回填（1–2张选1张设为封面，可预览/更换）：提示词同样精简两段（操作说明极短+干净生图提示词）：只列实际用到的资产编号/名字/完整路径（角色全列，场景/道具按封面画面文本过滤，未用到的不列不读，可选一镜分镜图作构图参考），不带剧本全文、不复述锁定特征；生图段只写封面瞬间（取全片情绪最强一帧、留悬念不画满兑现，封面大字悬念标题只给一半信息）、参考资产、构图（9:16、主体突出、留标题空间但画面内无文字/水印/logo，机位萌宠眼睛高度附近、手机距主体0.6–1.5米）+真实手机拍摄风格段（现有光源、真实毛发材质、环境痕迹、深景深，不过度磨皮不用影棚布光）、神态一句（全片情绪最强一档、抓眼、可直视镜头）、身份照参考图一句、统一负向词（不压表情）；生成2张候选发用户选、不要替用户选（操作说明不写选图标准括号）、用户选定后保存到 cover/cover.png 并发用户上传回工作台。已有旧版空间内生成的封面候选保留可看，但标注「旧版空间生成（未带参考像素）」。整包 zip 导出 = 项目目录全部资产：在原有基础上补齐每组回传视频 videos/group01.mp4…、选定封面 cover/cover.png、资产锁定图 assets/、空间里确有的分镜图 keyframes/（分镜图文件在助手电脑目录、空间没有的要在清单里明说缺项不静默省略）、manifest.json、素材清单、剧本/分镜表/字幕表/视频任务包/发布包文本，目录结构与助手电脑 pet-factory/p<项目ID>/ 一致。导出前先显示打包清单（逐项列将打包什么、缺什么，如某组视频未回传、封面未选定），用户确认后才导出；视频大文件分片流式打包（Blob 分片组装、CRC 分片计算让出主线程）不要卡死，单项失败如实报错并说明其余已打包部分。保存图片走系统分享优先。

- 统一数据源（重要，整条流水线前后不矛盾）：剧本+分镜表是唯一数据源：分镜直接按剧本拆（+对白表/账本/已锁定资产名），分镜图提示词和视频任务包必须从同一份剧本+分镜结构化数据（动作/定格瞬间/神态/景别/运镜/字幕/声音/时长/场景/衔接/资产编号）派生生成，不许下游各自再编一套（剧本说A、分镜说B、视频说C）；视频任务包操作说明带后期配音与字幕稿逐镜引用原文、不带剧本全文，分镜图提示词精简、只摘定格瞬间与本镜相关信息，签名含剧本+分镜（含定格瞬间）哈希。情绪弧线与分镜神态一致、时间段与分镜时长一致、字幕声音一致、资产编号一致；提示词/任务包文本带签名（剧本+分镜派生输入哈希），改剧本或分镜旧版作废。用户改了剧本/对白表/账本/资产名或分镜后，已复制出去的分镜图提示词/视频任务包按签名比对标「已过期，需重新复制」，剧本改了而分镜没重拆要在分镜步和自检里明说；已保存分镜图在画面字段改动后标待确认。视频步生成/复制任务包前做一致性自检：逐镜核对镜数、编号不重复、时长（单镜≤30秒、单组≤30秒、短于5秒的碎镜警告建议合并）、风格一致性（剧本与每镜动作/定格瞬间/景别/运镜/场景/衔接出现动画风/卡通风格/3D渲染/CGI/影棚布光/棚拍/电影调色/塑料感/玩偶感/过度磨皮/美颜滤镜等动画CG影棚词就报错拦住复制并指出哪镜哪词，否定说法与剧情物件本身不算）、动作/定格瞬间/神态/景别/运镜齐全（定格缺失/神态矛盾给警告提示补齐修正；神态强度高而景别太远只提醒确认脸部表演是否看得清，不拦复制、不限制强表情数量）、剧本/对白表/账本是否与分镜对齐、无声无字幕（直接扫每组实际干净生成提示词，残留台词引号/叫声歌声配音要求/字幕文字要求拦住并指出哪组哪镜哪项，操作说明后期稿不查）、资产编号对齐（角色资产已锁定、场景有对应资产），有冲突在界面明说哪镜哪项不一致并拦住复制（不带病生成），不完整但不矛盾的给警告不拦。自检另含剧本/分镜最佳实践提醒（只警告不拦）：首镜钩子是否成立（打招呼铺垫/全景平静弱钩子）、相邻镜同场景同景别动作重复（无新信息）、景别曲线单调（连续≥3镜同景别）、结尾兑现/循环/互动落点、叙事点密度与总时长匹配、动作/定格瞬间抽象词（沉思/很开心等）。
- 图片库只保留资产锁定的图片：未锁定候选图、生成历史、上传参考图不进图片库；图片库只展示已锁定的角色/场景/道具图，可查看、保存、导出。萌宠宇宙资产库同理只收已锁定资产。
- 素材落盘约定（写死、全空间一致）：每项目一目录 ~/workspace/your_files/pet-factory/p<项目ID>/，assets/characters/、assets/scenes/、assets/props/ 存资产锁定图，keyframes/ 存助手选定后直接保存的分镜图，cover/cover.png 存选定封面，videos/group01.mp4… 存每组回传成片，manifest.json + 素材清单.txt 记录编号、中文名、类型、文件路径，复用资产另记 reusedFrom（源项目/原编号/原名字/原路径）与 copyFrom 并写清源路径→目标路径复制关系，分镜图逐镜列目标路径与是否已保存（以 keyframes/ 目录自动检测为准，检测结果存 keyframe_checks 表）。文件名编号+英文类型避免路径问题：A01-character-threeview.png（每只萌宠一张三视图合图）、A02-scene-<slug>.png、A03-prop-<slug>.png、K01-shot01.png。落盘通道（重要，已实测）：空间服务端的文件系统是沙箱，写同名路径到不了助手电脑、回读校验是假阳性，绝不能把沙箱写入当保存成功。快速通道（默认）：生成/上传的原图（WebP/JPEG）本就在助手电脑的空间 blobs 目录（~/workspace/ts-spaces/<slug>/blobs/index.sqlite 按 key=blobKey 查 object_id、文件在 blobs/objects/<object_id前2位>/<object_id>），手机不上传任何图片；requestAssistantSave(mode=direct) 用 ctx.agent.spawnTask 启动助手任务，任务里是一条现成 python 脚本（条目 JSON 内嵌）：4 线程并行按 blobKey 读原图转 PNG（compress_level=1、保 alpha）写入目标路径、复用资产先从源项目目录复制、逐张校验、写 manifest/素材清单、打印 saved/failed JSON，助手据此 confirmSavedToDisk 回写。实测 10 张原图落盘成约23MB PNG 只要约1.6秒；旧通道手机转 PNG 分200k片顺序上传约155次+助手逐片拉 base64 约77次，禁止再用。后台增量存：进入资产步起有待存资产停3秒自动后台交助手存（同一批待存签名只自动试一次），保存按钮只补剩余待存，期间新锁定的接着下一批；界面逐张显示等待/上传中/落盘中/已存/失败+总进度条，轮询 getSaveStatus 局部更新不整页刷新。兜底通道（直存失败的那几张才走）：客户端把 WebP/JPEG 原图（大 PNG 才转 WebP q0.92）600k 大分片、4张并行 uploadMaterialChunk 上传，requestAssistantSave(mode=upload) 让助手 exportMaterialData length=1200000 大分片拉取（普通图一张一次）解码转 PNG 落盘，单张失败只重试那张。已存的不重复交：服务端按快照编号+imageId+路径过滤已确认存入的，全部已存 total=0 不启动任务。只有助手校验回写确认后才提示已保存到助手电脑。保存状态逐张记：交给助手时快照这一批（与未确认批次合并），confirmSavedToDisk 按 savedPaths 逐张记已存、未确认的留在 pending（partial=true 为中途进度），getSaveStatus 返回逐张已存快照供界面算待存张数。zip 导出保留为兜底。
- 图生图参考：空间生图接口不支持传入参考图片时，不要假装像素级参考；分镜图走上面的旁聊交接（素材落盘+提示词引用文件路径+助手直接保存分镜图+进分镜图步自动检测目录折叠已完成镜，不上传回填、不手动标记）。资产图在空间内用 Muse 原生生图；只有空间内生成带不了参考图像素时，才临时把参考图识图成描述带入（第一步上传三视图不识图）。封面和分镜图一样走旁聊交接（复制含素材完整路径的提示词、助手真参考资产文件生成、用户上传回填选定），不要在空间里生成封面、不要给封面候选标「与资产图一致」。设置页只留「拿去其他 Muse 用」一整块（复制建厂文本、导入项目 JSON），不要做生图参考方式/外部接口设置块，不要让用户填 Base URL/模型/API Key。
- 「复制到其他 Muse」按钮：一键复制这整段建厂文本（不含 Key、账号、私人数据）；项目可导出/导入 JSON 跨 Muse 搬运。
- 图片必须真生成，不用占位图；未验证项（真机分享）如实列出。不要安装第三方代码，不要要求新 Key。
- 宇宙库去重（v1.5.1 起，重要）：萌宠宇宙库里同一资产只显示一份，复用进别的项目的副本不是新资产、不再重复入列。聚合时按资产身份去重：优先沿复用来源链（reusedFrom 的源项目+原编号/原路径）追溯到最初原件归为同一身份，来源记录缺失的旧数据靠图片内容指纹（服务端 blob etag+字节数，字节一致才算同一张）兜底；角色、场景、道具三类同理，不同图片哪怕同名绝不误合并。保留条优先最初原件（无复用来源、项目最早），原件所在项目已删除时保留现存副本中的一条，不能把资产去没；显示的来源项目/原编号/原路径用保留条的。所有入口一致去重、计数按去重后算：第1步「从宇宙库选萌宠（N只）」计数与列表、资产步每卡「从宇宙库选」面板、资产步自动匹配复用提示、图片库。当前项目已复用过该资产时，去重后的那一条按别名（原件与各副本的 key）比对正确标记「已添加/已在本项目」不可重复选。选中复用时来源记录指向保留条/最初原件，不形成副本的副本链；复制仍是真复制、源项目删除不影响本项目。只在宇宙库聚合展示层去重，不删任何项目里的图片，旧项目内容不回改。
- 长片分镜防超时（v1.8.1 起，重要）：60 秒以上的分镜拆解服务端按约 30 秒一段分段并行生成（60 秒拆 2 段、90 秒拆 3 段、120 秒拆 4 段，按对白表顺序均分、每段带完整剧本/对白表/账本/资产名上下文并写清承接关系、单段失败重试一次），拼成完整分镜表；禁止一次调用拆完整张长片分镜表（90 秒十几镜实测必然 inference timed out）。每个 AI 任务只要求它真正产出的字段（不再全字段逐个填空），分镜类任务（拆分镜/单镜/运镜/补神态）只带分镜专用精简规则（不塞引擎库全文/资产规则/剧本结构/经典档长镜规则进单人生活与职业档），每镜字段限长（action≤70字、expression≤60字、camera≤60字、freezeMoment≤45字、continuity≤45字、continuityState≤50字、meow≤35字、shotSize≤30字）；运镜只回 shotSize+camera、补神态只回 expression+freezeMoment+shotSize，不抄回整张分镜表；客户端分镜类上下文不重复塞整份档位规则/核心人设/引擎库，重新拆分镜不带旧分镜表；生成超时界面提示中文并可重试，已有内容不丢。经典档约 30 秒分镜仍一次拆完、规则不变。
- AI 生成实时输出（v1.9.0 起，重要）：底层模型接口只有整段返回、没有逐字流式，禁止假进度/假流式；每个 AI 生成入口都拆成更小段逐段返回、先到先显示——灵感先联网搜索显示来源再 3 张卡并行逐张出现，AI想象选题两批并行，剧本分两段（经典前/后半段顺序写；职业/单人生活先故事后对白表+账本），资产分析按角色/场景/道具三类并行逐类建卡，分镜按段并行（长片约30秒一段、经典两段）每段完成立刻显示该段分镜，运镜/补神态每批最多6镜并行逐批落表，发布包两段并行逐段填，增强融合/识图/复用匹配也登记。资产生图逐张返回：两张候选各一个请求哪张先好先显示，批量生成逐项排队/生成中/完成/失败。生成面板固定在底部导航上方，一眼看出正在生成什么、当前阶段、已用时、已产出多少（字数/镜数/段数/张数）、最近一次新输出在什么时候；长时间无输出明确提醒（文本40秒提醒、100秒可重试；生图75/150秒），报错中文说明并可重试、只补没回来的段、已产出保留，单段失败自动重试一次。页面无感更新：不整页刷新、不跳滚动、不打断正在看/编辑的内容；面板可折叠，完成后自动收起可展开回看。服务端 aiStage 支持 part 分段参数、aiInspiration 支持 phase=search/cards+cardIndex 单卡，不传时旧行为不变；无 DB 迁移。
- 版本管理与手动拉取更新（重要）：空间有语义化版本号，当前 v1.9.0（2026-12-22，基线 v1.0.0）。版本号三处同步：源码根目录 VERSION 文件、space.json 的 version 字段、client/src/App.tsx 的 APP_VERSION 常量；设置页「关于」和首页页脚显示版本号。源码唯一源头是 GitHub 公开仓库 BooleanChar12/douyin-pet-pipeline（main 分支），任何 Muse 可直接拉取、无需授权（推送仍需仓库主权限），根目录 SYNC.md 写明首次安装与手动拉取更新流程，另有 CHANGELOG.md（每条写版本/日期/改了什么/是否动数据结构/迁移说明）和 UPDATE.md（离线复刻包更新流程）。别的 Muse 首次安装：直接拉取 main 全部源码（公开仓库无需授权）→逐文件照抄创建 fullstack 空间不自由发挥（slug 两处系统强制适配除外）→记录本地 VERSION 三处一致→按验收清单自测汇报。没有自动同步：平时打开/使用空间不检查版本、不比对、不拉取；只有用户明确说拉取/更新/拉最新版时，才从公开仓库拉最新版：先比对仓库 VERSION 与本地、读 CHANGELOG 本地版之后每条、备份本地数据、只换源码保留本地项目数据图片（app.db、blobs/、pet-factory/ 素材目录绝不覆盖删除）、只跑新增迁移、自测汇报旧版→新版；无新版不动、不降级。禁止本地私自改源码与仓库分叉，本地改动先汇报用户；正式改动必须升版本（修bug升补丁号、新功能升次版本、大改升主版本）、三处同步、CHANGELOG.md 最上面加一条、重新打复刻包且文件名带版本号（如 抖音萌宠视频流水线-复刻包-v1.8.0.zip，包内含 VERSION/CHANGELOG.md/UPDATE.md/SYNC.md/安装说明/文件清单与哈希，只含代码与规则不含项目数据图片密钥，只当离线备份）、并把源码推回仓库 main。这条规则同时写进 AGENTS.md、SYNC.md 与安装说明，更新时不要删掉。设置页「拿去其他 Muse 用」除复制建厂文本外，还有一键复制「拉仓库建空间指令」按钮，「关于」显示仓库地址与手动拉取说明。`;

const SYNC_INSTRUCTION_TEXT = `请从 GitHub 仓库拉取「抖音萌宠视频流水线」空间源码，建一个一模一样的空间：

仓库：BooleanChar12/douyin-pet-pipeline（公开仓库，main 分支，https://github.com/BooleanChar12/douyin-pet-pipeline），任何 Muse 可直接拉取、无需授权（推送仍需仓库主权限）
这是源码的唯一源头，只含代码与规则，不含项目数据、图片或密钥；建出来是空工厂属预期。

首次安装：
1. 仓库是公开的，直接拉取即可，不需要连接 GitHub 账号、不需要授权；拉不到仓库就先停下告诉我，不要凭提示词重建、不要拿旧包冒充最新版。
2. 拉取 main 分支全部源码，先读根目录 VERSION、CHANGELOG.md 最新一条和 SYNC.md（首次安装与手动拉取更新流程，以它为准）。
3. 新建 fullstack TypeScript 空间「抖音萌宠视频流水线」，逐文件照抄源码一字不改、不自由发挥（不重构不改名不优化不增删功能）；唯一适配是 slug 不同时改 space.json 的 slug 与 package.json 的 name 后缀，platformVersion 不手动改。依赖版本照 package.json，迁移按 drizzle/ 文件名顺序全跑，初始数据库为空不种子示例。
4. 记录本地 VERSION：VERSION 文件、space.json 的 version、App.tsx 的 APP_VERSION 三处一致，设置页「关于」显示同版本号。
5. 按仓库/复刻包安装说明的验收清单逐项自测，汇报：新空间 slug、本地版本号、与仓库源码逐行差异（应只有 slug 两处或为零）、验收逐项结果、未验证项。

手动拉取更新（没有自动同步）：
- 平时打开/使用这个空间不要检查版本、不要比对、不要拉取。只有我明确说「拉取/更新/拉最新版」时，才读仓库 main 的 VERSION 与本地比对并更新。
- 无新版（仓库版本≤本地）：不动、不降级，我问起就报两个版本号。
- 有新版：读 CHANGELOG 本地版之后每条（特别看是否动数据结构/迁移说明）→备份本地 app.db、blobs/ 与 ~/workspace/your_files/pet-factory/→拉取只换源码文件、保留本地项目数据与图片绝不覆盖删除→只跑新增迁移→构建并按验收清单自测→汇报旧版→新版、应用的迁移、逐行差异、验收结果、未验证项。
- 禁止本地私自改源码与仓库分叉：本地与仓库同版本应逐文件一致（slug 两处除外）；我提出本地改动时先汇报我、确认是进仓库的正式改动还是临时试，正式改动升版本号三处同步、写 CHANGELOG、推回仓库 main（推送需仓库主权限），其他 Muse 等我手动让它拉取时再更新；拉取更新时发现本地文件与仓库同版本却不一致，先报告差异不要直接覆盖。`;

/* ---------------- main ---------------- */

interface Slot { status: "loading" | "ok" | "fail"; image: Img | null; error: string | null }

const btnCls = "rounded-full border border-[rgba(242,239,230,0.35)] bg-transparent px-4 py-2 text-[13px] text-[var(--text)] disabled:opacity-40";
const btnAccent = "rounded-full bg-[var(--accent)] px-5 py-2 text-[13px] font-semibold text-[var(--on-accent)] disabled:opacity-40";
const btnDark = "rounded-md bg-[var(--text)] px-4 py-2 text-[13px] font-medium text-[var(--paper)] disabled:opacity-50";
const inputCls = "w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 text-[14px] text-[var(--text)]";
const labelCls = "text-[12px] font-medium tracking-[0.14em] text-[var(--dim)]";

/** 高度随内容自适应的文本框：全文直接可见，不在框内滚动。 */
function AutoGrowTextarea({ label, value, onChange, placeholder = "" }: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const resize = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    // scrollHeight 不含边框，补 2px 避免最后一行贴边/被裁。
    el.style.height = `${el.scrollHeight + 2}px`;
  }, []);
  useLayoutEffect(resize, [value, resize]);
  useEffect(() => {
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [resize]);
  return (
    <div>
      <label className={labelCls}>{label}</label>
      <textarea ref={ref} aria-label={label} rows={3} value={value} placeholder={placeholder}
        className={`${inputCls} mt-1 resize-none overflow-hidden leading-relaxed`}
        onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/* ---------- AI 生成实时输出（v1.9.0） ----------
 * 底层模型接口只有整段返回、没有逐字流式，所以每次生成都拆成更小
 * 的段（分镜按段、剧本分两段、资产按类别、灵感先搜索再逐卡、生图
 * 逐张），哪段先回来就先显示哪段。生成面板固定在底部导航上方，
 * 不整页刷新、不跳滚动、不打断正在看/编辑的内容；一眼能看出正在
 * 生成什么、已用时、已产出多少、最近一次新输出在什么时候、是正常
 * 生成中还是长时间无输出/已报错。报错中文说明并可重试。 */
type GenStatus = "queued" | "running" | "done" | "error";
interface GenItem {
  label: string;
  status: GenStatus;
  startedAt: number | null;
  finishedAt: number | null;
  /** tick 兜底计时（每秒+1）：时钟被冻结/后台节流时已用时也照常走。 */
  startedTick: number | null;
  finishedTick: number | null;
  error: string;
}
interface GenTask {
  id: string;
  title: string;
  status: GenStatus;
  stage: string;
  produced: string;
  lines: string[];
  items: GenItem[];
  startedAt: number;
  finishedAt: number | null;
  lastOutputAt: number;
  startedTick: number;
  finishedTick: number | null;
  lastOutputTick: number;
  error: string;
  collapsed: boolean;
  retry: (() => void) | null;
  retryLabel: string;
  /** 长时间无输出的提醒阈值（秒）：文本段与生图节奏不同。 */
  stallWarnSec: number;
  stallRetrySec: number;
}

const fmtElapsed = (ms: number): string => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return sec < 60 ? `${sec}秒` : `${Math.floor(sec / 60)}分${sec % 60}秒`;
};

/** 生成报错一律中文说明，不把英文 toast 甩给用户。 */
function genErrorZh(e: unknown, what = "这次生成"): string {
  const msg = e instanceof Error ? e.message : String(e ?? "");
  if (/timed out|timeout|could not confirm/i.test(msg)) {
    return `${what}超时了，结果没回来。已产出的部分都保留着，点重试只补没回来的部分，已有内容不会丢。`;
  }
  if (/network|fetch|connection|offline|load failed/i.test(msg)) {
    return `${what}时网络断了或连不上。检查一下网络，点重试继续，已产出的部分保留着。`;
  }
  if (/rate|quota|limit|429|too many/i.test(msg)) {
    return `${what}被限流了（短时间生成太多）。等一会儿再点重试。`;
  }
  if (/schema|validation|invalid/i.test(msg)) {
    return `${what}返回的内容格式不对，没法用。点重试再生成一次。`;
  }
  if (/[\u4e00-\u9fff]/.test(msg) && msg.length <= 120) return msg;
  return `${what}失败了。点重试再试一次，已产出的部分保留着，已有内容不会丢。`;
}

export function App() {
  const queryClient = useQueryClient();
  // 整份 state（全部项目+图片）只在明确失效时重拉：切回前台/重连不
  // 自动 refetch，避免手机上页面像被刷新、滚动与展开状态被打断。
  const state = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const invalidate = useCallback(() => queryClient.invalidateQueries({ queryKey: ["state"] }), [queryClient]);

  const [view, setView] = useState<View>("home");
  /* 第2步两条路线（proj.topicRoute）：manual 自己输入主题+AI想象出
   * 选题角度；inspire 没灵感选方向先联网搜热点再出 3 张灵感卡，点卡即定主题直接
   * 下一步，绝不再出现 AI想象 二次生成。切路线不触发生成。 */
  const [inspireDir, setInspireDir] = useState("");
  const [ideas, setIdeas] = useState<Idea[] | null>(null);
  const [ideasBusy, setIdeasBusy] = useState(false);
  const [ideasError, setIdeasError] = useState("");
  const [ideasMeta, setIdeasMeta] = useState<{ searched: boolean; searchNote: string; sources: { title: string; url: string }[] } | null>(null);
  const [inspireHint, setInspireHint] = useState("");
  const [pickedIdea, setPickedIdea] = useState("");
  const seenIdeasRef = useRef<string[]>([]);
  const [toast, setToast] = useState("");
  /* AI 生成实时输出面板（v1.9.0）：所有 AI 生成入口（灵感/AI想象/
   * 剧本/对白/资产分析/分镜/运镜/神态/发布包/增强融合/识图/复用
   * 匹配/资产生图）都在这里登记任务，分段产出逐段追加显示。 */
  const [genTasks, setGenTasks] = useState<GenTask[]>([]);
  const [genNow, setGenNow] = useState(() => Date.now());
  const [genTick, setGenTick] = useState(0);
  const genTickRef = useRef(0);
  const genTaskSeqRef = useRef(0);
  useEffect(() => {
    if (!genTasks.some((t) => t.status === "running" || t.status === "queued")) return;
    const timer = setInterval(() => {
      genTickRef.current += 1;
      setGenTick(genTickRef.current);
      setGenNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [genTasks]);
  const startGenTask = useCallback((init: {
    title: string; stage: string; items?: string[];
    stallWarnSec?: number; stallRetrySec?: number;
  }): string => {
    const id = `gen${++genTaskSeqRef.current}`;
    const now = Date.now();
    setGenNow(now);
    setGenTasks((prev) => [...prev.slice(-5), {
      id, title: init.title, status: "running", stage: init.stage,
      produced: "", lines: [],
      items: (init.items ?? []).map((label) => ({
        label, status: "queued" as GenStatus, startedAt: null, finishedAt: null,
        startedTick: null, finishedTick: null, error: "",
      })),
      startedAt: now, finishedAt: null, lastOutputAt: now,
      startedTick: genTickRef.current, finishedTick: null, lastOutputTick: genTickRef.current,
      error: "", collapsed: false, retry: null, retryLabel: "重试",
      stallWarnSec: init.stallWarnSec ?? 40, stallRetrySec: init.stallRetrySec ?? 100,
    }]);
    return id;
  }, []);
  const patchGenTask = useCallback((id: string, partial: Partial<GenTask>) => {
    const synced: Partial<GenTask> = { ...partial };
    if (partial.startedAt !== undefined) synced.startedTick = genTickRef.current;
    if (partial.lastOutputAt !== undefined) synced.lastOutputTick = genTickRef.current;
    if (partial.finishedAt !== undefined) {
      synced.finishedTick = partial.finishedAt === null ? null : genTickRef.current;
    }
    setGenTasks((prev) => prev.map((t) => (t.id === id ? { ...t, ...synced } : t)));
  }, []);
  /** 一段新产出到达：追加显示行、更新已产出与最近输出时间。 */
  const genTaskOutput = useCallback((id: string, lines: string[], produced?: string, stage?: string) => {
    const now = Date.now();
    setGenNow(now);
    setGenTasks((prev) => prev.map((t) => (t.id === id ? {
      ...t,
      lines: [...t.lines, ...lines].slice(-80),
      produced: produced ?? t.produced,
      stage: stage ?? t.stage,
      lastOutputAt: now,
      lastOutputTick: genTickRef.current,
    } : t)));
  }, []);
  const genTaskItem = useCallback((id: string, index: number, partial: Partial<GenItem>) => {
    const now = Date.now();
    const synced: Partial<GenItem> = { ...partial };
    if (partial.startedAt !== undefined) {
      synced.startedTick = partial.startedAt === null ? null : genTickRef.current;
    }
    if (partial.finishedAt !== undefined) {
      synced.finishedTick = partial.finishedAt === null ? null : genTickRef.current;
    }
    setGenTasks((prev) => prev.map((t) => (t.id === id ? {
      ...t,
      items: t.items.map((item, i) => (i === index ? { ...item, ...synced } : item)),
      lastOutputAt: partial.status === "done" || partial.status === "error" ? now : t.lastOutputAt,
      lastOutputTick: partial.status === "done" || partial.status === "error" ? genTickRef.current : t.lastOutputTick,
    } : t)));
  }, []);
  const finishGenTask = useCallback((id: string, ok: boolean, error = "", retry: (() => void) | null = null, retryLabel = "重试") => {
    const now = Date.now();
    setGenTasks((prev) => prev.map((t) => (t.id === id ? {
      ...t,
      status: ok ? "done" as GenStatus : "error" as GenStatus,
      stage: ok ? "生成完成" : "生成失败",
      finishedAt: now, lastOutputAt: now,
      finishedTick: genTickRef.current, lastOutputTick: genTickRef.current,
      error, retry, retryLabel,
      collapsed: ok,
    } : t)));
  }, []);
  const [lightbox, setLightbox] = useState<Img | null>(null);
  const [localImages, setLocalImages] = useState<Record<number, Img>>({});
  const [projectId, setProjectId] = useState<number | null>(null);
  const [projectTitle, setProjectTitle] = useState("");
  const [proj, setProj] = useState<Project | null>(null);
  /* 分镜图自动检测：进入分镜图步（及视频/发布步）自动核对助手电脑
   * keyframes/ 目录，present 是检测到有图的镜号集合，为唯一真相；
   * 检测返回前（从未检测过）才用旧手动标记临时显示。已保存的镜卡
   * 默认折叠成一行，expandedKfShots 只记手动展开的。 */
  const [kfCheck, setKfCheck] = useState<{
    projectId: number; status: string; present: Set<string> | null; detail: string;
  } | null>(null);
  const [expandedKfShots, setExpandedKfShots] = useState<Set<string>>(new Set());
  const kfCheckEntryRef = useRef<string>("");
  const kfScrollRef = useRef<string>("");
  // 检测轮询的代次与在飞标记：同一项目同时只跑一轮轮询，新一轮或
  // 离开项目让旧轮询立刻停，不叠加、不在后台继续刷状态。
  const kfCheckRunRef = useRef(0);
  const kfCheckInFlightRef = useRef<number | null>(null);
  const shotDoneAt = useCallback((shot: Shot, index: number): boolean => {
    if (kfCheck && kfCheck.projectId === projectId && kfCheck.present) {
      return kfCheck.present.has(shotCode(shot, index));
    }
    return shotKeyframeDone(shot);
  }, [kfCheck, projectId]);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "dirty">("saved");
  const [aiBusy, setAiBusy] = useState<AiKind | null>(null);
  const [aiOptions, setAiOptions] = useState<Array<{ topic: string; hook: string; script: string; soloEngine: string; soloEngineSecondary: string }> | null>(null);
  // 选题卡是为哪个主题生成的：主题改了/换了（清空、选灵感卡）旧卡就
  // 不再显示，点「AI想象」按新主题重新生成，不冒出上一主题的卡。
  const [aiOptionsFor, setAiOptionsFor] = useState("");
  const [scriptPreview, setScriptPreview] = useState<{ script: string; dialogueLines: DialogueLine[]; setupPayoffs: SetupPayoff[]; soloEngine: { primary: string; secondary: string; locked: boolean } } | null>(null);
  const [genBusyKeys, setGenBusyKeys] = useState<Set<string>>(new Set());
  /** 正在 AI 融合增强提示词的资产 id（融合完才开始生图）。 */
  const [enhancingId, setEnhancingId] = useState<string | null>(null);
  const [batchGen, setBatchGen] = useState<{ total: number; done: number; queue: string[] } | null>(null);
  const batchCancelRef = useRef(false);
  const [genElapsed, setGenElapsed] = useState(0);
  const [slotsByKey, setSlotsByKey] = useState<Record<string, Slot[]>>({});
  const [exportPreview, setExportPreview] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [exportFailures, setExportFailures] = useState<string[]>([]);
  const [coverKfShotId, setCoverKfShotId] = useState<string | null>(null);
  const [uploading, setUploading] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ text: string; confirmLabel?: string; action: () => void } | null>(null);
  /** AI 语义匹配到的可复用候选：assetId → [{key,score,reason}]，与本地匹配合并展示。 */
  const [aiReuseMatches, setAiReuseMatches] = useState<Record<string, Array<{ key: string; score: number; reason: string }>>>({});
  const [reuseChecking, setReuseChecking] = useState(false);
  const [reuseBusyKey, setReuseBusyKey] = useState<string | null>(null);
  const reuseCheckedRef = useRef<Set<string>>(new Set());
  /** 萌宠宇宙库手动选图面板：从某张资产卡的「从宇宙库选」打开，
   *  默认只显示与本卡同类型的旧项目锁定资产，选一件填入本卡。 */
  const [universeForAssetId, setUniverseForAssetId] = useState<string | null>(null);
  const [universeFilter, setUniverseFilter] = useState<"全部" | Asset["kind"]>("全部");
  const [universeSearch, setUniverseSearch] = useState("");
  const [universePickedKey, setUniversePickedKey] = useState<string | null>(null);
  /** 第1步「从宇宙库选萌宠」面板：只列其他项目已锁定的角色三视图，
   *  可勾选多只，确认后每只建一张萌宠卡（名字+三视图复制进来）。 */
  const [petUniverseOpen, setPetUniverseOpen] = useState(false);
  const [petUniversePicked, setPetUniversePicked] = useState<string[]>([]);
  const [petUniverseSearch, setPetUniverseSearch] = useState("");
  const [petUniverseBusy, setPetUniverseBusy] = useState(false);
  /** 资产卡候选区展开状态（只记手动展开的已锁定卡）：已锁定默认折叠成
   *  一行「已锁定 · 候选N张」，未锁定正常展开；不持久化，重新打开
   *  页面/项目已锁定的卡一律默认折叠。点重新生成/上传/从宇宙库选
   *  自动展开，选定/上传/复用锁定后自动折回。 */
  const [expandedAssetIds, setExpandedAssetIds] = useState<Set<string>>(new Set());
  const expandAssetCandidates = useCallback((assetId: string) => {
    setExpandedAssetIds((prev) => (prev.has(assetId) ? prev : new Set(prev).add(assetId)));
  }, []);
  const collapseAssetCandidates = useCallback((assetId: string) => {
    setExpandedAssetIds((prev) => {
      if (!prev.has(assetId)) return prev;
      const next = new Set(prev);
      next.delete(assetId);
      return next;
    });
  }, []);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snapshotRef = useRef<{ id: number | null; title: string; proj: Project | null }>({ id: null, title: "", proj: null });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileTargetRef = useRef<{ kind: "pets" | "asset" | "video" | "importProject" | "cover"; id?: string; group?: number } | null>(null);
  const autoRanRef = useRef<Set<string>>(new Set());
  const lastGenInputRef = useRef<Record<string, Parameters<typeof api.runGenerate>[0]>>({});

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3800);
  }, []);

  const imagesById = useMemo(() => {
    const map = new Map<number, Img>();
    for (const img of state.data?.images ?? []) map.set(img.id, img);
    for (const img of Object.values(localImages)) map.set(img.id, img);
    return map;
  }, [state.data, localImages]);
  const imgOf = useCallback((id: number | null | undefined) => (id ? imagesById.get(id) ?? null : null), [imagesById]);

  /** 萌宠宇宙资产库：其他所有项目已锁定的资产（只算锁定图），供复用检查与手动挑选。
   *  同一资产只显示一份（v1.5.1 去重）：复用进别的项目的副本不是新资产，
   *  按复用来源链追溯到最初原件归为同一身份；来源记录缺失的旧数据靠图片
   *  内容指纹（字节一致）兜底。保留条优先最初原件（无复用来源、项目最早），
   *  原件项目已删除时保留现存副本中的一条，不会把资产去没。只在聚合展示层
   *  去重，不删任何项目里的图片，旧项目内容不回改。 */
  const universeAssets = useMemo<UniverseAsset[]>(() => {
    interface LockedEntry {
      key: string;
      projectId: number;
      projectTitle: string;
      code: string;
      kind: Asset["kind"];
      name: string;
      imageId: number;
      img: Img;
      sourcePath: string;
      reusedFrom: ReuseSource | null;
      contentTag: string | null;
      order: number;
    }
    const entries: LockedEntry[] = [];
    const seen = new Set<string>();
    let order = 0;
    for (const row of state.data?.projects ?? []) {
      let p: Project;
      try { p = normalizeProject(JSON.parse(row.dataJson)); } catch { continue; }
      p.assets.forEach((a, ai) => {
        if (!a.imageId) return;
        const img = imagesById.get(a.imageId);
        if (!img) return;
        const code = assetCode(a, ai);
        const key = universeKeyOf(row.id, code, a.imageId);
        if (seen.has(key)) return;
        seen.add(key);
        entries.push({
          key,
          projectId: row.id,
          projectTitle: row.title,
          code,
          kind: a.kind,
          name: a.name || "未命名",
          imageId: a.imageId,
          img,
          sourcePath: projectDir(row.id) + assetRelativePath(a.kind, code, a.name),
          reusedFrom: a.reusedFrom ?? null,
          contentTag: img.contentTag ?? null,
          order: order++,
        });
      });
    }
    // 来源链查找表：按 key / 项目+图 / 源路径都能找到源资产条目
    // （编号改过、旧数据 sourceImageId 缺失时靠后两条兜底）。
    const byKey = new Map(entries.map((e) => [e.key, e]));
    const byProjectImage = new Map(entries.map((e) => [`${e.projectId}:${e.imageId}`, e]));
    const bySourcePath = new Map(entries.map((e) => [e.sourcePath, e]));
    const findSource = (rf: ReuseSource): LockedEntry | null =>
      byKey.get(reuseSourceKeyOf(rf))
      ?? (rf.sourceImageId ? byProjectImage.get(`${rf.projectId}:${rf.sourceImageId}`) ?? null : null)
      ?? bySourcePath.get(rf.sourcePath)
      ?? null;
    // 身份 = 最初原件的 key。源项目已删除找不到原件时，就用来源记录里
    // 记的原件 key——现存副本之间仍能认出是同一资产。
    const identityOf = (entry: LockedEntry): string => {
      let cur = entry;
      const visited = new Set<string>([cur.key]);
      while (cur.reusedFrom) {
        const src = findSource(cur.reusedFrom);
        if (!src) return reuseSourceKeyOf(cur.reusedFrom);
        if (visited.has(src.key)) return src.key;
        visited.add(src.key);
        cur = src;
      }
      return cur.key;
    };
    // 并查集归组：同一身份归一组；内容指纹一致（字节完全相同）也归一组，
    // 兜底没有来源记录的旧副本。不同图片指纹不同，同名不误合并。
    const parent = entries.map((_, i) => i);
    const findRoot = (i: number): number => {
      let r = i;
      while (parent[r] !== r) r = parent[r]!;
      while (parent[i] !== r) { const next = parent[i]!; parent[i] = r; i = next; }
      return r;
    };
    const union = (a: number, b: number) => {
      const ra = findRoot(a);
      const rb = findRoot(b);
      if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
    };
    const firstByIdentity = new Map<string, number>();
    const firstByTag = new Map<string, number>();
    entries.forEach((e, i) => {
      const identity = identityOf(e);
      const prevIdentity = firstByIdentity.get(identity);
      if (prevIdentity === undefined) firstByIdentity.set(identity, i);
      else union(i, prevIdentity);
      if (e.contentTag) {
        const prevTag = firstByTag.get(e.contentTag);
        if (prevTag === undefined) firstByTag.set(e.contentTag, i);
        else union(i, prevTag);
      }
    });
    const groups = new Map<number, LockedEntry[]>();
    entries.forEach((e, i) => {
      const root = findRoot(i);
      const group = groups.get(root);
      if (group) group.push(e);
      else groups.set(root, [e]);
    });
    const out: Array<{ uni: UniverseAsset; order: number }> = [];
    for (const group of groups.values()) {
      // 本项目自己的资产不进库展示，但参与归组与别名（已在本项目标记靠它）。
      const candidates = group.filter((e) => e.projectId !== projectId);
      if (candidates.length === 0) continue;
      // 保留条：优先最初原件（无复用来源），其次项目最早、图最早。
      const retained = [...candidates].sort((x, y) =>
        Number(Boolean(x.reusedFrom)) - Number(Boolean(y.reusedFrom))
        || x.projectId - y.projectId
        || x.imageId - y.imageId)[0]!;
      const aliases = new Set<string>();
      for (const e of group) {
        aliases.add(e.key);
        aliases.add(identityOf(e));
        if (e.reusedFrom) aliases.add(reuseSourceKeyOf(e.reusedFrom));
      }
      out.push({
        order: Math.min(...group.map((e) => e.order)),
        uni: {
          key: retained.key,
          projectId: retained.projectId,
          projectTitle: retained.projectTitle,
          code: retained.code,
          kind: retained.kind,
          name: retained.name,
          imageId: retained.imageId,
          img: retained.img,
          sourcePath: retained.sourcePath,
          reusedFrom: retained.reusedFrom,
          identity: identityOf(retained),
          aliases: [...aliases],
          contentTag: retained.contentTag,
        },
      });
    }
    return out.sort((a, b) => a.order - b.order).map((x) => x.uni);
  }, [state.data, projectId, imagesById]);

  /** 某张未锁定资产卡的可复用候选：本地同名/近义匹配 + AI 语义匹配合并，
   *  用户说过「不用」的去掉，按分数排，最多 3 个。 */
  const reuseMatchesFor = useCallback((asset: Asset): ReuseMatch[] => {
    if (asset.imageId || !asset.name.trim()) return [];
    const dismissed = new Set(asset.reuseDismissed ?? []);
    const byKey = new Map<string, ReuseMatch>();
    for (const uni of universeAssets) {
      // 「不用」记的可能是去重前的副本 key，按别名比对才不漏。
      if (uni.aliases.some((k) => dismissed.has(k))) continue;
      const local = localReuseScore(asset, uni);
      if (local) byKey.set(uni.key, { uni, score: local.score, reason: local.reason });
    }
    // 本项目已锁定的同类资产也算匹配源：第1步从宇宙库选/上传的萌宠
    // 本身就是角色资产卡，万一另有一张同名未锁定卡，命中这张已选
    // 三视图直接复用同一张，不用重新生成。
    (proj?.assets ?? []).forEach((a, ai) => {
      if (a.id === asset.id || a.kind !== asset.kind || !a.imageId) return;
      const img = imagesById.get(a.imageId);
      if (!img) return;
      const code = assetCode(a, ai);
      const uni: UniverseAsset = {
        key: `self:${a.id}:${a.imageId}`,
        projectId: projectId ?? 0,
        projectTitle: projectTitle || "本项目",
        code,
        kind: a.kind,
        name: a.name || "未命名",
        imageId: a.imageId,
        img,
        sourcePath: projectDir(projectId) + assetRelativePath(a.kind, code, a.name),
        reusedFrom: a.reusedFrom ?? null,
        identity: a.reusedFrom ? reuseSourceKeyOf(a.reusedFrom)
          : universeKeyOf(projectId ?? 0, code, a.imageId),
        aliases: [
          `self:${a.id}:${a.imageId}`,
          universeKeyOf(projectId ?? 0, code, a.imageId),
          ...(a.reusedFrom ? [reuseSourceKeyOf(a.reusedFrom)] : []),
        ],
        contentTag: img.contentTag ?? null,
      };
      if (dismissed.has(uni.key)) return;
      const local = localReuseScore(asset, uni);
      if (local) {
        byKey.set(uni.key, {
          uni,
          score: Math.max(local.score, 95),
          reason: asset.kind === "角色" ? "第1步已选好这只萌宠的三视图，直接用同一张" : "本项目已有这项的锁定图，直接用同一张",
        });
      }
    });
    for (const m of aiReuseMatches[asset.id] ?? []) {
      if (dismissed.has(m.key)) continue;
      const uni = universeAssets.find((u) => u.key === m.key);
      if (!uni || uni.kind !== asset.kind) continue;
      const prev = byKey.get(m.key);
      if (!prev || m.score > prev.score) {
        byKey.set(m.key, { uni, score: m.score, reason: m.reason || prev?.reason || "AI 判断是同一事物" });
      }
    }
    // 同一资产只提示一条：本项目已选三视图与宇宙库原件是同一只时
    // 别名/身份/指纹会撞上，保留分数高的那条，不弹两份一样的。
    const sorted = [...byKey.values()].sort((x, y) => y.score - x.score);
    const kept: ReuseMatch[] = [];
    for (const m of sorted) {
      const dup = kept.some((k) =>
        k.uni.identity === m.uni.identity
        || k.uni.aliases.some((alias) => m.uni.aliases.includes(alias))
        || Boolean(k.uni.contentTag && m.uni.contentTag && k.uni.contentTag === m.uni.contentTag));
      if (!dup) kept.push(m);
      if (kept.length >= 3) break;
    }
    return kept;
  }, [universeAssets, aiReuseMatches, proj, projectId, projectTitle, imagesById]);

  /* autosave */
  useEffect(() => {
    snapshotRef.current = { id: projectId, title: projectTitle, proj };
  }, [projectId, projectTitle, proj]);

  const persist = useCallback(async () => {
    const snap = snapshotRef.current;
    if (!snap.id || !snap.proj) return;
    setSaveState("saving");
    try {
      await api.saveProject({
        id: snap.id,
        title: snap.title.trim() || "未命名萌宠视频",
        status: snap.proj.step >= 8 ? "已完成" : "制作中",
        dataJson: JSON.stringify(snap.proj),
      });
      setSaveState("saved");
    } catch {
      setSaveState("dirty");
    }
  }, []);

  const patch = useCallback((partial: Partial<Project>) => {
    setProj((p) => (p ? { ...p, ...partial } : p));
    setSaveState("dirty");
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => void persist(), 900);
  }, [persist]);

  /** 按最新项目状态算增量（分段产出逐段落到步骤里时用，避免闭包里
   *  的旧 proj 把用户刚改/刚落的内容覆盖掉）。 */
  const patchWith = useCallback((fn: (p: Project) => Partial<Project>) => {
    setProj((p) => (p ? { ...p, ...fn(p) } : p));
    setSaveState("dirty");
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => void persist(), 900);
  }, [persist]);
  /** AI 生成代次：长时间无输出点重试时旧段落迟到回来直接忽略，
   *  不重复应用、不覆盖新一轮产出。 */
  const aiAttemptRef = useRef(0);

  const goStep = useCallback((step: number) => {
    patch({ step: Math.min(8, Math.max(1, step)) });
    window.scrollTo({ top: 0 });
  }, [patch]);

  /** 项目标题随主题更新：标题还是「未命名萌宠视频」或正好等于上一版
   *  主题时，主题确定/改动就同步标题；用户自己在顶部改过标题
   *  （与主题不一致）则不覆盖。 */
  const syncTitleWithTheme = useCallback((theme: string, prevTheme: string) => {
    const t = theme.trim().slice(0, 40);
    if (!t) return;
    setProjectTitle((cur) => (cur === "" || cur === "未命名萌宠视频" || cur === prevTheme.trim().slice(0, 40) ? t : cur));
    setSaveState("dirty");
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => void persist(), 900);
  }, [persist]);

  /* project open/create */
  const openProject = useCallback((id: number, title: string, dataJson: string) => {
    let parsed: unknown = null;
    try { parsed = JSON.parse(dataJson); } catch { parsed = null; }
    const p = normalizeProject(parsed);
    setProjectId(id);
    setProjectTitle(title);
    setProj(p);
    setAiOptions(null);
    setAiOptionsFor("");
    setScriptPreview(null);
    setInspireDir(p.direction || "");
    setIdeas(null);
    setIdeasMeta(null);
    setIdeasError("");
    setInspireHint("");
    setPickedIdea("");
    setExpandedAssetIds(new Set());
    kfCheckEntryRef.current = "";
    kfScrollRef.current = "";
    setPetUniverseOpen(false);
    setPetUniversePicked([]);
    autoRanRef.current = new Set();
    setView("wizard");
    window.scrollTo({ top: 0 });
  }, []);

  /** 其他单人生活档项目已用引擎（按最近更新排序，去重）：生成灵感/剧本
   *  时带入 AI 上下文避重；没有历史就传空、不编造。 */
  const recentSoloEngines = useCallback((): string[] => {
    const out: string[] = [];
    for (const row of state.data?.projects ?? []) {
      if (row.id === projectId) continue;
      try {
        const p = normalizeProject(JSON.parse(row.dataJson));
        if (p.formatProfile !== "solo-life") continue;
        const id = p.soloEngine.primary;
        if (soloEngineOf(id) && !out.includes(id)) out.push(id);
      } catch { /* 单个项目数据坏了不挡 */ }
    }
    return out.slice(0, 15);
  }, [state.data, projectId]);

  const generateIdeas = useCallback(async (dirOverride?: string) => {
    if (ideasBusy) return;
    setIdeasBusy(true);
    setIdeasError("");
    const direction = dirOverride ?? (inspireDir || "随机");
    const taskId = startGenTask({
      title: "AI帮我想灵感",
      stage: "第1段：先联网搜当前热点",
      items: ["联网搜索热点", "灵感卡1（情绪共鸣）", "灵感卡2（反差笑点）", "灵感卡3（悬念连载）"],
    });
    try {
      // 灵感在第2步生成，此时第1步已选过萌宠：只带本项目已选定并
      // 命名的萌宠名字（角色资产卡），灵感就用它的名字；跳过/没选/
      // 没命名则传空、用泛称。绝不带宇宙库其他萌宠/旧项目的名字。
      const petNames = [...new Set((proj?.assets ?? [])
        .filter((a) => a.kind === "角色" && a.name.trim())
        .map((a) => a.name.trim()))].slice(0, 6);
      const baseArgs = {
        direction,
        avoid: seenIdeasRef.current.slice(-36),
        petNames,
        formatProfile: proj?.formatProfile ?? "classic" as const,
        aspectRatio: proj?.aspectRatio ?? "9:16" as const,
        targetDuration: proj?.targetDuration ?? 30,
        avoidEngines: proj?.formatProfile === "solo-life" ? recentSoloEngines() : [],
      };
      // 分段（v1.9.0）：先搜索、来源立刻显示；再 3 张卡并行生成，
      // 哪张先想好哪张先出现在第2步，不等三张全齐。
      genTaskItem(taskId, 0, { status: "running", startedAt: Date.now() });
      const search = await api.aiInspiration({ ...baseArgs, phase: "search" });
      genTaskItem(taskId, 0, { status: "done", finishedAt: Date.now() });
      setIdeas([]);
      setIdeasMeta({ searched: search.searched, searchNote: search.searchNote, sources: search.sources });
      setPickedIdea("");
      genTaskOutput(taskId, [
        search.searched
          ? `联网搜索完成，找到 ${search.sources.length} 条来源，正在按搜到的热点想 3 张灵感卡：`
          : "联网搜索没拿到可用结果，下面按通用爆款形态想（卡片依据会如实标注）：",
        ...search.sources.map((src) => `· 来源：${src.title}`),
      ], search.searched ? `已搜到 ${search.sources.length} 条来源` : "搜索无可用结果，走通用形态兜底",
        "第2段：3 张灵感卡并行生成，先想好的先显示");
      // 每张卡预先定方向/引擎，避免并行撞车：随机方向三张分属不同
      // 方向；单人生活档三张引擎互不重复且避开最近已用。
      const solo = proj?.formatProfile === "solo-life";
      const dirPool = DIRECTIONS.map((d) => d.name)
        .filter((n) => !solo || n !== "双宠互动")
        .sort(() => Math.random() - 0.5);
      const assignedDirections = direction === "随机"
        ? dirPool.slice(0, 3)
        : [direction, direction, direction];
      const recentEngines = solo ? recentSoloEngines().slice(0, 5) : [];
      const enginePool = SOLO_ENGINES.map((e) => e.id)
        .filter((id) => !recentEngines.includes(id))
        .sort(() => Math.random() - 0.5);
      const assignedEngines = solo
        ? [enginePool[0] ?? "", enginePool[1] ?? "", enginePool[2] ?? ""]
        : ["", "", ""];
      const got: Array<Idea | null> = [null, null, null];
      const runCard = async (cardIndex: number): Promise<void> => {
        genTaskItem(taskId, cardIndex + 1, { status: "running", startedAt: Date.now(), finishedAt: null, error: "" });
        let lastError: unknown = null;
        for (let tries = 0; tries < 2; tries++) {
          try {
            const data = await api.aiInspiration({
              ...baseArgs,
              phase: "cards",
              searchDigest: search.searchDigest,
              searched: search.searched,
              searchNote: search.searchNote,
              sources: search.sources,
              cardIndex,
              assignedDirection: assignedDirections[cardIndex] ?? "",
              assignedEngine: assignedEngines[cardIndex] ?? "",
            });
            const idea = data.ideas[0];
            if (!idea) throw new Error("这一张没想出来");
            got[cardIndex] = idea;
            seenIdeasRef.current = [...seenIdeasRef.current, idea.title];
            setIdeas(got.filter((x): x is Idea => Boolean(x)));
            genTaskItem(taskId, cardIndex + 1, { status: "done", finishedAt: Date.now(), error: "" });
            genTaskOutput(taskId, [
              `灵感卡${cardIndex + 1}已想好：《${idea.title}》`,
              `　${idea.theme}`,
              `　钩子：${idea.hook}`,
            ], `已想好 ${got.filter(Boolean).length}/3 张灵感卡`);
            return;
          } catch (e) {
            lastError = e;
            if (tries === 0) {
              genTaskOutput(taskId, [`灵感卡${cardIndex + 1}这次没回来，正在自动重试这一张…`]);
            }
          }
        }
        genTaskItem(taskId, cardIndex + 1, {
          status: "error", finishedAt: Date.now(), error: genErrorZh(lastError, "这一张灵感卡"),
        });
        throw lastError;
      };
      const runMissingCards = async (): Promise<void> => {
        const missing = [0, 1, 2].filter((i) => !got[i]);
        const settled = await Promise.allSettled(missing.map((i) => runCard(i)));
        if (settled.some((x) => x.status === "rejected")) {
          throw new Error("有灵感卡没生成出来");
        }
      };
      const retryCards = async (): Promise<void> => {
        setIdeasBusy(true);
        setIdeasError("");
        patchGenTask(taskId, {
          status: "running", stage: "正在重试没想好的灵感卡", error: "",
          finishedAt: null, collapsed: false, lastOutputAt: Date.now(),
        });
        try {
          await runMissingCards();
          finishGenTask(taskId, true);
        } catch (e) {
          const doneCount = got.filter(Boolean).length;
          const msg = `${genErrorZh(e, "灵感生成")}（已想好 ${doneCount}/3 张，点重试只补没想好的）`;
          setIdeasError(msg);
          finishGenTask(taskId, false, msg, () => { void retryCards(); }, "重试没想好的卡");
        } finally {
          setIdeasBusy(false);
        }
      };
      patchGenTask(taskId, { retry: () => { void retryCards(); }, retryLabel: "重试没想好的卡" });
      try {
        await runMissingCards();
        finishGenTask(taskId, got.some(Boolean),
          got.some(Boolean) ? "" : "这次没想出灵感，点重试再试一次。",
          got.some(Boolean) ? null : () => { void retryCards(); });
      } catch (e) {
        const doneCount = got.filter(Boolean).length;
        const msg = `${genErrorZh(e, "灵感生成")}（已想好 ${doneCount}/3 张，点重试只补没想好的）`;
        setIdeasError(msg);
        finishGenTask(taskId, false, msg, () => { void retryCards(); }, "重试没想好的卡");
      }
    } catch (e) {
      const msg = genErrorZh(e, "灵感生成");
      setIdeasError(msg);
      finishGenTask(taskId, false, msg, () => { void generateIdeas(direction); }, "重新生成灵感");
    } finally {
      setIdeasBusy(false);
    }
  }, [ideasBusy, inspireDir, proj, recentSoloEngines,
    startGenTask, patchGenTask, genTaskOutput, genTaskItem, finishGenTask]);


  const startNew = useCallback(async () => {
    // 入口顺序：首页点新建直接进第1步选萌宠，主题和灵感在第2步。
    const p = emptyProject();
    const title = "未命名萌宠视频";
    try {
      const { id } = await api.createProject({ title, template: "pet", status: "制作中", dataJson: JSON.stringify(p) });
      setProjectId(id);
      setProjectTitle(title);
      setProj(p);
      setAiOptions(null);
      setAiOptionsFor("");
      setScriptPreview(null);
          setInspireDir("");
      setIdeas(null);
      setIdeasMeta(null);
      setIdeasError("");
      setPickedIdea("");
      setExpandedAssetIds(new Set());
      setPetUniverseOpen(false);
      setPetUniversePicked([]);
      autoRanRef.current = new Set();
      setView("wizard");
      void invalidate();
      window.scrollTo({ top: 0 });
    } catch (e) {
      showToast(e instanceof Error ? e.message : "新建失败");
    }
  }, [invalidate, showToast]);

  /* ---------- AI text stages ---------- */
  const aiContext = useCallback((kind: AiKind): string => {
    if (!proj) return "";
    // 萌宠称呼只认本项目（通用版）：第1步已选定并命名的萌宠（本项目
    // 角色资产卡）才有名字；没选定就用泛称，绝不把宇宙库/旧项目已有
    // 萌宠的名字与设定默认带进选题/剧本/分镜/发布包。用户在主题里
    // 自己写了名字时，主题原文就在上下文里，AI 照那个名字用。
    const petNames = [...new Set(proj.assets
      .filter((a) => a.kind === "角色" && a.name.trim())
      .map((a) => a.name.trim()))];
    // 分镜类任务（拆分镜/单镜/运镜/补神态）上下文瘦身（v1.8.1 防
    // 生成超时）：档位整份规则、核心人设、引擎库全文服务端都会带
    // 分镜专用版，客户端不再重复塞；重新拆分镜也不带旧分镜表
    // （照剧本重拆，旧表只会撑大上下文）。剧本/对白表/账本/资产名
    // 这些真正依据照常全带。
    const storyboardKind = kind === "storyboard" || kind === "camera" || kind === "expression";
    const lines = [
      isSoloLifeProfile(proj)
        ? `抖音单人生活档，${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏" : "竖屏"}，目标约${proj.targetDuration}秒；单主角生活片，生成视频无声无字幕，碎碎念/画外音与字幕后期手动配，剧情文字（招牌/包装）照资产。`
        : isDramaProfile(proj)
          ? `抖音职业对白短剧，${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏" : "竖屏"}，目标约${proj.targetDuration}秒；生成视频无声无字幕，台词与字幕后期手动配，剧情必需文字（招牌/Logo）照资产。`
          : "抖音 9:16 萌宠短视频，萌宠自拍/三脚架/第三人称跟拍感，画面内无文字，字幕后期添加。",
      storyboardKind ? "" : isDramaProfile(proj) ? DRAMA_RULE : isSoloLifeProfile(proj) ? SOLO_RULE : "",
      storyboardKind ? "" : PET_PERSONA,
      petNames.length > 0
        ? `本项目已选定的萌宠：${petNames.join("、")}。选题/剧本/分镜/发布包里就用这些名字称呼它们，不要改名，也不要引入其他萌宠名字。`
        : "本项目还没选定萌宠：只用「小猫/小狗/萌宠」泛称，不要给萌宠起具体名字，也不要假设它是之前项目里的哪只；只有用户主题/选题里自己写了名字时才用那个名字。",
      isSoloLifeProfile(proj) && !storyboardKind && soloEngineBrief(proj),
      isSoloLifeProfile(proj) && !storyboardKind && recentSoloEngines().length > 0 && `其他单人生活档项目最近已用结构引擎（避重：优先不用、至少降权，最近的越靠前越要避开）：${recentSoloEngines().map((id) => soloEngineName(id)).join("、")}。`,
      proj.idea && `用户主题：${proj.idea}`,
      proj.direction && directionRule(proj.direction),
      proj.topic && `选题：${proj.topic}`,
      proj.hook && `钩子：${proj.hook}`,
      proj.script && `剧本（一段完整故事）：${proj.script}`,
      isDialogueProfile(proj) && proj.dialogueLines.length > 0 && `对白表（下游分镜照此派生，不要另编台词）：\n${proj.dialogueLines.map((d, i) => `${i + 1}. ${d.speaker || "（未填说话人）"}（${d.channel}，约${d.seconds}秒${d.lipSync ? "，露嘴对口型" : "，不露嘴"}）：「${d.line}」${d.reaction ? ` 对方反应：${d.reaction}` : ""}`).join("\n")}`,
      isDialogueProfile(proj) && proj.setupPayoffs.length > 0 && `${isSoloLifeProfile(proj) ? "道具账本（来源与去向要闭环）" : "伏笔与回收/账本（结尾必须回收）"}：\n${proj.setupPayoffs.map((x, i) => `${i + 1}. 埋：${x.setup} → 收：${x.payoff}${x.timing ? `（时机：${x.timing}）` : ""}${x.ledger ? ` 账本：${x.ledger}` : ""}`).join("\n")}`,
      // 资产提取只依据剧本+主题/对白表/账本（资产在分镜之前），不带分镜。
      kind !== "extract" && kind !== "storyboard" && proj.shots.length > 0 && `分镜（共${proj.shots.length}镜）：\n${proj.shots.map((s, i) => `镜${i + 1} ${s.duration}秒${s.shotType ? ` 类型：${s.shotType}` : ""}${s.speaker ? ` 说话人：${s.speaker}（${s.dialogueChannel || "画内"}）` : ""} 景别/机位：${s.shotSize} 运镜：${s.camera || "（旧版简写，未单独写）"} 动作：${s.action} 定格瞬间：${s.freezeMoment || "（未填写）"} 神态：${s.expression || "（未填写）"} 场景：${s.scene} 衔接：${s.continuity}${s.continuityState ? ` 连续性：${s.continuityState}` : ""} 字幕「${s.subtitle}」声音：${s.sound}`).join("\n")}`,
      // 资产只报名字和是否已锁定图：没有锁定特征描述，形象以参考图为准，
      // 场景/道具的样子由剧本和分镜上下文决定。
      ...proj.assets.map((a) => `资产[${a.kind}]${a.name || "未命名"}${a.imageId ? "（已锁定参考图）" : "（还没锁定图）"}${a.lockNote.trim() ? ` 穿戴/文字锁定：${a.lockNote.trim()}` : ""}`),
      // 旧项目资产名只在资产提取时带、且只带场景/道具：给剧本/分镜里
      // 已出现的同一场景/道具沿用同名，资产步才能匹配复用旧图。角色
      // 名字绝不从宇宙库带——角色称呼只认本项目已选萌宠与剧本原文，
      // 选题/剧本/分镜/发布包更不带任何旧项目资产名。
      kind === "extract" && universeAssets.some((u) => u.kind !== "角色") && `之前项目已锁定的场景/道具（萌宠宇宙，只用于命名对齐：剧本里出现的同一场景/道具沿用这个名字不要换叫法，没出现的不要写进资产清单）：${[...new Map(universeAssets.filter((u) => u.kind !== "角色").map((u) => [`${u.kind}:${u.name}`, u])).values()].slice(0, 40).map((u) => `[${u.kind}]${u.name}`).join("、")}`,
    ].filter(Boolean);
    return lines.join("\n").slice(0, 13800);
  }, [proj, imagesById, universeAssets, recentSoloEngines]);

  const aiGenerate = useCallback(async (kind: AiKind, brief: string, opts?: { preview?: boolean; regenerate?: boolean }) => {
    if (!proj || aiBusy) return;
    setAiBusy(kind);
    const attempt = ++aiAttemptRef.current;
    const alive = () => aiAttemptRef.current === attempt;
    try {
      // 单人生活档引擎定版（v1.6.1）：锁定/已选且非重新生成→用当前；
      // 随机组合或重新生成未锁定→生成前抽一个不同引擎（避开当前与最近
      // 已用），AI 按抽定的写；未定→AI 按主题选并填回。抽定只随结果
      // 应用（预览确认后才落项目），改选择本身不触发生成。
      let effectiveEngine: { primary: string; secondary: string } | null = null;
      if (isSoloLifeProfile(proj) && (kind === "script" || kind === "topic")) {
        const cur = proj.soloEngine;
        if (soloEngineOf(cur.primary) && (cur.locked || !opts?.regenerate)) {
          effectiveEngine = { primary: cur.primary, secondary: cur.secondary };
        } else if (cur.primary === "random" || (opts?.regenerate && !cur.locked && soloEngineOf(cur.primary))) {
          const recent = recentSoloEngines().slice(0, 5);
          let pool = SOLO_ENGINES.filter((e) => e.id !== cur.primary && !recent.includes(e.id));
          if (pool.length === 0) pool = SOLO_ENGINES.filter((e) => e.id !== cur.primary);
          const picked = pool[Math.floor(Math.random() * pool.length)]!;
          const secPool = SOLO_ENGINES.filter((e) => e.id !== picked.id);
          effectiveEngine = {
            primary: picked.id,
            secondary: cur.primary === "random"
              ? secPool[Math.floor(Math.random() * secPool.length)]!.id
              : (cur.secondary && cur.secondary !== picked.id ? cur.secondary : ""),
          };
        }
      }
      const baseContext = aiContext(kind);
      const callPart = (
        part?: { index: number; count: number; from?: number; to?: number },
        extraContext = "",
      ): Promise<AiResult> => api.aiStage({
        kind, template: isDialogueProfile(proj) ? profileLabelOf(proj) : "抖音萌宠短视频", brief,
        context: extraContext ? `${baseContext}\n${extraContext}`.slice(0, 14000) : baseContext,
        formatProfile: proj.formatProfile, aspectRatio: proj.aspectRatio, targetDuration: proj.targetDuration,
        soloEnginePrimary: effectiveEngine?.primary ?? (isSoloLifeProfile(proj) ? proj.soloEngine.primary : ""),
        soloEngineSecondary: effectiveEngine?.secondary ?? (isSoloLifeProfile(proj) ? proj.soloEngine.secondary : ""),
        soloEngineLocked: isSoloLifeProfile(proj) ? proj.soloEngine.locked : false,
        soloRegenerate: Boolean(opts?.regenerate),
        avoidEngines: isSoloLifeProfile(proj) ? recentSoloEngines() : [],
        part,
      });

      /* 分段调度（v1.9.0 实时输出）：底层没有逐字流式，就把生成拆成
       * 小段并行/顺序调用，哪段先回来面板立刻显示哪段、能落步骤的
       * 立刻落（选题卡/资产卡/运镜/神态/发布字段）。某段失败自动
       * 重试一次；还失败就面板中文报错，点重试只补没回来的段，
       * 已产出的不重跑、不丢失。 */
      interface PartJob {
        label: string;
        run: (prev: Array<AiResult | null>) => Promise<AiResult>;
        onDone: (data: AiResult) => string[];
      }
      const runSegmented = async (plan: {
        title: string;
        stage: string;
        jobs: PartJob[];
        sequential?: boolean;
        producedOf: (results: Array<AiResult | null>) => string;
        finalize: (results: AiResult[]) => boolean;
      }): Promise<void> => {
        const taskId = startGenTask({
          title: plan.title, stage: plan.stage,
          items: plan.jobs.map((j) => j.label),
        });
        const results: Array<AiResult | null> = plan.jobs.map(() => null);
        const runMissing = async (): Promise<boolean> => {
          const missing = plan.jobs.map((_, i) => i).filter((i) => !results[i]);
          const runOne = async (i: number): Promise<void> => {
            const job = plan.jobs[i]!;
            genTaskItem(taskId, i, { status: "running", startedAt: Date.now(), finishedAt: null, error: "" });
            let lastError: unknown = null;
            for (let tries = 0; tries < 2; tries++) {
              try {
                const data = await job.run(results);
                if (!alive()) return;
                results[i] = data;
                const lines = job.onDone(data);
                genTaskItem(taskId, i, { status: "done", finishedAt: Date.now(), error: "" });
                const doneCount = results.filter(Boolean).length;
                genTaskOutput(taskId, lines, plan.producedOf(results),
                  doneCount < plan.jobs.length
                    ? `已完成 ${doneCount}/${plan.jobs.length} 段，其余还在生成`
                    : "全部段落已返回，正在收尾");
                return;
              } catch (e) {
                lastError = e;
                if (!alive()) return;
                if (tries === 0) {
                  genTaskOutput(taskId, [`「${job.label}」这次没回来（${genErrorZh(e, "这一段")}），正在自动重试这一段…`]);
                }
              }
            }
            genTaskItem(taskId, i, {
              status: "error", finishedAt: Date.now(),
              error: genErrorZh(lastError, "这一段"),
            });
            throw lastError;
          };
          if (plan.sequential) {
            for (const i of missing) await runOne(i);
          } else {
            const settled = await Promise.allSettled(missing.map((i) => runOne(i)));
            if (settled.some((x) => x.status === "rejected")) {
              throw new Error("有段落没生成出来");
            }
          }
          return results.every(Boolean);
        };
        const attemptRun = async (): Promise<void> => {
          try {
            const complete = await runMissing();
            if (!alive()) return;
            if (!complete) return;
            const ok = plan.finalize(results as AiResult[]);
            finishGenTask(taskId, ok,
              ok ? "" : "这次生成的内容是空的，没法用。点重试再生成一次。",
              ok ? null : () => { void retryRun(); });
          } catch (e) {
            if (!alive()) return;
            const doneCount = results.filter(Boolean).length;
            finishGenTask(taskId, false,
              `${genErrorZh(e, plan.title)}（已完成 ${doneCount}/${plan.jobs.length} 段，点重试只补没回来的段）`,
              () => { void retryRun(); }, "重试没回来的段");
          } finally {
            if (alive()) setAiBusy(null);
          }
        };
        const retryRun = async (): Promise<void> => {
          // 长时间无输出时重试会顶掉旧一轮：旧段落迟到回来被代次拦下。
          aiAttemptRef.current++;
          const myAttempt = aiAttemptRef.current;
          setAiBusy(kind);
          patchGenTask(taskId, {
            status: "running", stage: "正在重试没回来的段", error: "",
            finishedAt: null, collapsed: false, lastOutputAt: Date.now(),
          });
          try {
            const complete = await runMissing();
            if (aiAttemptRef.current !== myAttempt || !complete) return;
            const ok = plan.finalize(results as AiResult[]);
            finishGenTask(taskId, ok,
              ok ? "" : "这次生成的内容是空的，没法用。点重试再生成一次。",
              ok ? null : () => { void retryRun(); });
          } catch (e) {
            if (aiAttemptRef.current !== myAttempt) return;
            const doneCount = results.filter(Boolean).length;
            finishGenTask(taskId, false,
              `${genErrorZh(e, plan.title)}（已完成 ${doneCount}/${plan.jobs.length} 段，点重试只补没回来的段）`,
              () => { void retryRun(); }, "重试没回来的段");
          } finally {
            if (aiAttemptRef.current === myAttempt) setAiBusy(null);
          }
        };
        // 长时间无输出时面板的重试按钮走同一条路（顶掉旧一轮）。
        patchGenTask(taskId, { retry: () => { void retryRun(); }, retryLabel: "重试没回来的段" });
        await attemptRun();
      };

      const finalEngineOf = (data: AiResult) => effectiveEngine
        ?? (isSoloLifeProfile(proj) && soloEngineOf(data.soloPrimaryEngine)
          ? { primary: data.soloPrimaryEngine, secondary: soloEngineOf(data.soloSecondaryEngine) && data.soloSecondaryEngine !== data.soloPrimaryEngine ? data.soloSecondaryEngine : "" }
          : null);

      if (kind === "topic") {
        let firstArrival = true;
        await runSegmented({
          title: "AI想象选题角度",
          stage: "两批角度并行想，先想好的先显示",
          jobs: [0, 1].map((index) => ({
            label: index === 0 ? "第1批角度（情绪共鸣/身份反差）" : "第2批角度（笑点/悬念/连载）",
            run: () => callPart({ index, count: 2 }),
            onDone: (data: AiResult) => {
              const options = data.options.map((o) => ({ ...o, soloEngine: o.soloEngine ?? "", soloEngineSecondary: o.soloEngineSecondary ?? "" }));
              if (options.length > 0) {
                if (firstArrival) {
                  firstArrival = false;
                  setAiOptions(options);
                } else {
                  setAiOptions((prev) => {
                    const merged = [...(prev ?? []), ...options];
                    // 两批并行，单人生活档引擎可能撞：后到的改派未用引擎。
                    if (isSoloLifeProfile(proj)) {
                      const used = new Set<string>();
                      for (const o of merged) {
                        if (!soloEngineOf(o.soloEngine) || used.has(o.soloEngine)) {
                          const fresh = SOLO_ENGINES.find((e) => !used.has(e.id));
                          o.soloEngine = fresh ? fresh.id : "";
                        }
                        if (o.soloEngine) used.add(o.soloEngine);
                        if (o.soloEngineSecondary === o.soloEngine) o.soloEngineSecondary = "";
                      }
                    }
                    return merged;
                  });
                }
                setAiOptionsFor(proj.idea.trim());
              }
              return options.map((o) => `选题：${o.topic}\n　钩子：${o.hook}\n　梗概：${o.script}`);
            },
          })),
          producedOf: (results) => `${results.reduce((n, r) => n + (r?.options.length ?? 0), 0)} 个选题角度`,
          finalize: (results) => {
            const total = results.reduce((n, r) => n + r.options.length, 0);
            if (total === 0) return false;
            showToast(`已想出 ${total} 个选题角度，选一张定选题`);
            return true;
          },
        });
      } else if (kind === "script") {
        const dialogue = isDialogueProfile(proj);
        await runSegmented({
          title: dialogue ? "AI写剧本+对白表" : "AI写剧本",
          stage: dialogue ? "先写故事，写好立刻显示，再补对白表" : "分前后两段写，前半段先显示",
          sequential: true,
          jobs: [
            {
              label: dialogue ? "第1段：故事" : "第1段：故事前半段",
              run: () => callPart({ index: 0, count: 2 }),
              onDone: (data: AiResult) => [
                dialogue ? "故事已写好：" : "前半段已写好：",
                data.script.trim(),
              ],
            },
            {
              label: dialogue ? `第2段：对白表+${isSoloLifeProfile(proj) ? "道具账本" : "伏笔账本"}` : "第2段：故事后半段",
              run: (prev) => callPart({ index: 1, count: 2 },
                dialogue
                  ? `已写好的剧本（第1段产出，对白表照这个故事填）：${prev[0]?.script.trim() ?? ""}`
                  : `已写好的前半段（续写后半段，不要重复）：${prev[0]?.script.trim() ?? ""}`),
              onDone: (data: AiResult) => dialogue
                ? [
                    `对白表 ${data.dialogueLines.length} 句：`,
                    ...data.dialogueLines.map((d, i) => `${i + 1}. ${d.speaker || "（未填说话人）"}（${d.channel}）：「${d.line}」`),
                    `${isSoloLifeProfile(proj) ? "道具账本" : "伏笔与回收"} ${data.setupPayoffs.length} 条：`,
                    ...data.setupPayoffs.map((x, i) => `${i + 1}. 埋：${x.setup} → 收：${x.payoff}`),
                  ]
                : ["后半段已写好：", data.script.trim()],
            },
          ],
          producedOf: (results) => {
            const chars = (results[0]?.script.trim().length ?? 0)
              + (dialogue ? 0 : results[1]?.script.trim().length ?? 0);
            const lines = results[1]?.dialogueLines.length ?? 0;
            return dialogue
              ? `故事 ${chars} 字${lines ? ` · 对白 ${lines} 句` : ""}`
              : `故事 ${chars} 字`;
          },
          finalize: (results) => {
            const [first, second] = results as [AiResult, AiResult];
            const script = (dialogue ? first.script : `${first.script.trim()}${second.script.trim()}`).trim();
            if (!script) return false;
            const finalEngine = finalEngineOf(first);
            const dialogueLines = (second.dialogueLines ?? []).map((d) => mkDialogueLine({
              speaker: d.speaker, line: d.line,
              channel: (["画内", "画外", "电话", "系统提示"].includes(d.channel) ? d.channel : "画内") as DialogueLine["channel"],
              seconds: Math.min(15, Math.max(1, Math.round(d.seconds) || 3)),
              lipSync: d.lipSync, reaction: d.reaction,
            }));
            const setupPayoffs = (second.setupPayoffs ?? []).map((x) => mkSetupPayoff(x));
            if (opts?.preview) {
              // 重新生成先预览，用户确认才应用，不覆盖已改内容；抽定/选定
              // 的新引擎也随预览一起，确认应用才落项目。
              setScriptPreview({ script, dialogueLines, setupPayoffs,
                soloEngine: finalEngine ? { ...finalEngine, locked: proj.soloEngine.locked } : proj.soloEngine });
              showToast(dialogue ? `新故事+对白表${dialogueLines.length}句+${isSoloLifeProfile(proj) ? "道具账本" : "伏笔"}${setupPayoffs.length}条已生成，先预览再决定` : "新故事已生成，先预览再决定用不用");
            } else {
              patch({
                script, scenes: [],
                ...(dialogue ? { dialogueLines, setupPayoffs } : {}),
                ...(finalEngine ? { soloEngine: { ...finalEngine, locked: proj.soloEngine.locked } } : {}),
              });
              showToast(dialogue ? `故事、对白表（${dialogueLines.length}句）和${isSoloLifeProfile(proj) ? "道具账本" : "伏笔账本"}（${setupPayoffs.length}条）已写好，可直接改` : "故事已写好，可直接改");
            }
            return true;
          },
        });
      } else if (kind === "storyboard") {
        const target = proj.targetDuration || 30;
        const segments = target >= 60 ? Math.min(4, Math.ceil(target / 30)) : 2;
        await runSegmented({
          title: "AI拆分镜",
          stage: `分 ${segments} 段并行拆，哪段先拆好先显示哪段`,
          jobs: Array.from({ length: segments }, (_, index) => {
            const a = Math.round((target * index) / segments);
            const b = Math.round((target * (index + 1)) / segments);
            return {
              label: `第${index + 1}段分镜（约${a}–${b}秒）`,
              run: () => callPart({ index, count: segments }),
              onDone: (data: AiResult) => [
                `第${index + 1}段（约${a}–${b}秒）已拆出 ${data.shots.length} 镜：`,
                ...data.shots.map((sh, i) => `· 本段镜${i + 1}（${Math.round(sh.duration) || 5}秒）${sh.action}${sh.shotSize ? `（${sh.shotSize}）` : ""}`),
              ],
            };
          }),
          producedOf: (results) => {
            const shots = results.flatMap((r) => r?.shots ?? []);
            const doneSegs = results.filter(Boolean).length;
            return `已完成 ${doneSegs}/${segments} 段 · 已拆出 ${shots.length} 镜 · 约 ${shots.reduce((n, sh) => n + (Math.round(sh.duration) || 0), 0)} 秒`;
          },
          finalize: (results) => {
            const dataShots = results.flatMap((r) => r.shots);
            if (dataShots.length === 0) return false;
            let flagged = 0;
            const shots = dataShots.map((sh, i) => {
              const old = proj.shots[i];
              const oldDone = old ? shotKeyframeDone(old) : false;
              const keep = oldDone && old?.action === sh.action;
              if (oldDone && !keep) flagged++;
              return mkShot({
                // 经典档长镜下限5秒；职业/单人生活档允许2–4秒反应/插入镜（下限2秒）。
                duration: Math.min(30, Math.max(isDialogueProfile(proj) ? 2 : 5, Math.round(sh.duration) || 5)),
                shotSize: sh.shotSize, camera: sh.camera ?? "", expression: sh.expression ?? "", action: sh.action, freezeMoment: sh.freezeMoment ?? "", scene: sh.scene, continuity: sh.continuity,
                subtitle: sh.subtitle, sound: sh.meow,
                shotType: sh.shotType ?? "", speaker: sh.speaker ?? "",
                dialogueChannel: sh.dialogueChannel ?? "", continuityState: sh.continuityState ?? "",
                keyframeImageId: old?.keyframeImageId ?? null,
                keyframeDone: oldDone,
                candidates: old?.candidates ?? [],
                needsConfirm: Boolean(oldDone && !keep),
              });
            });
            // 分镜直接按剧本拆（v1.8.0 起无成片想象步）：记下拆分依据签名，
            // 之后改剧本/对白表/账本/资产名，界面提示分镜待重拆。
            patch({ shots, shotsScriptSig: storyboardBasisSig(proj), shotsDramaSig: dramaSigOf(proj) });
            const totalSec = shots.reduce((sum, x) => sum + x.duration, 0);
            showToast(flagged > 0
              ? `已按剧本拆分镜（${shots.length}镜·约${totalSec}秒），${flagged} 镜动作变了、已保存的分镜图待确认`
              : `已按剧本拆分镜，共 ${shots.length} 镜·约 ${totalSec} 秒`);
            return true;
          },
        });
      } else if (kind === "camera" || kind === "expression") {
        const total = proj.shots.length;
        const batchSize = 6;
        const batches = Math.max(1, Math.ceil(total / batchSize));
        await runSegmented({
          title: kind === "camera" ? "AI重写运镜" : "AI补神态+定格",
          stage: `分 ${batches} 批并行（每批最多 ${batchSize} 镜），哪批先好先落到分镜表`,
          jobs: Array.from({ length: batches }, (_, index) => {
            const from = index * batchSize + 1;
            const to = Math.min(total, (index + 1) * batchSize);
            return {
              label: `第${from}–${to}镜`,
              run: async () => {
                const data = await callPart({ index, count: batches, from, to });
                if (data.shots.length !== to - from + 1) {
                  throw new Error(`AI 返回 ${data.shots.length} 镜、这一批应是 ${to - from + 1} 镜，对不上`);
                }
                return data;
              },
              onDone: (data: AiResult) => {
                patchWith((p) => ({
                  shots: p.shots.map((sh, i) => {
                    if (i < from - 1 || i > to - 1) return sh;
                    const got = data.shots[i - (from - 1)];
                    if (!got) return sh;
                    return kind === "camera"
                      ? { ...sh, shotSize: got.shotSize || sh.shotSize, camera: got.camera || sh.camera }
                      : {
                          ...sh,
                          expression: got.expression?.trim() || sh.expression,
                          freezeMoment: got.freezeMoment?.trim() || sh.freezeMoment,
                          shotSize: got.shotSize || sh.shotSize,
                        };
                  }),
                }));
                return data.shots.map((got, i) => kind === "camera"
                  ? `镜${from + i} 运镜：${got.shotSize}，${got.camera}`
                  : `镜${from + i} 神态：${got.expression}｜定格：${got.freezeMoment}`);
              },
            };
          }),
          producedOf: (results) => `已更新 ${results.reduce((n, r) => n + (r?.shots.length ?? 0), 0)}/${total} 镜`,
          finalize: (results) => {
            const all = results.flatMap((r) => r.shots);
            if (kind === "expression"
              && !all.some((sh) => sh.expression?.trim() || sh.freezeMoment?.trim())) return false;
            showToast(kind === "camera"
              ? `运镜已按每镜动作重写（${total}镜），分镜步可逐镜改`
              : `神态+定格瞬间已补好（${total}镜），分镜步可逐镜改`);
            return true;
          },
        });
      } else if (kind === "extract") {
        let freshTotal = 0;
        const categories = ["角色", "场景", "道具"] as const;
        await runSegmented({
          title: "AI分析资产",
          stage: "角色/场景/道具三类并行分析，哪类先好先建卡",
          jobs: categories.map((cat, index) => ({
            label: `${cat}类资产`,
            run: () => callPart({ index, count: 3 }),
            onDone: (data: AiResult) => {
              // 只分析名词实体（v1.8.0）：方位词组/动作/情绪/天气/氛围等非名词
              // 在建卡前确定性过滤掉（海边→海滩等可独立成景的先规范化）；
              // 手动建的卡与已有卡不受影响。只补还没有的，已有卡和锁定图不动。
              const norm = (t: string) => t.replace(/[\s·・、,，:：/／()（）]/g, "");
              const nounEntities = filterAssetNounEntities(data.entities
                .filter((e) => e.category === cat && e.name.trim()));
              let added: string[] = [];
              patchWith((p) => {
                const extracted = nounEntities
                  .filter((e) => !p.assets.some((a) => a.kind === e.category
                    && (norm(a.name) === norm(e.name) || norm(a.name).includes(norm(e.name)) || norm(e.name).includes(norm(a.name)))));
                // 第1步已选的萌宠本身就是角色资产卡（已带锁定三视图）：提取到的
                // 角色数不超过已有角色卡数时，不再新增角色卡——AI 换个叫法提取
                // 的也是这几只萌宠，不能另建一张让用户重新生成。真多出新角色
                // （提取数 > 已有数）才补多出的那几张。
                const existingRoleCount = p.assets.filter((a) => a.kind === "角色").length;
                const extractedRoleCount = nounEntities.filter((e) => e.category === "角色").length;
                let roleBudget = Math.max(0, extractedRoleCount - existingRoleCount);
                // 对白短剧档：穿戴版角色三视图是独立身份资产，已有裸三视图也允许补一张穿戴版卡。
                const hasWornRole = p.assets.some((a) => a.kind === "角色" && /穿戴|职业装/.test(a.name));
                const fresh = extracted
                  .filter((e) => e.category !== "角色"
                    || (isDramaProfile(p) && !hasWornRole && /穿戴|职业装/.test(e.name))
                    || (roleBudget > 0 ? (roleBudget--, true) : false))
                  .map((e) => mkAsset({ kind: e.category as Asset["kind"], name: e.name.trim(), lockNote: (e.lockNote ?? "").trim() }));
                added = fresh.map((a) => a.name);
                freshTotal += fresh.length;
                return { assets: [...p.assets, ...fresh] };
              });
              return [
                `${cat}类分析完：识别到 ${nounEntities.length} 项${added.length > 0 ? `，新建卡 ${added.length} 张` : "，都已有卡不用补"}`,
                ...nounEntities.map((e) => `· [${e.category}] ${e.name}${added.includes(e.name.trim()) ? "（新建卡）" : ""}`),
              ];
            },
          })),
          producedOf: (results) => `已完成 ${results.filter(Boolean).length}/3 类 · 新建资产卡 ${freshTotal} 张`,
          finalize: () => {
            patchWith((p) => ({ extractSig: assetBasisSig(p) }));
            showToast(freshTotal > 0
              ? `AI 已依据剧本分析名词实体，新增 ${freshTotal} 张资产卡`
              : "AI 已依据剧本分析名词实体，资产卡已齐，没有要补的");
            return true;
          },
        });
      } else if (kind === "publish") {
        await runSegmented({
          title: "AI生成发布包",
          stage: "标题封面与正文标签两段并行，哪段先好先填",
          jobs: [
            {
              label: "第1段：标题/封面大字/置顶评论",
              run: () => callPart({ index: 0, count: 2 }),
              onDone: (data: AiResult) => {
                patchWith((p) => ({
                  publish: { ...p.publish, title: data.title, pinned: data.pinned, coverText: data.coverText },
                }));
                if (data.title.trim()) setProjectTitle(data.title.trim().slice(0, 60));
                return [`标题：${data.title}`, `封面大字：${data.coverText}`, `置顶评论：${data.pinned}`];
              },
            },
            {
              label: "第2段：正文/标签",
              run: () => callPart({ index: 1, count: 2 }),
              onDone: (data: AiResult) => {
                patchWith((p) => ({
                  publish: { ...p.publish, body: data.body, tags: data.tags },
                }));
                return [`正文：${data.body}`, `标签：${data.tags}`];
              },
            },
          ],
          producedOf: (results) => `已完成 ${results.filter(Boolean).length}/2 段`,
          finalize: (results) => {
            if (!results[0]?.title.trim() && !results[1]?.body.trim()) return false;
            showToast("发布包已生成，可直接改");
            return true;
          },
        });
      }
    } catch (e) {
      if (alive()) {
        showToast(genErrorZh(e, "这次生成"));
        setAiBusy(null);
      }
    }
  }, [proj, aiBusy, aiContext, patch, patchWith, showToast, recentSoloEngines,
    startGenTask, patchGenTask, genTaskOutput, genTaskItem, finishGenTask]);


  /* quick flow: entering a step with inputs ready, AI drafts it first.
   * 第2步例外：主题是用户自己打的，打字绝不自动触发生成——选题方向
   * 只在用户点按钮时才生成：自己想主题路线点「AI想象」出选题角度；没灵感路线点方向只选中，再点「AI帮我想」才出灵感卡，点卡即定主题不再二次生成。 */
  useEffect(() => {
    if (!proj || view !== "wizard" || !projectId || aiBusy) return;
    const key = (s: string) => `${projectId}:${s}`;
    // 第三步：剧本为空就自动生成一段完整故事；已有内容（含旧版详细剧本）不自动覆盖，
    // 重新生成走预览确认，按一段话新形态出。
    if (proj.step === 3 && (proj.topic.trim() || proj.idea.trim()) && !proj.script.trim() && !autoRanRef.current.has(key("script"))) {
      autoRanRef.current.add(key("script"));
      void aiGenerate("script", scriptBriefFor(proj));
    }
    // 第四步资产锁定：剧本之后直接定资产，依据剧本+主题/对白表/账本
    // 自动分析名词实体（角色/场景地点/道具物件）建卡（只补缺的，
    // 不依赖分镜）；依据没变过就不重复分析。
    if (proj.step === 4 && proj.script.trim() && proj.extractSig !== assetBasisSig(proj)
      && !autoRanRef.current.has(key(`extract:${assetBasisSig(proj)}`))) {
      autoRanRef.current.add(key(`extract:${assetBasisSig(proj)}`));
      void aiGenerate("extract", "结合剧本（+主题/对白表/账本），只分析能画成一张资产图的具体名词实体：全部角色、场景地点、道具物件，只提取还没有建卡的；窗边/桌边/沙发旁等方位词组与动作、情绪、天气、氛围一律不要");
    }
    // 第五步分镜拆解：直接按剧本拆（+对白表/账本/已锁定资产名）。
    if (proj.step === 5 && proj.script.trim() && proj.shots.length === 0 && !autoRanRef.current.has(key("board"))) {
      autoRanRef.current.add(key("board"));
      void aiGenerate("storyboard", storyboardBriefFor(proj));
    }
    if (proj.step === 8 && proj.shots.length > 0 && !proj.publish.title && !autoRanRef.current.has(key("publish"))) {
      autoRanRef.current.add(key("publish"));
      void aiGenerate("publish", "生成抖音发布包");
    }
  }, [proj, view, projectId, aiGenerate, aiBusy]);

  /* 资产步优先检查可复用旧资产：本地同名/近义匹配立刻能提示，
   * 再让 AI 按名字+故事上下文做语义匹配补充（同一事物不同叫法）。
   * 只提示、绝不自动套用；同一批资产+宇宙只查一次，AI 失败就只用本地匹配。 */
  useEffect(() => {
    if (!proj || view !== "wizard" || !projectId || proj.step !== 4) return;
    const needed = proj.assets.filter((a) => !a.imageId && a.name.trim());
    if (needed.length === 0 || universeAssets.length === 0) return;
    const sig = `${projectId}|${needed.map((a) => `${a.id}:${a.kind}:${a.name}`).join(",")}|${universeAssets.map((u) => u.key).join(",")}`;
    if (reuseCheckedRef.current.has(sig)) return;
    reuseCheckedRef.current.add(sig);
    let cancelled = false;
    setReuseChecking(true);
    const taskId = startGenTask({
      title: "AI检查可复用资产",
      stage: `正在比对 ${needed.length} 项待定资产与宇宙库 ${universeAssets.length} 件锁定资产`,
      items: ["语义匹配"],
    });
    genTaskItem(taskId, 0, { status: "running", startedAt: Date.now() });
    void (async () => {
      try {
        const { matches } = await api.matchReusableAssets({
          needed: needed.slice(0, 30).map((a) => ({
            id: a.id,
            kind: a.kind,
            name: a.name.trim(),
            context: [
              proj.topic && `选题：${proj.topic}`,
              proj.script.trim() && `剧本：${proj.script.trim().slice(0, 300)}`,
              isDialogueProfile(proj) && proj.dialogueLines.length > 0 && `对白表：${proj.dialogueLines.map((d) => `${d.speaker}「${d.line}」`).join("；").slice(0, 300)}`,
            ].filter(Boolean).join("；").slice(0, 600),
          })),
          candidates: universeAssets.slice(0, 120).map((u) => ({
            key: u.key, kind: u.kind, name: u.name, projectTitle: u.projectTitle,
          })),
        });
        genTaskItem(taskId, 0, { status: "done", finishedAt: Date.now() });
        genTaskOutput(taskId, matches.length > 0
          ? [`找到 ${matches.length} 个可复用候选，已提示在对应资产卡上（选「复用这个」确认才复制，不会自动套用）`]
          : ["没有找到可复用的旧资产，这些资产生成新的或自己上传即可"],
          `可复用候选 ${matches.length} 个`);
        finishGenTask(taskId, true);
        if (cancelled || matches.length === 0) return;
        setAiReuseMatches((prev) => {
          const next = { ...prev };
          for (const m of matches) {
            next[m.assetId] = [...(next[m.assetId] ?? []).filter((x) => x.key !== m.candidateKey),
              { key: m.candidateKey, score: m.score, reason: m.reason }];
          }
          return next;
        });
      } catch (e) {
        // AI 匹配失败不挡流程：本地同名/近义匹配照样提示，宇宙库也能手动挑。
        const error = genErrorZh(e, "可复用资产检查");
        genTaskItem(taskId, 0, { status: "error", finishedAt: Date.now(), error });
        genTaskOutput(taskId, [`${error}不挡流程：本地同名匹配照样提示，也可以点资产卡上的「从宇宙库选」手动挑。`]);
        finishGenTask(taskId, false, `${error}不挡流程，本地匹配与手动选图照常可用。`, null);
        patchGenTask(taskId, { stage: "检查失败，不挡流程" });
      } finally {
        if (!cancelled) setReuseChecking(false);
      }
    })();
    return () => { cancelled = true; };
  }, [proj, view, projectId, universeAssets, startGenTask, patchGenTask, genTaskOutput, genTaskItem, finishGenTask]);

  /* ---------- image generation ---------- */
  useEffect(() => {
    if (genBusyKeys.size === 0) { setGenElapsed(0); return; }
    const t = setInterval(() => setGenElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [genBusyKeys]);

  const refTypeOf = (a: Asset) => (a.kind === "角色" ? "角色三视图参考" : a.kind === "场景" ? "场景参考" : "道具参考");

  const describeIfNeeded = useCallback(async (img: Img, refType: string): Promise<string> => {
    if (img.description?.trim()) return img.description;
    try {
      const dataBase64 = await urlToJpegBase64(img.url);
      const { description } = await api.describeReference({ imageId: img.id, dataBase64, mimeType: "image/jpeg", refType });
      setLocalImages((m) => ({ ...m, [img.id]: { ...img, description } }));
      return description;
    } catch {
      return "";
    }
  }, []);

  const buildRefPayload = useCallback(async (refs: Array<{ img: Img; refType: string; note: string }>) => {
    const payload = [];
    for (const r of refs.slice(0, 12)) {
      // 空间内原生生图带不了参考图像素，识图描述是唯一参考通道，只带这一份。
      const description = await describeIfNeeded(r.img, r.refType);
      payload.push({
        imageId: r.img.id,
        filename: r.img.filename,
        refType: r.refType,
        note: r.note,
        description,
      });
    }
    return payload;
  }, [describeIfNeeded]);

  const markGen = useCallback((key: string, on: boolean) => {
    setGenBusyKeys((prev) => { const n = new Set(prev); if (on) n.add(key); else n.delete(key); return n; });
  }, []);

  /** Generate 2 asset candidates (no auto-compare; user picks).
   *  Different keys may generate in parallel (batch); same key never twice.
   *  Keyframes and the cover are NOT generated here — they go through the
   *  side-chat handoff so the locked asset pixels are really referenced.
   *  v1.9.0 逐张返回：两张候选各发一个请求，哪张先生成好哪张先显示
   *  在资产卡与生成面板里，不等两张全齐；每张有自己的排队/生成中/
   *  完成/失败状态与已用时。 */
  const generate2 = useCallback(async (opts: {
    key: string;
    purpose: Purpose;
    prompt: string;
    /** 剧本故事上下文（资产生图必带，见 assetStoryContext）。 */
    storyContext?: string;
    scene?: string;
    camera?: string;
    refs: Array<{ img: Img; refType: string; note: string }>;
    quiet?: boolean;
    /** 面板标题（如资产名）；批量生成时 taskId 是排队时已登记的任务。 */
    label?: string;
    taskId?: string;
    onCandidates: (ids: number[]) => void;
  }): Promise<number> => {
    if (genBusyKeys.has(opts.key)) { if (!opts.quiet) showToast("这一项正在生成"); return 0; }
    markGen(opts.key, true);
    const title = `生图「${opts.label || "资产"}」`;
    const taskId = opts.taskId ?? startGenTask({
      title, stage: "正在准备提示词与参考图",
      items: ["候选图1", "候选图2"],
      stallWarnSec: 75, stallRetrySec: 150,
    });
    if (opts.taskId) {
      patchGenTask(taskId, {
        status: "running", stage: "正在准备提示词与参考图",
        startedAt: Date.now(), lastOutputAt: Date.now(), collapsed: false,
      });
    }
    setSlotsByKey((m) => ({ ...m, [opts.key]: [{ status: "loading", image: null, error: null }, { status: "loading", image: null, error: null }] }));
    let okCount = 0;
    try {
      const needDescribe = opts.refs.some((r) => !r.img.description?.trim());
      if (needDescribe) {
        genTaskOutput(taskId, ["正在读参考图（AI 识图，把三视图特征转成生图能用的描述）…"], "", "AI 识图中");
      }
      const references = await buildRefPayload(opts.refs);
      const drama = isDramaProfile(proj);
      const solo = isSoloLifeProfile(proj);
      const input: Parameters<typeof api.runGenerate>[0] = {
        style: drama ? DRAMA_ASSET_STYLE : solo ? SOLO_ASSET_STYLE : ASSET_STYLE,
        prompt: opts.prompt,
        storyContext: opts.storyContext ?? "",
        negative: drama ? DRAMA_ASSET_NEGATIVE : solo ? SOLO_NEGATIVE : ASSET_NEGATIVE,
        camera: opts.camera ?? "",
        scene: opts.scene ?? "",
        references,
        count: 2,
        purpose: opts.purpose,
        denoise: 0.35,
        formatProfile: proj?.formatProfile ?? "classic",
        orientation: drama || solo
          ? (opts.purpose === "asset-prop" ? "square" : proj?.aspectRatio === "16:9" ? "landscape" : "portrait")
          : "portrait",
      };
      lastGenInputRef.current[opts.key] = input;
      patchGenTask(taskId, { stage: "两张候选并行生成，哪张先好先显示" });
      const runCandidate = async (variation: number): Promise<void> => {
        genTaskItem(taskId, variation, { status: "running", startedAt: Date.now(), finishedAt: null, error: "" });
        try {
          const { slot } = await api.retrySlot({ ...input, variation });
          if (slot.ok && slot.image) {
            okCount++;
            setSlotsByKey((m) => ({
              ...m,
              [opts.key]: (m[opts.key] ?? []).map((sl, i) => (i === variation
                ? { status: "ok" as const, image: slot.image, error: null } : sl)),
            }));
            setLocalImages((m) => ({ ...m, [slot.image!.id]: slot.image! }));
            opts.onCandidates([slot.image.id]);
            genTaskItem(taskId, variation, { status: "done", finishedAt: Date.now() });
            genTaskOutput(taskId,
              [`候选图${variation + 1}已生成，显示在资产卡上，选1张锁定`],
              `已生成 ${okCount}/2 张`);
          } else {
            const error = genErrorZh(new Error(slot.error ?? ""), `候选图${variation + 1}`);
            setSlotsByKey((m) => ({
              ...m,
              [opts.key]: (m[opts.key] ?? []).map((sl, i) => (i === variation
                ? { status: "fail" as const, image: null, error } : sl)),
            }));
            genTaskItem(taskId, variation, { status: "error", finishedAt: Date.now(), error });
            genTaskOutput(taskId, [`候选图${variation + 1}失败：${error}`], `已生成 ${okCount}/2 张`);
          }
        } catch (e) {
          const error = genErrorZh(e, `候选图${variation + 1}`);
          setSlotsByKey((m) => ({
            ...m,
            [opts.key]: (m[opts.key] ?? []).map((sl, i) => (i === variation
              ? { status: "fail" as const, image: null, error } : sl)),
          }));
          genTaskItem(taskId, variation, { status: "error", finishedAt: Date.now(), error });
          genTaskOutput(taskId, [`候选图${variation + 1}失败：${error}`], `已生成 ${okCount}/2 张`);
        }
      };
      await Promise.all([runCandidate(0), runCandidate(1)]);
      void invalidate();
      if (okCount > 0) {
        finishGenTask(taskId, true);
        if (!opts.quiet) {
          showToast(okCount === 2 ? "已生成2张，选1张锁定" : `生成完成 ${okCount}/2，失败的可单独重试`);
        }
      } else {
        finishGenTask(taskId, false,
          "两张候选都没生成出来。点重试重新生成，已有内容不会丢。",
          () => { void generate2(opts); }, "重新生成2张");
        if (!opts.quiet) showToast("两张都没生成出来，看生成面板点重试");
      }
      return okCount;
    } catch (e) {
      const error = genErrorZh(e, title);
      setSlotsByKey((m) => ({ ...m, [opts.key]: [{ status: "fail", image: null, error }, { status: "fail", image: null, error }] }));
      finishGenTask(taskId, false, error, () => { void generate2(opts); }, "重新生成2张");
      if (!opts.quiet) showToast(error);
      return 0;
    } finally {
      markGen(opts.key, false);
    }
  }, [genBusyKeys, markGen, buildRefPayload, invalidate, showToast, proj,
    startGenTask, patchGenTask, genTaskOutput, genTaskItem, finishGenTask]);

  const retrySlot = useCallback(async (key: string, variation: number, onCandidates: (ids: number[]) => void) => {
    const input = lastGenInputRef.current[key];
    if (!input || genBusyKeys.has(key)) return;
    markGen(key, true);
    const taskId = startGenTask({
      title: `重试生成候选图${variation + 1}`,
      stage: "正在生成这一张",
      items: [`候选图${variation + 1}`],
      stallWarnSec: 75, stallRetrySec: 150,
    });
    genTaskItem(taskId, 0, { status: "running", startedAt: Date.now() });
    setSlotsByKey((m) => ({ ...m, [key]: (m[key] ?? []).map((s, i) => (i === variation ? { status: "loading" as const, image: null, error: null } : s)) }));
    try {
      const { slot } = await api.retrySlot({ ...input, variation });
      const error = slot.ok ? "" : genErrorZh(new Error(slot.error ?? ""), `候选图${variation + 1}`);
      setSlotsByKey((m) => ({
        ...m,
        [key]: (m[key] ?? []).map((s, i) => (i === variation
          ? slot.ok && slot.image
            ? { status: "ok" as const, image: slot.image, error: null }
            : { status: "fail" as const, image: null, error }
          : s)),
      }));
      if (slot.ok && slot.image) {
        setLocalImages((m) => ({ ...m, [slot.image!.id]: slot.image! }));
        onCandidates([slot.image.id]);
        void invalidate();
        genTaskItem(taskId, 0, { status: "done", finishedAt: Date.now() });
        genTaskOutput(taskId, [`候选图${variation + 1}已生成，显示在资产卡上`], "已生成 1/1 张");
        finishGenTask(taskId, true);
      } else {
        genTaskItem(taskId, 0, { status: "error", finishedAt: Date.now(), error });
        finishGenTask(taskId, false, error,
          () => { void retrySlot(key, variation, onCandidates); }, "再重试这一张");
      }
    } catch (e) {
      const error = genErrorZh(e, `候选图${variation + 1}重试`);
      genTaskItem(taskId, 0, { status: "error", finishedAt: Date.now(), error });
      finishGenTask(taskId, false, error,
        () => { void retrySlot(key, variation, onCandidates); }, "再重试这一张");
      showToast(error);
    } finally {
      markGen(key, false);
    }
  }, [genBusyKeys, markGen, invalidate, showToast,
    startGenTask, genTaskOutput, genTaskItem, finishGenTask]);


  /* ---------- uploads ---------- */
  const pickFile = (target: NonNullable<typeof fileTargetRef.current>, multiple = false) => {
    fileTargetRef.current = target;
    const input = fileInputRef.current;
    if (input) {
      input.multiple = multiple;
      input.accept = target.kind === "video" ? "video/*" : target.kind === "importProject" ? "application/json,.json" : "image/*";
      input.click();
    }
  };

  // 上传只存图，不识图。空间内生成带不了参考像素时，describeIfNeeded
  // 才在生成当下临时识图兜底；第一步三视图不再自动生成锁定描述。
  const uploadImage = useCallback(async (file: File, refType: string, note: string): Promise<{ image: Img }> => {
    const { dataBase64, width, height } = await fileToJpeg(file);
    const { image } = await api.uploadReference({ dataBase64, mimeType: "image/jpeg", filename: file.name, width, height, refType, note });
    setLocalImages((m) => ({ ...m, [image.id]: image }));
    return { image };
  }, []);

  const onFiles = async (files: FileList | null) => {
    const target = fileTargetRef.current;
    if (!files || files.length === 0 || !target) return;
    if (!proj && target.kind !== "importProject") return;
    const list = Array.from(files);
    setUploading(target.kind);
    try {
      if (target.kind === "pets") {
        const newAssets: Asset[] = [];
        for (const file of list) {
          const { image } = await uploadImage(file, "角色三视图参考", "");
          newAssets.push(mkAsset({ kind: "角色", imageId: image.id }));
        }
        patch({ assets: [...proj!.assets, ...newAssets] });
        showToast(list.length > 1 ? `已添加 ${list.length} 只萌宠，各自一张三视图建卡` : "萌宠三视图参考图已添加");
      } else if (target.kind === "asset" && target.id) {
        const asset = proj!.assets.find((a) => a.id === target.id);
        if (!asset) return;
        const { image } = await uploadImage(list[0]!, refTypeOf(asset), asset.name);
        patch({
          assets: proj!.assets.map((a) => a.id === asset.id ? { ...a, imageId: image.id, reusedFrom: null } : a),
        });
        collapseAssetCandidates(asset.id);
        showToast(asset.kind === "角色" ? "三视图参考图已更新，进图片库" : "已锁定这张图，进图片库");
      } else if (target.kind === "cover") {
        const uploaded: Img[] = [];
        for (const file of list.slice(0, 2)) {
          const { image } = await uploadImage(file, "封面", "封面回填");
          uploaded.push(image);
        }
        patch({
          coverCandidates: [...new Set([...uploaded.map((i) => i.id), ...proj!.coverCandidates])],
          coverImageId: proj!.coverImageId ?? uploaded[0]?.id ?? null,
        });
        showToast(uploaded.length > 1 ? "已回填2张封面，选1张设为封面" : "封面已回填，可设为封面");
      } else if (target.kind === "video" && target.group) {
        const file = list[0]!;
        if (file.size > 45 * 1024 * 1024) { showToast("视频超过约45MB，先压缩再上传"); return; }
        const dataBase64 = await blobToBase64(file);
        const { image } = await api.uploadVideo({ dataBase64, mimeType: file.type || "video/mp4", filename: file.name, note: `第${target.group}组成片` });
        setLocalImages((m) => ({ ...m, [image.id]: image }));
        patch({
          groupVideos: { ...proj!.groupVideos, [String(target.group)]: image.id },
          groupStatus: { ...proj!.groupStatus, [String(target.group)]: "已生成" },
        });
        showToast(`第${target.group}组成片已回填归档`);
      } else if (target.kind === "importProject") {
        const text = await list[0]!.text();
        const parsed = JSON.parse(text) as { title?: string; project?: unknown };
        const p = normalizeProject(parsed.project ?? parsed);
        const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : "导入的萌宠视频";
        const { id } = await api.createProject({ title, template: "pet", status: "制作中", dataJson: JSON.stringify(p) });
        void invalidate();
        openProject(id, title, JSON.stringify(p));
        showToast("项目导入成功");
      }
      void invalidate();
    } catch (e) {
      showToast(e instanceof Error ? e.message : "上传失败");
    } finally {
      setUploading(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  /* ---------- asset / shot helpers ---------- */
  const updateAsset = (id: string, partial: Partial<Asset>) => {
    if (!proj) return;
    patch({ assets: proj.assets.map((a) => (a.id === id ? { ...a, ...partial } : a)) });
  };
  const updateShot = (id: string, partial: Partial<Shot>) => {
    if (!proj) return;
    patch({
      shots: proj.shots.map((s, i) => {
        if (s.id !== id) return s;
        const next = { ...s, ...partial };
        // 分镜是唯一数据源：改了画面相关字段，已保存的分镜图就可能对不上，
        // 标待确认；已复制的提示词/任务包靠签名比对自动标过期（见 promptSigs）。
        const visualChanged = (["action", "freezeMoment", "expression", "shotSize", "scene"] as const)
          .some((k) => partial[k] !== undefined && partial[k] !== s[k]);
        if (visualChanged && shotDoneAt(s, i)) next.needsConfirm = true;
        return next;
      }),
    });
  };

  /** 把一件宇宙资产的锁定图真复制一份进本项目（空间里新建图片记录，
   *  不是引用源图，源项目删除不影响本项目）。原图字节整份复制不重压缩，
   *  过大或格式不支持才转 JPEG。 */
  const copyUniverseImage = async (uni: UniverseAsset): Promise<Img> => {
    const res = await fetch(uni.img.url);
    if (!res.ok) throw new Error("读取源资产图失败");
    const blob = await res.blob();
    const refType = uni.kind === "角色" ? "角色三视图参考" : uni.kind === "场景" ? "场景参考" : "道具参考";
    const note = `复用自 p${uni.projectId} ${uni.code}「${uni.name}」`;
    let image: Img;
    if (blob.size <= 11_000_000 && (blob.type.includes("png") || blob.type.includes("jpeg") || blob.type.includes("jpg"))) {
      const dataBase64 = await blobToBase64(blob);
      const dims = uni.img.width && uni.img.height
        ? { width: uni.img.width, height: uni.img.height }
        : await new Promise<{ width: number; height: number }>((resolve) => {
            const url = URL.createObjectURL(blob);
            const im = new Image();
            im.onload = () => { URL.revokeObjectURL(url); resolve({ width: im.naturalWidth || 1024, height: im.naturalHeight || 1024 }); };
            im.onerror = () => { URL.revokeObjectURL(url); resolve({ width: 1024, height: 1024 }); };
            im.src = url;
          });
      ({ image } = await api.uploadReference({
        dataBase64,
        mimeType: blob.type || uni.img.mimeType || "image/png",
        filename: uni.img.filename,
        width: dims.width,
        height: dims.height,
        refType,
        note,
      }));
    } else {
      const file = new File([blob], uni.img.filename, { type: blob.type || "image/jpeg" });
      const { dataBase64, width, height } = await fileToJpeg(file, 2048);
      ({ image } = await api.uploadReference({
        dataBase64, mimeType: "image/jpeg", filename: uni.img.filename, width, height,
        refType,
        note,
      }));
    }
    setLocalImages((m) => ({ ...m, [image.id]: image }));
    return image;
  };

  interface ReusePlan { target: Asset; code: string; name: string; path: string }

  /** 把已复制的图片填入目标资产卡锁定并记录来源（reusedFrom）。
   *  从宇宙库选了不同类型的图时，本卡类型随图改（保存目录随之变）。 */
  const applyReuseToAssets = (assets: Asset[], uni: UniverseAsset, image: Img, plan: ReusePlan): Asset[] => {
    // 本项目内已选三视图作源时，来源沿用它原本的记录（从宇宙库选的
    // 仍记源项目，自己上传的仍为 null），不把本项目记成自己的来源。
    const reusedFrom: ReuseSource | null = uni.key.startsWith("self:") ? (uni.reusedFrom ?? null) : {
      projectId: uni.projectId,
      projectTitle: uni.projectTitle,
      code: uni.code,
      name: uni.name,
      kind: uni.kind,
      sourcePath: uni.sourcePath,
      sourceImageId: uni.imageId,
    };
    return assets.map((a) => (a.id === plan.target.id
      ? { ...a, kind: uni.kind, name: plan.name, imageId: image.id, reusedFrom }
      : a));
  };

  /** 复用落位后统一收尾：更新项目、标脏、尽快持久化、刷新图片库。
   *  新锁定的复用图还没存入助手电脑，保存按钮待存数随之增加。 */
  const commitReusedAssets = (assets: Asset[]) => {
    setProj((p) => {
      if (!p) return p;
      const next = { ...p, assets };
      snapshotRef.current = { ...snapshotRef.current, proj: next };
      return next;
    });
    setSaveState("dirty");
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => void persist(), 300);
    void invalidate();
  };

  /** 确认复用一件宇宙资产到某张资产卡：自动匹配提示的「复用这个」，
   *  或卡上「从宇宙库选」手动挑的一件，都走这里。必须用户在确认框
   *  点确认才复制锁定；本卡已有锁定图时先说明会替换。保存到助手
   *  电脑时助手按源路径→本项目目标路径把文件复制进本项目目录。 */
  const askReuseAsset = (target: Asset, uni: UniverseAsset) => {
    if (!proj || reuseBusyKey) return;
    const idx = proj.assets.findIndex((a) => a.id === target.id);
    const code = assetCode(target, idx);
    const name = target.name.trim() ? target.name : uni.name;
    const plan: ReusePlan = {
      target, code, name,
      path: projectDir(projectId) + assetRelativePath(uni.kind, code, name),
    };
    const replacing = target.imageId !== null;
    const kindChange = uni.kind !== target.kind;
    const doReuse = async () => {
      setReuseBusyKey(uni.key);
      try {
        const image = await copyUniverseImage(uni);
        commitReusedAssets(applyReuseToAssets(snapshotRef.current.proj?.assets ?? proj.assets, uni, image, plan));
        collapseAssetCandidates(plan.target.id);
        setUniverseForAssetId(null);
        setUniversePickedKey(null);
        showToast(`已复用并复制锁定 ${plan.code}「${plan.name}」${replacing ? "（替换后算待存）" : "（待存+1）"}；到页面最后点「准备并交给助手保存」，助手会把文件复制到 ${plan.path}`);
      } catch (e) {
        showToast(e instanceof Error ? `复用失败：${e.message}，再试一次或生成新的` : "复用失败，再试一次或生成新的");
      } finally {
        setReuseBusyKey(null);
      }
    };
    const isSelf = uni.key.startsWith("self:");
    setConfirm({
      text: isSelf
        ? `「${uni.name}」第1步已经选好三视图了（${uni.code}），直接把同一张三视图复制填入 ${plan.code}「${plan.name}」资产卡锁定，不用重新生成。${replacing ? "本卡已有锁定图，确认后会被这张替换，替换后算待存、要重新保存到助手电脑。" : ""}`
        : `复用《${uni.projectTitle}》（p${uni.projectId}）的 ${uni.code} [${uni.kind}]「${uni.name}」到本项目 ${plan.code}「${plan.name}」资产卡？${replacing ? "本卡已有锁定图，确认后会被这张替换，替换后算待存、要重新保存到助手电脑。" : ""}${kindChange ? `这张是${uni.kind}图、和本卡现在的${target.kind}类型不同，填入后本卡类型会改成${uni.kind}。` : ""}确认后把这张锁定图复制一份填入本卡并锁定。保存到助手电脑时按 ${uni.sourcePath} → ${plan.path} 复制成独立副本，不是引用，源项目以后删除不影响本项目。`,
      confirmLabel: replacing ? "确认替换并复制" : "确认复用并复制",
      action: () => void doReuse(),
    });
  };

  /** 从某张资产卡打开萌宠宇宙库手动选图：默认只显示与本卡同类型的
   *  旧项目锁定资产，可切换全部/搜索；选一件确认后填入本卡。 */
  const openUniverseLibrary = (asset: Asset) => {
    expandAssetCandidates(asset.id);
    setUniverseForAssetId(asset.id);
    setUniverseFilter(asset.kind);
    setUniverseSearch("");
    setUniversePickedKey(null);
  };

  /** 第1步从宇宙库选萌宠：勾选的每只角色三视图真复制一份建萌宠卡，
   *  名字带入、记录来源（源项目/原编号/原路径）。这张卡本身就是后续
   *  资产步的角色资产卡，已带锁定三视图，不用重新生成。 */
  const addPetsFromUniverse = async (picked: UniverseAsset[]) => {
    if (!proj || petUniverseBusy || picked.length === 0) return;
    setPetUniverseBusy(true);
    const added: Asset[] = [];
    let failed = 0;
    for (const uni of picked) {
      try {
        const image = await copyUniverseImage(uni);
        added.push(mkAsset({
          kind: "角色",
          name: uni.name,
          imageId: image.id,
          reusedFrom: {
            projectId: uni.projectId,
            projectTitle: uni.projectTitle,
            code: uni.code,
            name: uni.name,
            kind: "角色",
            sourcePath: uni.sourcePath,
            sourceImageId: uni.imageId,
          },
        }));
      } catch {
        failed++;
      }
    }
    setPetUniverseBusy(false);
    if (added.length > 0) {
      commitReusedAssets([...(snapshotRef.current.proj?.assets ?? proj.assets), ...added]);
      setPetUniverseOpen(false);
      setPetUniversePicked([]);
      showToast(failed > 0
        ? `已从宇宙库添加 ${added.length} 只萌宠，${failed} 只复制失败可再试`
        : `已从宇宙库添加 ${added.length} 只萌宠，三视图已复制进来，资产步直接用同一张不用重新生成`);
    } else {
      showToast("从宇宙库复制失败，再试一次或自己上传三视图");
    }
  };

  /** 用户对某卡的可复用提示说「不用，生成新的」：记下不再提示这些候选。 */
  const dismissReuseFor = (asset: Asset, matches: ReuseMatch[]) => {
    updateAsset(asset.id, {
      reuseDismissed: [...new Set([...(asset.reuseDismissed ?? []), ...matches.map((m) => m.uni.key)])],
    });
    showToast("好，这项生成新的；以后想复用可点这张卡上的「从宇宙库选」手动选图");
  };

  const lockedRefsForShot = useCallback((shot: Shot): Array<{ img: Img; refType: string; note: string; label: string; code: string; path: string }> => {
    if (!proj) return [];
    const refs: Array<{ img: Img; refType: string; note: string; label: string; code: string; path: string }> = [];
    // 只列本镜实际用到的资产：按定格瞬间+动作+场景文本过滤，
    // 未用到的道具/场景不列不读，避免漏进画面干扰生图。
    const shotText = `${shot.freezeMoment} ${shot.action} ${shot.scene}`;
    const roleAssets = proj.assets.map((a, ai) => ({ a, ai })).filter(({ a }) => a.kind === "角色" && a.imageId);
    const mentionedRoles = roleAssets.filter(({ a }) => a.name
      && (assetMentionedIn(a.name, shotText) || (shot.speaker.trim() && assetMentionedIn(a.name, shot.speaker))));
    // 插入镜无角色（v1.6.0 P0 修复）：shotType=插入或明确无角色/空镜的
    // 纯食物/道具插入不得带入角色资产（旧逻辑没提到角色名就默认带全部
    // 角色，食物特写会被硬塞一只猫）。只有本镜确有主角（提到角色名/
    // 说话人是它）才带角色；非插入镜的经典单主角长镜保留全角色兜底，
    // 职业/单人生活档非插入镜也只带提到的角色。
    const pureInsert = (shot.shotType === "插入" || /无角色|空镜|纯插入/.test(`${shot.shotType} ${shotText}`))
      && mentionedRoles.length === 0;
    const rolesToBring = pureInsert ? []
      : mentionedRoles.length > 0 ? mentionedRoles
      : isDialogueProfile(proj) ? []
      : roleAssets;
    rolesToBring.forEach(({ a, ai }) => {
      const code = assetCode(a, ai);
      const img = imgOf(a.imageId);
      if (img) refs.push({
        img, refType: "角色三视图参考",
        note: `${a.name || "萌宠"}三视图合图（同一只萌宠的正面/侧面/背面多个角度），形象严格照此图`,
        label: `${a.name || "萌宠"}·三视图`, code,
        path: `${projectDir(projectId)}assets/characters/${code}-character-threeview.${extOfImg(img)}`,
      });
    });
    const scenes = proj.assets.map((a, ai) => ({ a, ai })).filter(({ a }) => a.kind === "场景" && a.imageId);
    const matched = scenes.filter(({ a }) => a.name && shot.scene && (shot.scene.includes(a.name) || a.name.includes(shot.scene)));
    for (const { a, ai } of matched.length > 0 ? matched : scenes.length === 1 ? scenes : []) {
      const img = imgOf(a.imageId);
      const code = assetCode(a, ai);
      if (img) refs.push({
        img, refType: "场景参考", note: `${a.name}，场景布局严格照此图`, label: `场景·${a.name}`, code,
        path: `${projectDir(projectId)}assets/scenes/${code}-scene-${slugAscii(a.name) || "scene"}.${extOfImg(img)}`,
      });
    }
    proj.assets.forEach((a, ai) => {
      if (a.kind !== "道具" || !a.imageId) return;
      if (!a.name || !assetMentionedIn(a.name, shotText)) return;
      const img = imgOf(a.imageId);
      const code = assetCode(a, ai);
      if (img) refs.push({
        img, refType: "道具参考", note: `${a.name}，道具严格照此图`, label: `道具·${a.name}`, code,
        path: `${projectDir(projectId)}assets/props/${code}-prop-${slugAscii(a.name) || "prop"}.${extOfImg(img)}`,
      });
    });
    return refs;
  }, [proj, imgOf, projectId]);

  /* 新建资产/镜头自动分配稳定编号（A01…/K01…），落盘命名全程一致 */
  useEffect(() => {
    if (!proj) return;
    const nextCode = (codes: Array<string | undefined>, prefix: string) => {
      let max = 0;
      for (const c of codes) {
        const n = c?.startsWith(prefix) ? Number(c.slice(1)) : NaN;
        if (Number.isFinite(n)) max = Math.max(max, n);
      }
      return () => `${prefix}${String(++max).padStart(2, "0")}`;
    };
    if (proj.assets.some((a) => !a.code) || proj.shots.some((s) => !s.code)) {
      const nextA = nextCode(proj.assets.map((a) => a.code), "A");
      const nextK = nextCode(proj.shots.map((s) => s.code), "K");
      patch({
        assets: proj.assets.map((a) => (a.code ? a : { ...a, code: nextA() })),
        shots: proj.shots.map((s) => (s.code ? s : { ...s, code: nextK() })),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proj?.assets, proj?.shots]);

  const assetEntries = useCallback((): MaterialEntry[] => {
    if (!proj) return [];
    const entries: MaterialEntry[] = [];
    proj.assets.forEach((a, ai) => {
      const code = assetCode(a, ai);
      const img = imgOf(a.imageId);
      if (!img) return;
      const relativePath = assetRelativePath(a.kind, code, a.name);
      entries.push({
        code, name: a.name, kind: a.kind, note: "", img, relativePath,
        fullPath: projectDir(projectId) + relativePath,
        reusedFrom: a.reusedFrom ?? null,
      });
    });
    return entries;
  }, [proj, imgOf, projectId]);

  const keyframeEntries = useCallback((): MaterialEntry[] => {
    if (!proj) return [];
    const entries: MaterialEntry[] = [];
    proj.shots.forEach((s, i) => {
      const img = imgOf(s.keyframeImageId);
      if (!img) return;
      const code = shotCode(s, i);
      const relativePath = `keyframes/${code}-shot${String(i + 1).padStart(2, "0")}.${extOfImg(img)}`;
      entries.push({ code, name: `镜${i + 1}`, kind: "分镜图", note: s.action, img, relativePath, fullPath: projectDir(projectId) + relativePath });
    });
    const cover = imgOf(proj.coverImageId);
    if (cover) {
      const relativePath = `cover/cover.${extOfImg(cover)}`;
      entries.push({ code: "COVER", name: "封面", kind: "封面", note: "", img: cover, relativePath, fullPath: projectDir(projectId) + relativePath });
    }
    return entries;
  }, [proj, imgOf, projectId]);

  const keyframePathOf = useCallback((shot: Shot, index: number): string => {
    const img = imgOf(shot.keyframeImageId);
    const ext = img ? extOfImg(img) : "png";
    return `${projectDir(projectId)}keyframes/${shotCode(shot, index)}-shot${String(index + 1).padStart(2, "0")}.${ext}`;
  }, [imgOf, projectId]);

  const buildManifest = useCallback(() => {
    const strip = (e: MaterialEntry) => ({
      code: e.code, name: e.name, kind: e.kind, note: e.note, imageId: e.img.id,
      relativePath: e.relativePath, fullPath: e.fullPath,
      reusedFrom: e.reusedFrom ?? null,
      copyFrom: e.reusedFrom ? e.reusedFrom.sourcePath : null,
    });
    const assets = assetEntries();
    const keyframes = keyframeEntries();
    // 分镜图由助手直接保存到助手电脑目录，空间里通常没有图；清单按每镜
    // 列出目标路径与是否已保存（以 keyframes/ 自动检测为准），旧版回填的图才带 imageId。
    const keyframeList = (proj?.shots ?? []).map((shot, i) => {
      const code = shotCode(shot, i);
      const relativePath = `keyframes/${code}-shot${String(i + 1).padStart(2, "0")}.png`;
      return {
        code, name: `镜${i + 1}`, kind: "分镜图", note: [shot.freezeMoment.trim() ? `定格瞬间：${shot.freezeMoment.trim()}` : shot.action, shot.expression.trim() ? `神态：${shot.expression.trim()}` : ""].filter(Boolean).join("；"),
        imageId: shot.keyframeImageId, saved: shotDoneAt(shot, i),
        relativePath, fullPath: projectDir(projectId) + relativePath,
      };
    });
    const coverEntry = keyframes.find((e) => e.code === "COVER");
    const groups = groupShots(proj?.shots ?? [], proj?.formatProfile);
    const videoList = groups.map((g) => {
      const imageId = proj?.groupVideos[String(g.group)] ?? null;
      const relativePath = `videos/group${String(g.group).padStart(2, "0")}.mp4`;
      return { group: g.group, imageId, saved: Boolean(imageId), relativePath, fullPath: projectDir(projectId) + relativePath };
    });
    const manifestJson = JSON.stringify({
      project: { id: projectId, shortId: `p${projectId ?? 0}`, title: projectTitle, directory: projectDir(projectId) },
      generatedAt: new Date().toISOString(),
      assets: assets.map(strip),
      keyframes: keyframeList,
      cover: coverEntry ? strip(coverEntry) : null,
      videos: videoList,
    }, null, 2);
    const manifestText = [
      `《${projectTitle}》素材清单`,
      `项目目录：${projectDir(projectId)}`,
      "",
      "资产锁定图：",
      ...assets.map((e) => e.reusedFrom
        ? `${e.code} [${e.kind}] ${e.name || "未命名"} → ${e.fullPath}\n    复用自《${e.reusedFrom.projectTitle}》（p${e.reusedFrom.projectId}）${e.reusedFrom.code}「${e.reusedFrom.name}」，复制：${e.reusedFrom.sourcePath} → ${e.fullPath}（独立副本，不是引用）`
        : `${e.code} [${e.kind}] ${e.name || "未命名"} → ${e.fullPath}`),
      "",
      "分镜图（助手选定后直接保存到下面路径，不上传回工作台）：",
      ...keyframeList.map((e) => `${e.code} ${e.name} → ${e.fullPath}（${e.saved ? "已保存" : "待生成"}）${e.note ? `\n    画面：${e.note}` : ""}`),
      "",
      coverEntry
        ? `COVER 封面 → ${coverEntry.fullPath}`
        : `COVER 封面 → ${projectDir(projectId)}cover/cover.png（未选定）`,
      "",
      "每组成片视频（回传工作台后纳入整包）：",
      ...(videoList.length > 0
        ? videoList.map((v) => `第${v.group}组 → ${v.fullPath}（${v.saved ? "已回传" : "未回传"}）`)
        : ["（还没有分镜分组）"]),
      "",
    ].join("\n");
    return { manifestJson, manifestText };
  }, [assetEntries, keyframeEntries, proj, projectId, projectTitle, shotDoneAt]);

  /* 逐张已存状态：服务端按 confirmSavedToDisk 回写的 savedPaths 逐张
   * 快照（编号/路径/imageId）。待存 = 当前锁定资产里没有匹配快照的
   * ——没存过、存后换图/重新锁定/复用复制进来、改名改路径都算待存。
   * 按钮括号里显示待存张数，全部存好按钮变灰。 */
  const [diskSaved, setDiskSaved] = useState<{ projectId: number; assets: SavedAssetSnap[] } | null>(null);
  const refreshDiskSaved = useCallback(async (id: number) => {
    const st = await api.getSaveStatus({ projectId: id }).catch(() => null);
    if (st) {
      // 状态没变就不 setState：保存轮询每 3 秒查一次，无变化时不触发
      // 整页重渲染，页面停留在原地、滚动与展开状态不动。
      setDiskSaved((prev) => (
        prev?.projectId === id && JSON.stringify(prev.assets) === JSON.stringify(st.savedAssets)
          ? prev
          : { projectId: id, assets: st.savedAssets }
      ));
    }
    return st;
  }, []);
  useEffect(() => {
    if (projectId) void refreshDiskSaved(projectId);
    else setDiskSaved(null);
  }, [projectId, proj?.step, refreshDiskSaved]);

  /* 分镜图自动检测（快速版）：进入分镜图/视频/发布步自动核对
   * keyframes/ 目录。界面先秒显上次检测结果（计数/折叠/复制都不
   * 等检测），后台只查未保存的镜、1.2 秒轮询回写、完成即停；
   * 全部已保存时服务端直接回结果不启动任务。手动「重新检测」
   * 才全量核对（含文件被删感知）。 */
  const runKeyframeCheck = useCallback(async (id: number, force = false) => {
    // 同一项目已有一轮在飞就不叠加第二轮（进出步、重挂载都不会刷）。
    if (kfCheckInFlightRef.current === id && !force) return;
    const run = ++kfCheckRunRef.current;
    kfCheckInFlightRef.current = id;
    const stillCurrent = () => kfCheckRunRef.current === run
      && snapshotRef.current.id === id
      && (snapshotRef.current.proj?.step ?? 0) >= 6;
    const applyResult = (status: string, presentCodes: string[] | null, detail: string) => {
      setKfCheck((prev) => {
        const present = presentCodes ? new Set(presentCodes) : (prev?.projectId === id ? prev.present : null);
        // 结果没变不 setState，避免无意义重渲染打断复制/滚动。
        if (prev?.projectId === id && prev.status === status && prev.detail === detail
          && [...(prev.present ?? [])].sort().join(",") === [...(present ?? [])].sort().join(",")) {
          return prev;
        }
        return { projectId: id, status, present, detail };
      });
    };
    try {
      setKfCheck((prev) => (prev?.projectId === id && prev.status === "checking"
        ? prev
        : {
            projectId: id, status: "checking",
            present: prev?.projectId === id ? prev.present : null,
            detail: "正在检测已保存的分镜图…",
          }));
      const req = await api.requestKeyframeCheck({ projectId: id, force }).catch(() => null);
      if (!stillCurrent()) return;
      // 全部已保存：服务端直接回上次结果、不启动任务，秒显计数。
      if (req && !req.spawned && req.status === "done") {
        applyResult("done", req.presentCodes, req.detail);
        return;
      }
      if (req && !req.spawned && req.status === "failed") {
        applyResult("failed", req.checkedAt ? req.presentCodes : null, req.detail);
        return;
      }
      // 秒显上次检测结果：响应里带上次 presentCodes，先按它显示
      // 计数与折叠，后台检测只查未保存的镜、回来再更新，不阻塞复制。
      if (req?.checkedAt) applyResult("checking", req.presentCodes, req.detail);
      // 1.2 秒轮询到 done/failed 立刻停；离开项目/退回第5步前也停。
      for (let i = 0; i < 90; i++) {
        await new Promise((r) => setTimeout(r, 1200));
        if (!stillCurrent()) return;
        const st = await api.getKeyframeCheck({ projectId: id }).catch(() => null);
        if (!stillCurrent()) return;
        if (st && st.status !== "checking" && st.status !== "idle") {
          applyResult(st.status, st.checkedAt ? st.presentCodes : null, st.detail);
          return;
        }
      }
      if (stillCurrent()) {
        setKfCheck((prev) => prev?.projectId === id
          ? { ...prev, status: "failed", detail: "检测超时，点「重新检测」再试" }
          : prev);
      }
    } finally {
      if (kfCheckRunRef.current === run) kfCheckInFlightRef.current = null;
    }
  }, []);
  useEffect(() => {
    const step = proj?.step;
    if (step !== undefined && step !== 6) kfScrollRef.current = "";
    if (step !== undefined && step < 6) {
      // 退回第5步及之前：停掉在飞的检测轮询，下次进入再发一次。
      kfCheckEntryRef.current = "";
      kfCheckRunRef.current++;
      kfCheckInFlightRef.current = null;
      return;
    }
    // 每进入分镜图/视频/发布步只发一次检测：key 只含项目+步号，
    // state 重拉、镜头数变化、组件重渲染都不会重复触发（以前 key
    // 带镜头数且回写失效整份 state，重进又检测、反复刷新）。
    if (!projectId || !proj || step === undefined || step < 6 || proj.shots.length === 0 || view !== "wizard") return;
    const key = `${projectId}:${step}`;
    if (kfCheckEntryRef.current === key) return;
    kfCheckEntryRef.current = key;
    void runKeyframeCheck(projectId);
  }, [projectId, proj?.step, proj?.shots.length, view, runKeyframeCheck]);
  /* 检测完成后自动滚到第一张未保存的镜，不用滑过已折叠的。 */
  useEffect(() => {
    if (!proj || proj.step !== 6 || !projectId) return;
    if (!kfCheck || kfCheck.projectId !== projectId || !kfCheck.present) return;
    if (kfCheck.status !== "done") return;
    // 用户已经滚下去在看/复制提示词时绝不抢滚动位置；只有刚进入
    // 还停在顶部时才滚到第一张未保存的镜。
    const scroller = document.getElementById("space-scroll");
    if (scroller && scroller.scrollTop > 500) return;
    const idx = proj.shots.findIndex((s, i) => !shotDoneAt(s, i));
    if (idx <= 0) return;
    const key = `${projectId}:${[...kfCheck.present].sort().join(",")}:${idx}`;
    if (kfScrollRef.current === key) return;
    kfScrollRef.current = key;
    const shot = proj.shots[idx];
    if (!shot) return;
    const t = setTimeout(() => {
      document.getElementById(`kf-shot-${shot.id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 350);
    return () => clearTimeout(t);
  }, [kfCheck, proj, projectId, shotDoneAt]);
  const diskSavedLoaded = Boolean(projectId && diskSaved?.projectId === projectId);
  const isEntrySaved = useCallback((e: MaterialEntry): boolean => {
    if (!diskSavedLoaded) return false;
    const stem = (p: string) => p.replace(/\.[A-Za-z0-9]+$/, "");
    return (diskSaved?.assets ?? []).some(
      (s) => s.code === e.code && s.imageId === e.img.id && stem(s.relativePath) === stem(e.relativePath),
    );
  }, [diskSaved, diskSavedLoaded]);
  const pendingAssetEntries = useCallback(
    () => assetEntries().filter((e) => !isEntrySaved(e)),
    [assetEntries, isEntrySaved],
  );

  /* 存图到助手电脑（快速通道 + 后台增量）：
   * 正常路径手机不上传任何图片——原图本就在助手电脑的空间 blobs
   * 目录里，requestAssistantSave 让助手一条脚本 4 线程并行转 PNG
   * 落盘校验（旧通道手机转 PNG 分 200k 片顺序上传、助手再逐片
   * 拉 base64，10 张图约 150+77 次往返，是慢的根源）。
   * 资产一锁定（第4步起有待存）就后台自动存，保存按钮只补剩余
   * 待存；已存的按快照校验不重复交。直存失败的那几张才走兜底：
   * 手机把 WebP/JPEG 原图（不转 PNG）600k 大分片、4 张并行上传，
   * 助手大分片拉取转 PNG 落盘，单张失败只重试那张不整批重来。
   * 进度逐张显示（等待/上传中/落盘中/已存/失败）+ 总进度条，
   * 状态只靠轮询 getSaveStatus 局部更新，不整页刷新、不阻塞操作。 */
  type SaveItemStatus = "等待" | "上传中" | "落盘中" | "已存" | "失败";
  interface SaveProgressItem { code: string; name: string; status: SaveItemStatus; note?: string }
  const [savingDisk, setSavingDisk] = useState<{ which: string; done: number; total: number; phase: string } | null>(null);
  const [saveProgress, setSaveProgress] = useState<{ phase: string; items: SaveProgressItem[] } | null>(null);
  const saveInFlightRef = useRef(false);
  const saveQueuedRef = useRef(false);
  const autoSaveAttemptedRef = useRef<Set<string>>(new Set());
  const pendingEntriesRef = useRef<MaterialEntry[]>([]);
  useEffect(() => { pendingEntriesRef.current = pendingAssetEntries(); });

  const saveToDisk = async (which: "assets" | "keyframes" | "all", opts?: { auto?: boolean }) => {
    const pid = projectId;
    if (!pid) return;
    if (saveInFlightRef.current) { saveQueuedRef.current = true; return; }
    const firstEntries = which === "assets" ? pendingAssetEntries()
      : which === "keyframes" ? keyframeEntries()
      : [...pendingAssetEntries(), ...keyframeEntries()];
    if (firstEntries.length === 0) {
      if (!opts?.auto) {
        showToast(which === "assets" && assetEntries().length > 0
          ? "资产已全部存入助手电脑，不用再存" : "还没有锁定的图片可保存");
      }
      return;
    }
    saveInFlightRef.current = true;
    const items: SaveProgressItem[] = [];
    const syncProgress = (phase: string) => {
      const done = items.filter((i) => i.status === "已存").length;
      setSaveProgress({ phase, items: items.map((i) => ({ ...i })) });
      setSavingDisk({ which, done, total: items.length, phase });
    };
    const setItem = (code: string, status: SaveItemStatus, note?: string) => {
      const it = items.find((i) => i.code === code);
      if (it) { it.status = status; it.note = note; }
    };
    const stem = (p: string) => p.replace(/\.[A-Za-z0-9]+$/, "");
    const savedIn = (e: MaterialEntry, saved: SavedAssetSnap[]) => saved.some(
      (s) => s.code === e.code && s.imageId === e.img.id && stem(s.relativePath) === stem(e.relativePath),
    );
    /* 等助手落盘确认：1.5 秒轮询，逐张把已确认的标已存（待存计数
     * 随之递减）；全部确认/明确失败/超时就返回，不整页刷新。 */
    const waitBatch = async (batch: MaterialEntry[]) => {
      for (let i = 0; i < 100; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        if (snapshotRef.current.id !== pid) return { remaining: batch, detail: "", left: true };
        const st = await refreshDiskSaved(pid);
        if (!st) continue;
        for (const e of batch) if (savedIn(e, st.savedAssets)) setItem(e.code, "已存");
        syncProgress("助手落盘中");
        const remaining = batch.filter((e) => !savedIn(e, st.savedAssets));
        if (remaining.length === 0) return { remaining, detail: st.detail, left: false };
        if (st.status === "failed" || st.status === "prepared" || st.status === "done") {
          return { remaining, detail: st.detail, left: false };
        }
      }
      const st = await refreshDiskSaved(pid);
      const remaining = st ? batch.filter((e) => !savedIn(e, st.savedAssets)) : batch;
      return { remaining, detail: "助手落盘超时", left: false };
    };
    /* 兜底上传：原图 WebP/JPEG 直接传（不转 PNG，体积小一个量级），
     * 只有大 PNG 才在手机上转 WebP 高质量；600k 大分片、4 张并行。 */
    const uploadFallback = async (batch: MaterialEntry[]): Promise<MaterialEntry[]> => {
      const okEntries: MaterialEntry[] = [];
      let cursor = 0;
      const worker = async () => {
        while (cursor < batch.length) {
          const e = batch[cursor++];
          if (!e) return;
          try {
            setItem(e.code, "上传中", "读取原图"); syncProgress("上传补齐中");
            const res = await fetch(e.img.url);
            if (!res.ok) throw new Error(`读取 ${e.code} 图片失败`);
            let blob = await res.blob();
            let mime: "image/png" | "image/webp" | "image/jpeg" =
              blob.type.includes("webp") ? "image/webp"
              : blob.type.includes("jpeg") || blob.type.includes("jpg") ? "image/jpeg" : "image/png";
            if (mime === "image/png" && blob.size > 900_000) {
              const url = URL.createObjectURL(blob);
              try {
                const img = await new Promise<HTMLImageElement>((resolve, reject) => {
                  const i = new Image();
                  i.onload = () => resolve(i);
                  i.onerror = () => reject(new Error("图片读取失败"));
                  i.src = url;
                });
                const canvas = document.createElement("canvas");
                canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
                const c2d = canvas.getContext("2d");
                if (!c2d) throw new Error("图片处理失败");
                c2d.fillStyle = "#ffffff";
                c2d.fillRect(0, 0, canvas.width, canvas.height);
                c2d.drawImage(img, 0, 0);
                const webp = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/webp", 0.92));
                if (webp && webp.type.includes("webp") && webp.size < blob.size) {
                  blob = webp; mime = "image/webp";
                }
              } finally { URL.revokeObjectURL(url); }
            }
            const dataBase64 = await blobToBase64(blob);
            const CHUNK = 600_000;
            const chunks = Math.max(1, Math.ceil(dataBase64.length / CHUNK));
            for (let ci = 0; ci < chunks; ci++) {
              setItem(e.code, "上传中", `${ci + 1}/${chunks} 片`); syncProgress("上传补齐中");
              let lastError: unknown = null;
              for (let attempt = 0; attempt < 3; attempt++) {
                try {
                  await api.uploadMaterialChunk({
                    projectId: pid, code: e.code, relativePath: e.relativePath,
                    chunkIndex: ci, isLast: ci === chunks - 1, mimeType: mime,
                    dataBase64: dataBase64.slice(ci * CHUNK, (ci + 1) * CHUNK),
                  });
                  lastError = null; break;
                } catch (err) {
                  lastError = err;
                  if (attempt < 2) await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
                }
              }
              if (lastError) throw lastError;
            }
            setItem(e.code, "落盘中"); syncProgress("上传补齐中");
            okEntries.push(e);
          } catch (err) {
            setItem(e.code, "失败", err instanceof Error ? err.message : "上传失败");
            syncProgress("上传补齐中");
          }
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      return okEntries;
    };
    const runBatch = async (batch: MaterialEntry[]): Promise<boolean> => {
      for (const e of batch) {
        if (!items.some((i) => i.code === e.code)) {
          items.push({ code: e.code, name: e.name || e.code, status: "等待" });
        } else setItem(e.code, "等待");
      }
      // 先把项目数据落库，服务端 buildMaterials 才看得到新锁定的图。
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      await persist();
      for (const e of batch) setItem(e.code, "落盘中");
      syncProgress("助手落盘中");
      let remaining = batch;
      let detail = "";
      const req = await api.requestAssistantSave({
        projectId: pid, which, codes: batch.map((e) => e.code), mode: "direct",
      }).catch((err: unknown) => {
        detail = err instanceof Error ? err.message : "启动助手任务失败";
        return null;
      });
      if (req && req.total === 0) {
        for (const e of batch) setItem(e.code, "已存");
        syncProgress("已全部存入");
        return true;
      }
      if (req?.spawned) {
        const waited = await waitBatch(batch);
        if (waited.left) return false;
        remaining = waited.remaining;
        detail = waited.detail;
        if (remaining.length === 0) { syncProgress("已全部存入"); return true; }
      }
      // 直存没成的只补这几张：上传原图后走兜底通道，不整批重来。
      const uploaded = await uploadFallback(remaining);
      if (uploaded.length === 0) {
        for (const e of remaining) if (items.find((i) => i.code === e.code)?.status !== "失败") setItem(e.code, "失败", detail || "落盘失败");
        syncProgress("保存未完成");
        return false;
      }
      const req2 = await api.requestAssistantSave({
        projectId: pid, which, codes: uploaded.map((e) => e.code), mode: "upload",
      }).catch(() => null);
      if (!req2?.spawned) {
        for (const e of uploaded) setItem(e.code, "失败", "助手任务没启动起来");
        syncProgress("保存未完成");
        return false;
      }
      const waited2 = await waitBatch(uploaded);
      if (waited2.left) return false;
      if (waited2.remaining.length === 0 && uploaded.length === remaining.length) {
        syncProgress("已全部存入");
        return true;
      }
      for (const e of waited2.remaining) setItem(e.code, "失败", waited2.detail || detail || "落盘失败");
      syncProgress("保存未完成");
      return false;
    };
    try {
      let batch = firstEntries;
      let allOk = true;
      // 一批存完若期间又锁定了新资产，接着存下一批（后台增量衔接），
      // 最多连存 6 批防异常循环；失败就停，已存的不重复交。
      for (let round = 0; round < 6; round++) {
        const ok = await runBatch(batch);
        if (!ok) { allOk = false; break; }
        if (snapshotRef.current.id !== pid) break;
        await refreshDiskSaved(pid);
        const next = pendingEntriesRef.current.filter(
          (e) => !items.some((i) => i.code === e.code && i.status === "已存"),
        );
        if (next.length === 0) break;
        batch = next;
      }
      const doneCount = items.filter((i) => i.status === "已存").length;
      if (allOk) {
        showToast(opts?.auto
          ? `已后台存入助手电脑 ${doneCount} 张`
          : `已保存并校验 ${doneCount} 张到 ${projectDir(pid)}`);
      } else if (snapshotRef.current.id === pid) {
        showToast(doneCount > 0
          ? `已存好 ${doneCount}/${items.length} 张，剩下的再点一次只补待存的，或导出资产包`
          : "这次没存上，再点一次试试，或导出资产包");
      }
    } finally {
      saveInFlightRef.current = false;
      setSavingDisk(null);
      if (saveQueuedRef.current) {
        saveQueuedRef.current = false;
        if (snapshotRef.current.id === pid && pendingEntriesRef.current.length > 0) {
          void saveToDiskRef.current("assets", { auto: true });
        }
      }
    }
  };
  const saveToDiskRef = useRef(saveToDisk);
  saveToDiskRef.current = saveToDisk;

  /* 后台增量存：进入资产步（第4步）起，只要有待存资产，停 3 秒
   * （等连锁几张一起交）就自动后台存，不等点保存按钮；同一批
   * 待存签名只自动试一次，失败不反复刷任务，手动点按钮可重试。 */
  useEffect(() => {
    if (view !== "wizard" || !projectId || !proj || proj.step < 4 || !diskSavedLoaded) return;
    const pending = pendingAssetEntries();
    if (pending.length === 0) return;
    const sig = `${projectId}:${pending.map((e) => `${e.code}:${e.img.id}`).sort().join(",")}`;
    if (autoSaveAttemptedRef.current.has(sig)) return;
    const t = setTimeout(() => {
      autoSaveAttemptedRef.current.add(sig);
      void saveToDiskRef.current("assets", { auto: true });
    }, 3000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, projectId, proj?.step, proj?.assets, diskSaved, diskSavedLoaded]);

  /** 删除项目：二次确认后执行。空间内数据与独占素材由服务端删，助手电脑
   *  素材目录 p<项目ID>/ 由助手任务递归删除，删完回写后这里轮询确认，
   *  回写前不报目录已删。 */
  const askDeleteProject = useCallback((row: { id: number; title: string }) => {
    const dir = projectDir(row.id);
    const doDelete = async () => {
      showToast(`正在删除《${row.title}》…`);
      try {
        const res = await api.deleteProject({ id: row.id, confirmed: true });
        if (projectId === row.id) { setProj(null); setProjectId(null); setProjectTitle(""); }
        void invalidate();
        showToast(res.detail);
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          const st = await api.getSaveStatus({ projectId: row.id }).catch(() => null);
          if (!st) continue;
          if (st.status === "deleted") {
            showToast(st.detail || `项目和素材目录已全部删除（${res.directory}）`);
            return;
          }
          if (st.status === "delete-failed") {
            showToast(`项目已删，但素材目录没删掉：${st.detail || "未知原因"}。回聊天让助手手动递归删除 ${res.directory}`);
            return;
          }
        }
        showToast(`项目已删，素材目录删除还没确认；回聊天让助手核对 ${res.directory} 是否已删`);
      } catch (e) {
        showToast(e instanceof Error ? e.message : "删除失败，再点一次试试");
      }
    };
    setConfirm({
      text: `删除项目《${row.title}》？项目步骤数据、空间里这个项目的图片/视频素材都会删掉，助手电脑上的素材目录 ${dir}（资产图、分镜图、成片等全部文件）也会递归删除。删了恢复不了。`,
      confirmLabel: "继续删除",
      action: () => setConfirm({
        text: `再确认一次：真的删除《${row.title}》，并递归删除整个素材目录 ${dir}？点了「确认删除」就立刻执行，无法撤销。`,
        confirmLabel: "确认删除",
        action: () => void doDelete(),
      }),
    });
  }, [projectId, invalidate, showToast]);

  const exportMaterialZip = useCallback(async (which: "assets" | "keyframes") => {
    const entries = which === "assets" ? assetEntries() : keyframeEntries();
    if (entries.length === 0) { showToast("还没有锁定的图片可导出"); return; }
    const enc = new TextEncoder();
    const files: Array<{ name: string; bytes: Uint8Array }> = [];
    for (const e of entries) {
      try {
        const res = await fetch(e.img.url);
        if (res.ok) files.push({ name: e.relativePath, bytes: await blobToPngBytes(await res.blob()) });
      } catch { /* skip */ }
    }
    const { manifestJson, manifestText } = buildManifest();
    files.push({ name: "manifest.json", bytes: enc.encode(manifestJson) });
    files.push({ name: "素材清单.txt", bytes: enc.encode(manifestText) });
    showToast(await shareOrDownload(buildZip(files), `${projectTitle || "萌宠视频"}-${which === "assets" ? "资产包" : "分镜图包"}.zip`));
  }, [assetEntries, keyframeEntries, buildManifest, projectTitle, showToast]);

  /** 资产图生成：画面只画这一项本身（干净分离），但生图必须带剧本
   *  （+主题/对白表/账本）的故事上下文——资产卡没有锁定特征描述，这项资产在剧情里是
   *  什么形态/尺度/材质/用法，全靠上下文判断（剧情要真校车就生成
   *  真校车，不生成汽车小模型）。单项、一键全部、重新生成都走这里，
   *  上下文每次按当前剧本现拼。enhanceText 是用户增强词原文、
   *  enhancedFragment 是 AI 融合后的英文片段：拼进提示词且优先执行，
   *  但不破坏干净分离；生成记录写回资产卡 enhanceLog。 */
  const generateAsset = (asset: Asset, opts?: { quiet?: boolean; enhanceText?: string; enhancedFragment?: string; taskId?: string }): Promise<number> => {
    const purpose: Purpose = asset.kind === "角色" ? "asset-character" : asset.kind === "场景" ? "asset-scene" : "asset-prop";
    const key = `asset:${asset.id}`;
    // 角色重新生成三视图时带它自己已有的三视图合图作参考；场景/道具不带任何参考图，避免串入角色，样子由故事上下文定。
    const ownImg = asset.kind === "角色" ? imgOf(asset.imageId) : null;
    const refs = ownImg ? [{ img: ownImg, refType: "角色三视图参考", note: "同一只萌宠的三视图合图，形象严格照此图" }] : [];
    const drama = isDramaProfile(proj);
    const solo = isSoloLifeProfile(proj);
    const lockSection = asset.lockNote.trim()
      ? ` LOCK NOTE (must follow exactly): ${asset.lockNote.trim()} — worn outfit/hat/straps/bag identical in front, side and back views; any story-required signage or logo lettering spelled exactly as written there, readable, never mirrored, never garbled.`
      : "";
    const classicPrompt = asset.kind === "角色"
      ? ownImg
        ? `A three-view character reference sheet of the SAME real pet as the reference image: the same single real animal shown from front, side and back in one image, full body each view, identical to the reference. Each view shows a clean, groomed, photorealistic living pet — fluffy well-kept fur with individual strands, bright clear eyes with real reflections, clean nose and paw texture — like a polished character reference sheet on a clean cream/off-white background in bright, soft daylight, never a 3D model, plush toy or illustration, and never dirty, matted or shabby. This character is a little person living a full human life; identity and anatomy follow the reference exactly.`
        : `A three-view character reference sheet of the pet character "${asset.name || "the pet"}" from the story in the context below: the SAME single real animal shown from front, side and back in one image, full body each view. Each view shows a clean, groomed, photorealistic living pet — fluffy well-kept fur with individual strands, bright clear eyes with real reflections, clean nose and paw texture — like a polished character reference sheet on a clean cream/off-white background in bright, soft daylight, never a 3D model, plush toy or illustration, and never dirty, matted or shabby. This character is a little person living a full human life; species, age and look must fit who this character is in the story.`
      : asset.kind === "场景"
        ? `The empty location "${asset.name}" exactly as this story needs it (see story context below): a clean, bright, tidy photorealistic image of this place, wide vertical shot of the empty space, nobody in it. It is a real human-life place at real scale, not a pet corner or miniature set, presented in bright cream home-magazine / showroom style: cream and off-white walls, light wood floor and furniture, cream fabric with one soft mustard-yellow accent, jute or natural-fiber textures, sheer white curtains where there are windows, bright soft daylight slanting in, a thin wood-framed abstract picture and a green plant in the corner where they fit the place, fresh low-saturation colors, brand-new furniture with clean surfaces and everything neatly in place — photorealistic, not a CGI or interior-design render, and NO clutter, scuffs, stains, wear or traces of use making it look shabby. Adapt the cream bright tone to the place type; do not force living-room furniture into a place that is not a living room. Layout, furniture, props that belong to the place, light and time of day must match how the script uses this location.`
        : `The single prop "${asset.name}" exactly as this story needs it (see story context below): a clean, polished product-reference photo of this one real object in the same bright cream tone, centered, the whole object clearly visible on a clean cream/off-white background or light wood surface in bright, soft daylight with a gentle soft shadow. It is the real human-life object at the scale the story requires, never a pet-toy or miniature version unless the story explicitly says so; show it in clean, brand-new condition with crisp material texture, clear details and fresh low-saturation colors — not a 3D render, plastic replica, or a worn, shabby used item (unless the story explicitly says it is old/worn). Its form, size, scale and material must match its role in the story.`;
    const dramaPrompt = asset.kind === "角色"
      ? `A WORN-IDENTITY three-view character reference sheet of "${asset.name || "the pet"}" from the story below: the SAME single real pet shown from front, side and back in one image, full body each view, wearing its full work outfit exactly as the story requires (uniform, hat, straps, carried box/bag — identical outfit, colors and logo lettering in all three views, back view shows the box/bag and any back lettering correctly, never mirrored). Photorealistic living pet with real fur strands and real fabric texture, plain neutral background, even daylight so the outfit reads clearly; never a 3D model, plush toy or illustration. Identity follows the reference image if one is given; the outfit is part of the identity and must not change between views.`
      : asset.kind === "场景"
        ? `The empty real location "${asset.name}" exactly as this story needs it (see story context below): a photorealistic wide ${proj?.aspectRatio === "16:9" ? "horizontal 16:9" : "vertical"} shot of this lived-in place, nobody in it. Keep its real character: everyday traces and moderate wear stay (scuffed or cracked walls, old tiles, rusted rails, worn furniture, menu boards, stickers, daily objects in place) — honest and readable, never showroom-new, never dirty chaos, never poverty spectacle. Real available light as the story uses it (stairwell window light, shop tube light, street daylight). Any story-required signage/menu lettering exactly as the story specifies, readable, never mirrored or garbled. Layout and time of day match the script.`
        : `The single prop "${asset.name}" exactly as this story needs it (see story context below): a photorealistic reference photo of this one real object, whole object clearly visible on a plain neutral background in even daylight. Real human-life scale (a vehicle is a full-size vehicle, never a toy/miniature unless the story says so); condition as the story requires — everyday wear, scuffs or stains stay if the story has them. Any logo/signage lettering on it spelled exactly as specified, readable, never mirrored, never garbled.`;
    const soloHomeScene = /家|客厅|卧室|厨房|餐厅|阳台|玄关|卫生间|浴室|书房/.test(asset.name);
    const soloPrompt = asset.kind === "角色"
      ? `A three-view character reference sheet of "${asset.name || "the pet"}" from the story below: the SAME single real pet shown from front, side and back in one image, full body each view, identical identity and its signature-color accessory in all three views. Clean, groomed, photorealistic living pet — fluffy well-kept fur with individual strands, bright clear eyes with real reflections — on a clean neutral background in bright, soft daylight, never a 3D model, plush toy or illustration. Identity follows the reference image if one is given.`
      : asset.kind === "场景"
        ? soloHomeScene
          ? `The empty home location "${asset.name}" exactly as this story needs it (see story context below): a clean, bright, tidy photorealistic wide ${proj?.aspectRatio === "16:9" ? "horizontal 16:9" : "vertical"} shot of this home space, nobody in it, warm cream home-magazine tone (cream walls, light wood, cream fabric, sheer curtains, bright soft daylight), brand-new and uncluttered, layout and time of day matching the script.`
          : `The empty location "${asset.name}" exactly as this story needs it (see story context below): a clean, bright photorealistic wide ${proj?.aspectRatio === "16:9" ? "horizontal 16:9" : "vertical"} shot of this real place as itself (supermarket aisle / street / small restaurant — its own shelves, signage, tables and light), nobody in it, tidy and well-kept with true-to-life colors and bright available light. Do NOT restyle it as a cream living-room showroom and do not add home furniture or mustard-yellow accents that do not belong here. Any story-required signage lettering exactly as specified, readable, never mirrored or garbled. Layout and time of day match the script.`
        : `The single prop "${asset.name}" exactly as this story needs it (see story context below): a clean photorealistic reference photo of this one real object, whole object clearly visible on a clean neutral background in bright, soft daylight, real human-life scale and crisp material texture (food looks like real appetizing food). Any packaging/signage lettering spelled exactly as specified, readable, never mirrored, never garbled.`;
    const prompt = (drama ? dramaPrompt : solo ? soloPrompt : classicPrompt) + lockSection;
    const enhanceSection = opts?.enhanceText?.trim()
      ? ` USER ENHANCEMENT (the user was not satisfied with previous results and explicitly asked for this — follow it precisely and make the change clearly visible): ${opts.enhancedFragment?.trim() || opts.enhanceText.trim()} (user's original words: "${opts.enhanceText.trim()}"). This enhancement changes look/details only; ${drama ? "the real-location lived-in look, worn-identity consistency and story-required lettering rules" : solo ? "the neutral clean bright asset style for this place type (cream only at home) and story-required lettering rules" : "the bright cream home-magazine asset style"} and the isolation rule above still apply absolutely (if the enhancement asks for cartoon/CGI/plastic looks, render the closest photorealistic version instead)${asset.kind === "场景" ? " — the scene stays EMPTY, no cat/animal/person may appear because of the enhancement" : asset.kind === "角色" ? " — still one single pet in a front/side/back three-view sheet" : " — still only this single prop on a clean background"}.`
      : "";
    return generate2({
      key, purpose, prompt: prompt + enhanceSection, refs, quiet: opts?.quiet,
      label: asset.name || asset.kind, taskId: opts?.taskId,
      storyContext: proj ? assetStoryContext(proj, asset) : "",
      onCandidates: (ids) => {
        setProj((p) => {
          if (!p) return p;
          const next = { ...p, assets: p.assets.map((a) => a.id === asset.id ? {
            ...a,
            candidates: [...new Set([...ids, ...a.candidates])],
            enhanceLog: opts?.enhanceText?.trim()
              ? [{ text: opts.enhanceText.trim(), enhanced: opts.enhancedFragment?.trim() || "", at: Date.now(), imageIds: ids }, ...(a.enhanceLog ?? [])].slice(0, 10)
              : a.enhanceLog,
          } : a) };
          snapshotRef.current = { ...snapshotRef.current, proj: next };
          return next;
        });
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => void persist(), 900);
      },
    });
  };

  /** 一键生成全部待生成资产：同时 BATCH_CONCURRENCY 项（实测最大并发的 80%），
   *  其余按资产顺序排队，空位出来自动进入下一轮；已锁定/已有候选的跳过。
   *  优先复用：待生成项里有可复用旧资产的，先提醒用户选择，不直接生成新的。 */
  const generateAllAssets = async (skipReuseCheck = false) => {
    if (!proj || batchGen) return;
    const targets = proj.assets.filter((a) => !a.imageId && a.candidates.length === 0);
    if (targets.length === 0) {
      showToast("没有待生成的资产：已锁定的不用生成，已有候选的选1张锁定即可");
      return;
    }
    if (!skipReuseCheck) {
      const reusable = targets
        .map((a) => ({ a, matches: reuseMatchesFor(a) }))
        .filter((x) => x.matches.length > 0);
      if (reusable.length > 0) {
        setConfirm({
          text: `先别生成新的：有 ${reusable.length} 项在之前的项目里有可复用的锁定资产（${reusable.map((x) => `「${x.a.name}」←《${x.matches[0]!.uni.projectTitle}》${x.matches[0]!.uni.code}「${x.matches[0]!.uni.name}」`).join("；")}）。复用能让宇宙里的同一事物保持一致。点「取消」回到资产卡逐项选「复用这个」；确定都不用、全部生成新的，再点确认。`,
          confirmLabel: "不用复用，生成新的",
          action: () => {
            const dismissById = new Map(reusable.map((x) => [x.a.id, x.matches.map((m) => m.uni.key)]));
            patch({
              assets: proj.assets.map((a) => dismissById.has(a.id)
                ? { ...a, reuseDismissed: [...new Set([...(a.reuseDismissed ?? []), ...dismissById.get(a.id)!])] }
                : a),
            });
            void generateAllAssets(true);
          },
        });
        return;
      }
    }
    batchCancelRef.current = false;
    const queue = [...targets];
    let done = 0, okItems = 0, failItems = 0;
    setBatchGen({ total: targets.length, done: 0, queue: queue.map((a) => a.id) });
    // 批量生图逐项登记（v1.9.0）：还没轮到的显示排队中，轮到自动
    // 转生成中，每张候选各自计时，面板里一眼看清进度。
    const taskIdByAsset = new Map<string, string>();
    for (const asset of targets) {
      const taskId = startGenTask({
        title: `生图「${asset.name || asset.kind}」`,
        stage: "排队中",
        items: ["候选图1", "候选图2"],
        stallWarnSec: 75, stallRetrySec: 150,
      });
      patchGenTask(taskId, { status: "queued" });
      taskIdByAsset.set(asset.id, taskId);
    }
    const worker = async () => {
      while (queue.length > 0 && !batchCancelRef.current) {
        const asset = queue.shift()!;
        setBatchGen((b) => (b ? { ...b, queue: queue.map((a) => a.id) } : b));
        const ok = await generateAsset(asset, { quiet: true, taskId: taskIdByAsset.get(asset.id) });
        done++;
        if (ok > 0) okItems++; else failItems++;
        setBatchGen((b) => (b ? { total: b.total, done, queue: queue.map((a) => a.id) } : b));
      }
    };
    await Promise.all(Array.from({ length: Math.min(BATCH_CONCURRENCY, targets.length) }, () => worker()));
    if (batchCancelRef.current) {
      for (const asset of queue) {
        const taskId = taskIdByAsset.get(asset.id);
        if (taskId) {
          finishGenTask(taskId, false, "已停止一键生成，这项还没开始。点重试单独生成这一项。",
            () => { void generateAsset(asset); }, "单独生成这一项");
        }
      }
    }
    setBatchGen(null);
    if (batchCancelRef.current) {
      showToast(`已停止一键生成：完成 ${done}/${targets.length} 项，剩下的可再点一键生成`);
    } else if (failItems > 0) {
      showToast(`一键生成完成：${okItems} 项已出候选，${failItems} 项失败，失败的点单项重新生成`);
    } else {
      showToast(`全部 ${okItems} 项已生成，每项选1张锁定`);
    }
  };

  /** 单项生成前同样优先复用：有可复用候选先提醒，确认不用才生成新的。 */
  const askGenerateAsset = (asset: Asset) => {
    expandAssetCandidates(asset.id);
    const matches = reuseMatchesFor(asset);
    if (matches.length === 0) {
      void generateAsset(asset);
      return;
    }
    const top = matches[0]!;
    setConfirm({
      text: `「${asset.name}」在之前的项目里有可复用的锁定资产：《${top.uni.projectTitle}》${top.uni.code}「${top.uni.name}」（${top.reason}）。复用能保持宇宙一致，点「取消」回到资产卡选「复用这个」；确定不用、生成新的，再点确认。`,
      confirmLabel: "不用复用，生成新的",
      action: () => {
        dismissReuseFor(asset, matches);
        void generateAsset(asset);
      },
    });
  };

  /** 增强提示词生成：用户对生成图不满意，输入想要的样子/改哪里，
   *  AI 先把用户文本增强融合成英文生图片段，再生成2张候选；
   *  用了什么增强词记录在资产卡上。融合失败就用原文直接生成，不卡住。 */
  const generateAssetEnhanced = async (asset: Asset) => {
    const text = asset.enhancePrompt.trim();
    if (!text) { showToast("先写增强提示词：想要的样子，或者改哪里"); return; }
    if (!proj || enhancingId || genBusyKeys.has(`asset:${asset.id}`)) return;
    expandAssetCandidates(asset.id);
    setEnhancingId(asset.id);
    const taskId = startGenTask({
      title: `增强提示词「${asset.name || asset.kind}」`,
      stage: "AI 正在把你的要求融合成生图提示词",
      items: ["融合增强词"],
    });
    genTaskItem(taskId, 0, { status: "running", startedAt: Date.now() });
    let fragment = "";
    try {
      const data = await api.aiStage({
        kind: "enhance",
        template: isDialogueProfile(proj) ? profileLabelOf(proj) : "抖音萌宠短视频",
        brief: text,
        formatProfile: proj.formatProfile, aspectRatio: proj.aspectRatio, targetDuration: proj.targetDuration,
        context: [
          isDramaProfile(proj) ? DRAMA_RULE : isSoloLifeProfile(proj) ? SOLO_RULE : "",
          `要增强的资产：[${asset.kind}] ${asset.name || "未命名"}${asset.imageId ? "（已有锁定参考图）" : "（还没锁定图）"}${asset.lockNote.trim() ? ` 穿戴/文字锁定：${asset.lockNote.trim()}` : ""}`,
          proj.topic && `选题：${proj.topic}`,
          proj.script.trim() && `剧本：${proj.script.trim()}`,
          isDialogueProfile(proj) && proj.dialogueLines.length > 0 && `对白表：${proj.dialogueLines.map((d) => `${d.speaker}（${d.channel}）：「${d.line}」`).join("；")}`,
        ].filter(Boolean).join("\n").slice(0, 6000),
      });
      fragment = data.script.trim();
      genTaskItem(taskId, 0, { status: "done", finishedAt: Date.now() });
      genTaskOutput(taskId, [
        `你的要求：${text}`,
        `AI 融合后的生图片段：${fragment || "（空）"}`,
      ], fragment ? `已融合 ${fragment.length} 字` : "");
      finishGenTask(taskId, Boolean(fragment),
        fragment ? "" : "增强词融合返回为空，已按你的原话继续生图。",
        null);
      if (!fragment) patchGenTask(taskId, { stage: "融合为空，已按原话生图" });
    } catch (e) {
      fragment = "";
      const error = genErrorZh(e, "增强词融合");
      genTaskItem(taskId, 0, { status: "error", finishedAt: Date.now(), error });
      genTaskOutput(taskId, [`${error}不卡住，已按你的原话继续生图。`]);
      finishGenTask(taskId, false, `${error}已按你的原话继续生图，不用等。`, null);
      patchGenTask(taskId, { stage: "融合失败，已按原话生图" });
    } finally {
      setEnhancingId(null);
    }
    showToast(fragment ? "增强词已融合，正在按它生成2张…" : "增强融合没成功，按你的原话生成2张…");
    void generateAsset(asset, { enhanceText: text, enhancedFragment: fragment });
  };

  /* ---------- 封面：和分镜图同一套旁聊交接 ----------
   * 空间内生图带不了锁定资产像素，在这里生成封面等于没参考资产图，
   * 所以封面不在空间里生成：复制提示词到旁聊，助手读素材文件真参考
   * 生成，用户回传上传选定。旧版空间生成的候选保留可看并如实标注。 */
  const coverRefShot = (): { shot: Shot; index: number } | null => {
    if (!proj || proj.shots.length === 0) return null;
    // coverKfShotId: null=默认借首个已保存分镜图，""=用户明确选了不借。
    if (coverKfShotId === "") return null;
    const picked = coverKfShotId ? proj.shots.findIndex((x) => x.id === coverKfShotId) : -1;
    const index = picked >= 0 ? picked : proj.shots.findIndex((x, xi) => shotDoneAt(x, xi));
    if (index < 0) return null;
    return { shot: proj.shots[index]!, index };
  };

  const coverPrompt = (): string => {
    if (!proj) return "";
    const refShot = coverRefShot();
    const coverPath = `${projectDir(projectId)}cover/cover.png`;
    const coverText = `${proj.hook} ${proj.publish.title} ${proj.topic} ${refShot ? `${refShot.shot.freezeMoment} ${refShot.shot.action} ${refShot.shot.scene}` : ""}`;
    // 封面同样精简：只列实际用到的资产（角色全列，场景/道具按封面
    // 画面文本过滤），不带剧本全文，未用到的不列不读。
    const assets = assetEntries().filter((e) =>
      e.kind === "角色" || (e.name && assetMentionedIn(e.name, coverText)));
    const lines = [
      "【给助手的操作说明】",
      `读下面参考图文件，图生图生成2张候选发我选，不要替我选；我选定后再保存为 ${coverPath} 并发我上传回工作台；读不到任一文件就停下告诉我，不要凭空生成。只读列出的文件，没列的资产不要读、不要画。`,
      "参考图：",
      ...(assets.length > 0
        ? assets.map((e) => `- ${e.code} [${e.kind}] ${e.name || "未命名"}：${e.fullPath}`)
        : ["- （暂无锁定资产文件，先回工作台资产锁定步锁定并交给助手保存）"]),
      ...(refShot
        ? [`- ${shotCode(refShot.shot, refShot.index)} 镜${refShot.index + 1}分镜图（构图参考）：${keyframePathOf(refShot.shot, refShot.index)}`]
        : []),
      "",
      "【生图提示词】",
      `封面瞬间：${proj.hook || proj.publish.title || proj.topic || proj.idea || "萌宠最抓眼的一个瞬间"}，只画这一个瞬间、一个场景。封面取全片情绪最强的一帧（高潮/兑现前一秒的表情动作最抓眼），画面留悬念、不要把结局兑现画满，封面大字后期排版只给一半信息逼人点进来。`,
      `参考资产：${assets.map((e) => `${e.code} ${e.name || "未命名"}`).join("、") || "（无）"}${refShot ? `、${shotCode(refShot.shot, refShot.index)} 分镜图构图` : ""}。角色三视图取对应角度，不要把多个角度画进同一张。`,
      isSoloLifeProfile(proj)
        ? `构图：${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏" : "竖屏"}，主角清晰居中、标志色配饰一眼可读，食物/道具在画面里有质感，留封面大字后期排版空间。${SOLO_LIFE_STYLE}`
        : isDramaProfile(proj)
          ? `构图：${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏" : "竖屏"}，职业身份一眼可读（穿戴版装束、随身箱包、真实地点背景），主体突出、留封面大字后期排版空间。${REAL_LOCATION_STYLE}`
          : `构图：9:16竖屏，萌宠主体突出占画面大半、看向镜头，上方留干净空间给封面大字后期排版。机位约在萌宠眼睛高度、略高于它一点，手机距主体约0.6–1.5米。${REAL_PHONE_STYLE}`,
      "神态：全片情绪最强的那一档，表情抓眼、动作有张力，像真人封面一样有表现力；眼神可直视镜头制造钩子。",
      isSoloLifeProfile(proj)
        ? "身份照参考图：毛色、体型、眼色、标志色配饰、场景、道具严格照参考图；招牌/包装等剧情文字照资产、不可镜像乱码，no subtitles, no captions, no watermark, no unrelated text（封面大字后期排版），无近景无关人物抢镜。"
        : isDramaProfile(proj)
          ? "身份照参考图：毛色、体型、眼色、穿戴装束、场景、道具严格照参考图；招牌/箱体Logo等剧情文字照资产、不可镜像乱码，no subtitles, no captions, no watermark, no unrelated text（封面大字后期排版），无多余无关人物。"
          : "身份照参考图：毛色、体型、眼色、配饰、场景、道具严格照参考图；no subtitles, no captions, no on-screen text, no watermark, no logo，画面里没有任何文字（封面大字后期排版），无多余动物和人物。",
      `负向词：${isSoloLifeProfile(proj) ? SOLO_NEGATIVE : isDramaProfile(proj) ? DRAMA_NEGATIVE : NEGATIVE}, changed identity, different pet, extra animals, collage, split screen`,
    ];
    return lines.join("\n");
  };

  /* ---------- video task pack / export ---------- */
  /* ---------- 分镜图提示词任务卡 / 视频任务包（引用落盘素材路径） ---------- */
  /* 神态解析：情绪名与强度从神态字段里读（格式「情绪：X（强度N/5）；…」），
     读不到就用原文摘要。视频任务包的情绪弧线与高潮判断靠它。 */
  const expressionEmotion = (shot: Shot): string => {
    if (isCalmShot(shot)) return "无表情·自然状态";
    const m = shot.expression.match(/情绪[:：]\s*([^（(；;，,]+)/);
    return m?.[1]?.trim() || (shot.expression.trim() ? shot.expression.trim().slice(0, 12) : "未填写神态");
  };
  const expressionIntensity = (shot: Shot): number => {
    const m = shot.expression.match(/强度\s*([1-5])/);
    return m ? Number(m[1]) : 0;
  };

  /* ---- 统一数据源：分镜结构化数据是唯一真相 ----
     分镜图提示词与视频任务包全部从同一份分镜字段（动作/神态/景别/运镜/
     字幕/声音/时长/场景/衔接）+ 资产编号派生，逐镜引用原文，不各自再编。
     签名 = 派生输入的哈希：复制出去时记下签名，分镜一改签名就对不上，
     界面把旧提示词/旧任务包标已过期；任务包文本里也带签名，旁聊拿到旧包
     能核对是不是最新分镜。 */
  const hashStr = (s: string): string => {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return h.toString(36);
  };
  const shotData = (shot: Shot, index: number) => ({
    // 剧本进签名：改剧本或分镜，已复制的下游提示词都标过期。
    // 对白短剧档再含档位/格式/对白表账本签名，改对白表下游标过期。
    script: textSigOf(proj?.script ?? ""),
    drama: proj ? dramaSigOf(proj) : "",
    code: shotCode(shot, index), duration: shot.duration, shotSize: shot.shotSize,
    camera: shot.camera, expression: shot.expression, action: shot.action, freezeMoment: shot.freezeMoment,
    scene: shot.scene, continuity: shot.continuity, subtitle: shot.subtitle, sound: shot.sound,
    shotType: shot.shotType, speaker: shot.speaker,
    dialogueChannel: shot.dialogueChannel, continuityState: shot.continuityState,
    refs: lockedRefsForShot(shot).map((r) => `${r.code}:${r.path}`),
  });
  const shotSig = (shot: Shot, index: number): string => hashStr(JSON.stringify(shotData(shot, index)));
  const groupSig = (group: number): string => {
    if (!proj) return "";
    const g = groupShots(proj.shots, proj.formatProfile).find((x) => x.group === group);
    if (!g) return "";
    return hashStr(JSON.stringify({
      title: projectTitle, direction: proj.direction,
      shots: g.shots.map((s) => shotData(s, proj.shots.indexOf(s))),
      assets: assetEntries().map((e) => `${e.code}:${e.name}:${e.fullPath}`),
    }));
  };
  const keyframeStale = (shot: Shot, index: number): boolean => {
    const saved = proj?.promptSigs.keyframe[shot.id];
    return Boolean(saved && saved !== shotSig(shot, index));
  };
  const videoStale = (group: number): boolean => {
    const saved = proj?.promptSigs.video[String(group)];
    return Boolean(saved && saved !== groupSig(group));
  };

  /* 风格一致性检查（v1.3.0，v1.4.1 起只查成片画面）：成片画面统一
     真实手机拍摄。剧本/分镜里出现动画/CG/影棚类风格说法就拦住
     复制，先改掉再生成。资产锁定图干净整洁精致不在此列、不拦截。
     只查风格
     说法（动画风/卡通风格/3D渲染/影棚布光…），剧情里出现动画片、
     卡通图案、玩偶道具本身不算；「不要动画风」这类否定说法也不算。 */
  const STYLE_CONFLICT_TERMS = [
    "动画风", "卡通风格", "卡通感", "动漫风", "插画风", "3D渲染", "三维渲染",
    "CG渲染", "CGI", "建模感", "影棚布光", "影棚拍摄", "棚拍", "电影调色",
    "电影级调色", "塑料感", "玩偶感", "过度磨皮", "美颜滤镜", "HDR过度",
    "过度HDR", "AI感", "cartoon style", "3d render", "studio lighting",
  ];
  const styleConflictsIn = (text: string): string[] => {
    const hits: string[] = [];
    const lower = text.toLowerCase();
    for (const term of STYLE_CONFLICT_TERMS) {
      const needle = term.toLowerCase();
      let idx = lower.indexOf(needle);
      while (idx >= 0) {
        const before = text.slice(Math.max(0, idx - 8), idx);
        if (!/不要|禁止|避免|别用|不用|没有|拒绝|去|无|非/.test(before)) { hits.push(term); break; }
        idx = lower.indexOf(needle, idx + needle.length);
      }
    }
    return hits;
  };

  /* 无声无字幕清洗（v1.4.2）：分镜动作/神态/衔接里写的叫声、台词
     引号、字幕落点等是后期稿信息，进干净生成提示词前一律改写成
     只看得见的张嘴/表情/动作——模型只演画面、不出声、不上字幕。
     台词/歌词/叫声/字幕原文只留在操作说明的后期稿里。 */
  const cleanVisibleText = (raw: string): string => raw
    .replace(/歌词本/g, "\u0001").replace(/台词本/g, "\u0002").replace(/字幕安全区/g, "\u0003")
    .replace(/字幕[“「][^”」]*[”」](出现时|落下时|出现|落下)?/g, "触发点上")
    .replace(/(?:台词|歌词|字幕|叫声|歌声)(?:落点|触发点|点)?(?:上|时)/g, "动作触发点上")
    .replace(/后期(?:配音|字幕|手动配)[^，。；]*/g, "")
    .replace(/字幕后期(?:添加|加)?/g, "")
    .replace(/(?:说|唱|喊|叫道|念道|读道|开口道)\s*[:：]?\s*[「“"][^」”"]*[」”"]/g, "张嘴开合表演（不出声）")
    .replace(/[「“][^」”]*[」”]/g, "")
    .replace(/喵喵叫|汪汪叫|猫叫|狗叫|叫一声|叫了几声|大声叫|喊叫/g, "张开嘴巴表演（不出声）")
    .replace(/叫声|歌声/g, "张嘴动作")
    .replace(/唱歌|唱起歌|唱了起来|唱出声/g, "张嘴按节奏开合表演（不出声）")
    .replace(/开口说话|开口说|说话声|说话/g, "张嘴开合表演（不出声）")
    .replace(/对口型/g, "嘴巴开合对位表演（不出声）")
    .replace(/台词|歌词|对白/g, "口型表演")
    .replace(/配音|旁白|解说声|人声/g, "")
    .replace(/背景音乐|BGM|音乐声|音效/g, "")
    .replace(/听到[^，。；]{0,10}声/g, "注意到动静")
    .replace(/讨论声|笑声|哭声|喊声|铃声|响声/g, "动静")
    .replace(/(?:提醒音|提示音)(?:响起)?/g, "画面提醒出现")
    .replace(/声音衔接/g, "动作衔接")
    .replace(/字幕/g, "")
    .replace(/\u0001/g, "歌词本").replace(/\u0002/g, "台词本").replace(/\u0003/g, "字幕安全区")
    .replace(/，{2,}/g, "，").replace(/；{2,}/g, "；").replace(/^[，。；、\s]+/, "").trim();

  /* 无声无字幕自检（v1.4.2）：直接扫实际要复制的干净生成提示词
     （操作说明不查，后期稿就该留在那里）。清洗后仍残留台词引号、
     叫声/歌声/配音要求、字幕文字要求的，拦住复制并指出哪镜哪项。
     我们自己的静音/无字幕声明行与字幕安全区不算冲突，否定说法不算。 */
  interface SilentConflict { term: string; shotNo: number | null }
  const silentConflictsIn = (cleanPrompt: string): SilentConflict[] => {
    const kept = cleanPrompt.split("\n")
      .filter((line) => !line.startsWith("声音（最后）") && !line.startsWith("画面文字（全程）")
        && !line.startsWith("Avoid:"))
      .join("\n")
      .replace(/字幕安全区/g, "").replace(/歌词本|台词本/g, "");
    const patterns: RegExp[] = [
      /(?:台词|歌词|对白)\s*(?:（[^）]*）)?\s*[:：]?\s*[「“"][^」”"]+[」”"]/g,
      /(?:说|唱|喊|叫道|念道|读道)\s*[:：]\s*[「“"][^」”"]*[」”"]/g,
      /叫声|喵喵叫|汪汪叫|猫叫|狗叫|歌声|唱歌|唱出|开口说话|说话|台词|歌词|对白|配音|旁白|人声|讨论声|笑声|哭声|喊声|提醒音|提示音|背景音乐|BGM|音效/g,
      /字幕|屏幕文字|画面文字|打上文字|显示文字|on-screen text|subtitles?|captions?/gi,
      /meowing|barking|singing voice|speaks aloud|voiceover/gi,
    ];
    const hits: SilentConflict[] = [];
    const seen = new Set<string>();
    for (const re of patterns) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(kept)) !== null) {
        const before = kept.slice(Math.max(0, m.index - 8), m.index);
        if (/不要|禁止|避免|别用|不用|没有|拒绝|不出声|无声|no\s*$/i.test(before)) continue;
        const shotMatches = [...kept.slice(0, m.index).matchAll(/Shot (\d+)（/g)];
        const shotNo = shotMatches.length > 0 ? Number(shotMatches[shotMatches.length - 1]![1]) : null;
        const key = `${shotNo}:${m[0]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({ term: m[0], shotNo });
      }
    }
    return hits;
  };
  /** 从整份任务包文本里取干净生成提示词段（操作说明不参与自检）。 */
  const cleanPromptOf = (taskText: string): string => {
    const idx = taskText.indexOf("【视频生成提示词】");
    return idx >= 0 ? taskText.slice(idx) : taskText;
  };

  /* 一致性自检：生成视频任务包前逐镜核对分镜数据本身与派生结果。
     error = 矛盾/缺关键字段，拦住复制（不带病生成）；warn = 不完整但
     不矛盾，明说但不拦。时间段/情绪弧线/字幕声音/资产编号由同一份
     数据派生，这里核对它们的输入是否对齐。 */
  interface ConsistencyIssue { level: "error" | "warn"; text: string }
  const consistencyIssues = (): ConsistencyIssue[] => {
    if (!proj) return [];
    const issues: ConsistencyIssue[] = [];
    const err = (text: string) => issues.push({ level: "error", text });
    const warn = (text: string) => issues.push({ level: "warn", text });
    if (proj.shots.length === 0) { err("还没有分镜，先回第5步拆分镜。"); return issues; }
    const codes = proj.shots.map((s, i) => shotCode(s, i));
    const dupCodes = codes.filter((c, i) => codes.indexOf(c) !== i);
    if (dupCodes.length > 0) err(`分镜编号重复：${[...new Set(dupCodes)].join("、")}，分镜图路径会互相覆盖。`);
    const assetCodes = proj.assets.map((a, i) => assetCode(a, i));
    const dupAssets = assetCodes.filter((c, i) => assetCodes.indexOf(c) !== i);
    if (dupAssets.length > 0) err(`资产编号重复：${[...new Set(dupAssets)].join("、")}，任务包资产路径会对不上。`);
    for (const term of styleConflictsIn(proj.script)) {
      err(`风格冲突：剧本写了「${term}」——成片画面统一真实手机拍摄（真实世界实拍、现有光源、真实毛发材质；资产锁定图干净整洁不在此列），把动画/CG/影棚类说法改掉再复制。`);
    }
    if (!proj.assets.some((a) => a.kind === "角色" && a.imageId)) {
      err("没有已锁定的角色资产：任务包里的资产编号无从对齐，先去资产步锁定萌宠三视图。");
    }
    let noSubtitle = 0, noSound = 0, noSceneRef = 0, badFormat = 0, missingKf = 0, shortShots = 0, strongWideShots = 0, noFreeze = 0, exprConflict = 0;
    proj.shots.forEach((s, i) => {
      const label = `镜${i + 1}（${shotCode(s, i)}）`;
      if (!s.action.trim()) err(`${label}动作为空，任务包这一段没内容。`);
      const pureInsertShot = s.shotType === "插入"
        && !lockedRefsForShot(s).some((r) => r.refType.startsWith("角色"));
      if (!s.expression.trim() && !pureInsertShot) err(`${label}神态未填，生成时不知道这一镜怎么演。`);
      else if (s.expression.trim() && !pureInsertShot && !isCalmShot(s) && !s.expression.includes("面部")) badFormat++;
      if (!s.shotSize.trim()) err(`${label}景别为空。`);
      if (!s.camera.trim()) err(`${label}运镜未单独写（旧版简写），任务包运镜行会缺。`);
      if (!(s.duration >= 1 && s.duration <= 30)) err(`${label}时长 ${s.duration} 秒不合理（单镜最长30秒），时间段会对不上。`);
      else if (s.duration < 5) shortShots++;
      const inten = expressionIntensity(s);
      if (inten >= 4 && !/近景|特写/.test(s.shotSize)) strongWideShots++;
      if (!s.freezeMoment.trim()) noFreeze++;
      if (expressionConflict(s)) exprConflict++;
      if (!s.subtitle.trim()) noSubtitle++;
      else if (s.subtitle.trim().length > (isDialogueProfile(proj) ? 22 : 14)) warn(`${label}后期字幕稿「${s.subtitle.trim()}」偏长（${s.subtitle.trim().length}字），后期手动加字幕建议${isDialogueProfile(proj) ? "一句台词一行、≤20字" : "≤12字"}。`);
      if (!s.sound.trim()) noSound++;
      if (s.scene.trim() && !lockedRefsForShot(s).some((r) => r.label.startsWith("场景"))) noSceneRef++;
      if (!shotDoneAt(s, i)) missingKf++;
      for (const term of styleConflictsIn(`${s.action} ${s.freezeMoment} ${s.shotSize} ${s.camera} ${s.scene} ${s.continuity}`)) {
        err(`风格冲突：${label}写了「${term}」——成片画面统一真实手机拍摄，把动画/CG/影棚类说法改掉再复制。`);
      }
    });
    const groups = groupShots(proj.shots, proj.formatProfile);
    const totalSec = proj.shots.reduce((sum, s) => sum + s.duration, 0);
    const groupSec = groups.reduce((sum, g) => sum + g.seconds, 0);
    if (totalSec !== groupSec) err(`时长对不上：分镜总时长 ${totalSec} 秒，分组累计 ${groupSec} 秒。`);
    const unlocked = proj.assets.filter((a) => a.name.trim() && !a.imageId);
    if (unlocked.length > 0) warn(`有 ${unlocked.length} 项资产还没锁定图（${unlocked.map((a) => a.name).join("、")}），任务包资产清单里不会有它们。`);
    if (badFormat > 0) warn(`有 ${badFormat} 镜神态没写具体面部动作，可点「AI一键补神态+定格瞬间」重写成情绪+面部/身体动作+变化。`);
    if (noFreeze > 0) warn(`有 ${noFreeze} 镜还没填定格瞬间——分镜图只画定格那一瞬间，点「AI一键补神态+定格瞬间」补，或在分镜步逐镜手填。`);
    if (exprConflict > 0) warn(`有 ${exprConflict} 镜神态与无表情标记矛盾——分镜图已以定格瞬间状态为准，建议回分镜步修正神态字段。`);
    if (shortShots > 0 && !isDialogueProfile(proj)) warn(`有 ${shortShots} 镜短于5秒——分镜以5秒、10秒左右长镜为主，能合并成一镜的建议回第5步合并或重新拆，别拆碎镜。`);
    if (strongWideShots > 0) warn(`有 ${strongWideShots} 镜神态强度4-5但景别不是近景/特写——确认脸部表演在这个景别里看得清，看不清就回分镜步推近。`);
    if (proj.shotsScriptSig && proj.shotsScriptSig !== storyboardBasisSig(proj)) warn("剧本/对白表/账本/资产名已改、分镜还没按新版重拆，下游提示词可能对不上，建议回第5步重新拆。");
    groups.forEach((g) => {
      if (g.seconds > 30) err(`第${g.group}组 ${g.seconds} 秒超过单组30秒上限，一次生成不了。`);
      else if (isDialogueProfile(proj) && g.seconds > 12 && g.shots.length > 1) warn(`分组自检：第${g.group}组 ${g.seconds} 秒超过12秒且不是单镜长镜——长片按8–12秒一组生成遵循最好，回第5步拆镜或缩短时长。`);
      else if (g.seconds > 20 && g.shots.length === 1) warn(`第${g.group}组是 ${g.seconds} 秒单镜长镜——只适合单一连续动作，模型可能自行加跳切；任务包已明说 one continuous shot, no cuts，动作多建议拆成约10秒一组。`);
      else if (g.seconds > 20) warn(`第${g.group}组 ${g.seconds} 秒超过20秒——约10秒是提示词遵循最佳区间，动作多建议拆成约10秒一组。`);
    });
    proj.shots.forEach((s, i) => {
      const actionSteps = s.action.split(/→|->/).filter((x) => x.trim()).length;
      if (s.duration >= 15 && actionSteps >= 3) {
        warn(`镜${i + 1}（${shotCode(s, i)}）${s.duration}秒里塞了 ${actionSteps} 段动作——长镜只适合单一连续动作，动作多建议拆到约10秒一镜/一组，提示词遵循更好。`);
      }
    });
    /* 职业对白短剧档自检（v1.5.0）：真实磨损/剧情配角/剧情文字/
       2–4秒短镜一律放行；拦缺说话人、伏笔未回收、连续性矛盾、
       格式不一致、总时长与对白量不匹配。 */
    if (isDramaProfile(proj)) {
      proj.shots.forEach((x, i) => {
        const label = `镜${i + 1}（${shotCode(x, i)}）`;
        const hasLine = Boolean(x.subtitle.trim()) || x.shotType === "对白";
        if (hasLine && !x.speaker.trim()) err(`对白自检：${label}有台词但缺说话人——回第5步给这一镜填说话人（谁说、画内/画外/电话/系统提示），后期配音和口型都靠它。`);
        if (hasLine && x.speaker.trim() && !x.dialogueChannel.trim()) warn(`对白自检：${label}说话人「${x.speaker.trim()}」没标声音位置（画内/画外/电话/系统提示），任务包口型与入画会含糊。`);
        if (x.duration < 2) warn(`对白自检：${label}只有 ${x.duration} 秒——反应/插入镜也建议至少2秒，太短演不完。`);
        if (proj.aspectRatio === "16:9" && /竖屏/.test(x.shotSize)) warn(`格式自检：${label}景别写了「竖屏」，但项目是16:9横屏——改成横屏构图说法，提示词格式才一致。`);
        if (proj.aspectRatio === "9:16" && /横屏/.test(x.shotSize)) warn(`格式自检：${label}景别写了「横屏」，但项目是9:16竖屏——改成竖屏构图说法。`);
      });
      const noType = proj.shots.filter((x) => !x.shotType.trim()).length;
      if (noType > 0) warn(`对白自检：有 ${noType} 镜没标镜头类型（对白/反应/插入/动作/交代），切点节奏不好核对。`);
      const noContinuity = proj.shots.filter((x) => !x.continuityState.trim()).length;
      if (noContinuity > 0) warn(`连续性自检：有 ${noContinuity} 镜没填连续性账本（道具在谁手里/状态/位置、污渍破损、颜色款式、金额数字），跨镜容易穿帮。`);
      // 连续性矛盾：同一账本项的值变了、但本镜动作/衔接没提这个项或交接动作。
      const ledgerOf = (x: Shot): Array<[string, string]> =>
        x.continuityState.split(/[；;]/).map((part) => {
          const m = part.match(/^\s*([^=：:]{1,12})[=：:]\s*(.+)$/);
          return m ? [m[1]!.trim(), m[2]!.trim()] as [string, string] : null;
        }).filter((v): v is [string, string] => Boolean(v));
      const lastLedger = new Map<string, { value: string; shotNo: number }>();
      proj.shots.forEach((x, i) => {
        for (const [key, value] of ledgerOf(x)) {
          const prev = lastLedger.get(key);
          if (prev && prev.value !== value) {
            const explained = `${x.action} ${x.continuity} ${x.freezeMoment}`.includes(key)
              || /给|接|递|放|拿|洒|扣|罚|赚|付|收|扔|破|脏|换|交|送|买|卖/.test(`${x.action} ${x.continuity}`);
            if (!explained) {
              err(`连续性自检：镜${i + 1}（${shotCode(x, i)}）「${key}」从镜${prev.shotNo}的「${prev.value}」变成「${value}」，但这一镜动作/衔接没写交接或变化——要么在动作里写清怎么变的，要么改账本对齐。`);
            }
          }
          lastLedger.set(key, { value, shotNo: i + 1 });
        }
      });
      if (proj.dialogueLines.length === 0) warn("对白自检：对白表还是空的——回第3步生成或手填对白表，分镜和后期配音都以它为准。");
      proj.dialogueLines.forEach((d, i) => {
        if (!d.speaker.trim() || !d.line.trim()) err(`对白自检：对白表第${i + 1}句缺${!d.speaker.trim() ? "说话人" : "台词"}——回第3步补齐再复制。`);
      });
      if (proj.setupPayoffs.length === 0) warn("伏笔自检：伏笔与回收/账本还是空的——对白短剧结尾要回收主要伏笔，回第3步补上。");
      proj.setupPayoffs.forEach((x, i) => {
        if (x.setup.trim() && !x.payoff.trim()) err(`伏笔自检：第${i + 1}条伏笔「${x.setup.trim()}」没有回收——回第3步写清在哪回收、数字/道具状态怎么闭环。`);
      });
      if (proj.shotsDramaSig && proj.shotsDramaSig !== dramaSigOf(proj)) {
        warn("对白表/账本/格式/引擎已改，分镜还是按旧版拆的——已复制的任务包标过期，建议回第5步按新对白表重新拆或逐镜对齐说话人。");
      }
      const dialogueSec = proj.dialogueLines.reduce((sum, d) => sum + (d.seconds || 0), 0);
      if (dialogueSec > 0 && dialogueSec > totalSec) {
        err(`时长自检：对白表预估共约${dialogueSec}秒，超过分镜总时长 ${totalSec} 秒——台词说不完，删句、加快语速标注或加长分镜。`);
      }
      if (Math.abs(totalSec - proj.targetDuration) > Math.max(15, proj.targetDuration * 0.3)) {
        warn(`时长自检：分镜总时长 ${totalSec} 秒与目标约${proj.targetDuration}秒差较多——确认是内容需要，还是回第5步增删镜对齐。`);
      }
    }
    /* 单人生活档自检（v1.6.0）：放行背景路人虚化/剧情文字/短镜/
       插入无角色；拦画内台词缺说话人，提醒穿搭跳变、对白秒数超镜
       时长、分组超长、格式不一致、表情强度分布跑偏。 */
    if (isSoloLifeProfile(proj)) {
      proj.shots.forEach((x, i) => {
        const label = `镜${i + 1}（${shotCode(x, i)}）`;
        const hasLine = Boolean(x.subtitle.trim()) || x.shotType === "对白";
        const offscreen = x.dialogueChannel === "画外" || x.dialogueChannel === "电话" || x.dialogueChannel === "系统提示";
        if (hasLine && !x.speaker.trim()) err(`对白自检：${label}有台词但缺说话人——回第5步填说话人（主角碎碎念/店员画外/电话另一端），后期配音和口型都靠它。`);
        if (hasLine && x.speaker.trim() && !x.dialogueChannel.trim()) warn(`对白自检：${label}说话人「${x.speaker.trim()}」没标声音位置（画内碎碎念/画外/电话），任务包口型与入画会含糊。`);
        if (x.duration < 2) warn(`节奏自检：${label}只有 ${x.duration} 秒——插入/反应镜也建议至少2秒。`);
        if (proj.aspectRatio === "16:9" && /竖屏/.test(x.shotSize)) warn(`格式自检：${label}景别写了「竖屏」，但项目是16:9横屏——改成横屏构图说法。`);
        if (proj.aspectRatio === "9:16" && /横屏/.test(x.shotSize)) warn(`格式自检：${label}景别写了「横屏」，但项目是9:16竖屏——改成竖屏构图说法。`);
        // 对白秒数超镜时长：按约4字/秒估这一镜台词说不说得完。
        const lineChars = x.subtitle.replace(/[，。！？、…·\s]/g, "").length;
        if (hasLine && !offscreen && lineChars > 0 && lineChars / 4 > x.duration + 0.5) {
          warn(`对白自检：${label}台词约${lineChars}字、按正常语速约${Math.ceil(lineChars / 4)}秒，超过这一镜 ${x.duration} 秒——删字、拆到下一镜或加长这一镜。`);
        }
        if (x.shotType === "插入" && lockedRefsForShot(x).some((r) => r.refType.startsWith("角色"))) {
          warn(`插入镜自检：${label}标了插入但带了角色资产——纯食物/道具插入不要带角色，动作/定格里去掉主角名字；确有主角入画就改镜头类型。`);
        }
      });
      const noType = proj.shots.filter((x) => !x.shotType.trim()).length;
      if (noType > 0) warn(`节奏自检：有 ${noType} 镜没标镜头类型（对白/反应/插入/动作/交代），主镜+插入的节奏不好核对。`);
      const noContinuity = proj.shots.filter((x) => !x.continuityState.trim()).length;
      if (noContinuity > 0) warn(`连续性自检：有 ${noContinuity} 镜没填连续性账本（穿搭状态+标志色配饰+道具食物状态），换装和道具容易穿帮。`);
      // 穿搭跳变：相邻镜穿搭词变化且无换装交代。
      const outfitOf = (x: Shot): string => {
        const m = x.continuityState.match(/穿搭\s*[=：:]\s*([^；;]+)/);
        return m?.[1]?.trim() ?? "";
      };
      for (let i = 1; i < proj.shots.length; i++) {
        const prev = outfitOf(proj.shots[i - 1]!), cur = outfitOf(proj.shots[i]!);
        if (prev && cur && prev !== cur
          && !/换|穿上|脱下|摘下|戴上|披上|套上|回家|到家|进门/.test(`${proj.shots[i]!.action} ${proj.shots[i]!.continuity} ${proj.shots[i]!.freezeMoment}`)) {
          warn(`穿搭自检：镜${i + 1}穿搭从「${prev}」变成「${cur}」，但这一镜没写换装交代——在动作/衔接里写清怎么换的，或改账本对齐；标志色配饰要贯穿全片。`);
        }
      }
      if (proj.dialogueLines.length === 0) warn("对白自检：对白表还是空的——回第3步生成或手填碎碎念/画外音对白表（对方反应可空）。");
      proj.dialogueLines.forEach((d, i) => {
        if (!d.speaker.trim() || !d.line.trim()) err(`对白自检：对白表第${i + 1}句缺${!d.speaker.trim() ? "说话人" : "台词"}——回第3步补齐再复制。`);
      });
      if (proj.shotsDramaSig && proj.shotsDramaSig !== dramaSigOf(proj)) {
        warn("对白表/账本/格式/引擎已改，分镜还是按旧版拆的——已复制的任务包标过期，建议回第5步按新对白表重新拆或逐镜对齐。");
      }
      const dialogueSec = proj.dialogueLines.reduce((sum, d) => sum + (d.seconds || 0), 0);
      if (dialogueSec > 0 && dialogueSec > totalSec) {
        err(`时长自检：对白表预估共约${dialogueSec}秒，超过分镜总时长 ${totalSec} 秒——碎碎念说不完，删句或加长分镜。`);
      }
      if (Math.abs(totalSec - proj.targetDuration) > Math.max(15, proj.targetDuration * 0.3)) {
        warn(`时长自检：分镜总时长 ${totalSec} 秒与目标约${proj.targetDuration}秒差较多——确认是内容需要，还是回第5步增删镜对齐。`);
      }
      if (soloFixedChainHit(proj.script) && proj.soloEngine.primary !== "small-desire") {
        warn("结构提醒：剧本明显套了「采购→回家→吃饭→洗碗/代价」固定链，但本集引擎不是「小欲望仪式」——确认这是有意为之，还是回第3步换个引擎重新生成（只提醒，不拦复制；手写内容同样不拦）。");
      }
      const strong = proj.shots.filter((x) => expressionIntensity(x) >= 4).length;
      if (proj.shots.length >= 6 && strong > proj.shots.length / 3) {
        warn(`表情分布提醒：${strong}/${proj.shots.length} 镜强度4–5——单人生活档大半是1–2档微表情、高潮3档、5档只留真笑点（题材分布，不是克制）；确认不是每镜都在瞪眼张嘴。`);
      }
    }
    /* 剧本/分镜最佳实践自检（v1.4.0）：钩子/新信息/景别曲线/兑现/
       节奏密度/抽象词，只提醒不拦复制（语义判断最终靠人确认）。 */
    const sizeCat = (shotSize: string): string =>
      /特写/.test(shotSize) ? "特写" : /近景/.test(shotSize) ? "近景"
      : /中景/.test(shotSize) ? "中景" : /全景|远景/.test(shotSize) ? "全景" : "未标景别";
    const first = proj.shots[0];
    if (first) {
      const greeting = /大家好|平凡的一天|早上起床|刷牙洗脸|新的一天开始/.test(`${first.action} ${first.freezeMoment} ${first.subtitle}`);
      const weakHook = sizeCat(first.shotSize) === "全景" && expressionIntensity(first) <= 1 && isCalmShot(first);
      if (greeting && !isSoloLifeProfile(proj)) warn("首镜像打招呼式铺垫——钩子要在0-3秒成立：第一帧主体+冲突暗示+视觉钩子（结果前置/矛盾反差/未完成动作/具体数字/视觉异常/直视镜头选一种），回第5步改首镜。");
      else if (weakHook) warn("首镜是全景+平静无表情，钩子可能不成立——确认0-3秒内主体和冲突一眼可读、静音也能看懂；看不清就推近景别或把冲突画面提前到首镜。");
    }
    let repeatShots = 0;
    for (let i = 1; i < proj.shots.length; i++) {
      const a = proj.shots[i - 1]!, b = proj.shots[i]!;
      const sameScene = Boolean(a.scene.trim() && a.scene.trim() === b.scene.trim());
      const sameSize = sizeCat(a.shotSize) === sizeCat(b.shotSize);
      const aWords = new Set(a.action.split(/[，。、→\s]+/).filter((w) => w.length >= 3));
      const bWords = b.action.split(/[，。、→\s]+/).filter((w) => w.length >= 3);
      const overlap = bWords.length > 0 ? bWords.filter((w) => aWords.has(w)).length / bWords.length : 0;
      if (sameScene && sameSize && overlap >= 0.6) repeatShots++;
    }
    if (repeatShots > 0) warn(`有 ${repeatShots} 处相邻镜同场景同景别且动作高度重复——每镜必须有新信息或视觉变化（新动作/新表情/新道具状态/新空间），同画面换说法重复的建议合并或改递进。`);
    if (proj.shots.length >= 3) {
      const cats = proj.shots.map((x) => sizeCat(x.shotSize));
      let run = 1, maxRun = 1;
      for (let i = 1; i < cats.length; i++) { run = cats[i] === cats[i - 1] ? run + 1 : 1; maxRun = Math.max(maxRun, run); }
      if (maxRun >= 3) warn(`景别曲线单调：连续 ${maxRun} 镜同景别——全景交代→中景动作→近景/特写情绪高潮要有收放变化，确认不是有意固定机位就回第5步换景别或机位角度。`);
    }
    const last = proj.shots[proj.shots.length - 1];
    if (first && last && proj.shots.length >= 2) {
      const loopLike = Boolean(first.scene.trim() && first.scene.trim() === last.scene.trim()
        && sizeCat(first.shotSize) === sizeCat(last.shotSize));
      const interact = /[？?]/.test(last.subtitle) || /你们|评论|该不该|选哪个|站哪边/.test(`${last.subtitle} ${last.action}`);
      if (!loopLike && !interact && expressionIntensity(last) <= 1) {
        warn("结尾看不出兑现/循环/互动落点——确认钩子提出的问题在尾镜画面上回答了（承诺与兑现对等），或尾镜构图姿势呼应首镜形成循环、或留具体问题引评论。");
      }
    }
    const narrativePoints = proj.shots.reduce((sum, x) =>
      sum + Math.max(1, x.action.split(/→|->/).filter((y) => y.trim()).length), 0);
    const densityRange = isDialogueProfile(proj) ? (totalSec <= 75 ? [14, 24] : totalSec <= 105 ? [20, 34] : [26, 44]) : totalSec <= 18 ? [4, 6] : totalSec <= 40 ? [7, 10] : totalSec <= 65 ? [10, 15] : null;
    if (densityRange && narrativePoints < densityRange[0]!) {
      warn(`节奏密度偏低：总时长 ${totalSec} 秒只有约 ${narrativePoints} 个叙事点（参考 ${densityRange[0]}-${densityRange[1]} 个）——${isSoloLifeProfile(proj) ? "生活档靠碎碎念、食物道具插入和反应推进，加插入/反应镜或缩短总时长。" : isDramaProfile(proj) ? "对白短剧靠台词与反应推进，加对白/反应/插入镜或缩短总时长。" : "不用切碎镜，往长镜里加递进动作点/反应点，或缩短总时长。"}`);
    } else if (densityRange && narrativePoints > densityRange[1]! + 3) {
      warn(`节奏密度偏高：总时长 ${totalSec} 秒塞了约 ${narrativePoints} 个叙事点（参考 ${densityRange[0]}-${densityRange[1]} 个）——动作可能演不完，合并同类点或拆成约10秒一组。`);
    }
    const ABSTRACT_TERMS = ["沉思", "若有所思", "很开心", "非常开心", "心情复杂", "氛围感拉满", "陷入回忆", "百感交集"];
    const abstractHits = proj.shots
      .map((x, i) => ({ i, terms: ABSTRACT_TERMS.filter((t) => `${x.action} ${x.freezeMoment}`.includes(t)) }))
      .filter((x) => x.terms.length > 0);
    if (abstractHits.length > 0) {
      warn(`抽象词：${abstractHits.map((x) => `镜${x.i + 1}「${x.terms.join("、")}」`).join("，")}——剧本与分镜禁拍不出来的描述，换成具体动作/姿势/道具状态（情绪写进神态字段并落到面部身体动作）。`);
    }
    if (noSceneRef > 0) warn(`有 ${noSceneRef} 镜的场景没有对应的已锁定场景资产，分镜图/视频只能靠文字场景。`);
    if (missingKf > 0) warn(`有 ${missingKf} 镜分镜图还没检测到已保存，任务包按确定路径引用，生成前先确认文件在。`);
    if (noSubtitle > 0) warn(`有 ${noSubtitle} 镜没写后期字幕稿（确定后期不加字幕可以忽略）。`);
    if (noSound > 0) warn(`有 ${noSound} 镜没写后期声音稿（确定后期不配声音可以忽略）。`);
    /* 无声无字幕拦截：扫每组实际干净生成提示词，残留台词引号/
       叫声歌声配音/字幕文字要求就拦住（后期稿只许留在操作说明）。 */
    groups.forEach((g) => {
      for (const hit of silentConflictsIn(cleanPromptOf(groupTaskText(g.group)))) {
        err(`无声无字幕自检：第${g.group}组干净生成提示词${hit.shotNo ? `镜${hit.shotNo}` : ""}出现「${hit.term}」——生成成片不要任何角色声音和字幕，台词/歌词/叫声/字幕只能留在操作说明的后期稿里。回第5步把这一镜动作/神态/衔接改成只写看得见的张嘴、表情和动作（不写出声、不写字幕要求）再复制。`);
      }
    });
    return issues;
  };

  /* 分镜图提示词（精简版）：拆两段——给助手的操作说明极短；
     生图提示词只含定格瞬间、本镜实际用到的资产、构图、单一神态、
     身份照参考图一句、9:16无文字、简短负向词。不带剧本全文、
     字幕/声音/时长/衔接、动作链。 */
  const keyframePrompt = (shot: Shot, index: number): string => {
    if (!proj) return "";
    const refs = lockedRefsForShot(shot);
    const solo = isSoloLifeProfile(proj);
    const hasRoleRef = refs.some((r) => r.refType.startsWith("角色"));
    const pureInsert = shot.shotType === "插入" && !hasRoleRef;
    const lines = [
      "【给助手的操作说明】",
      `读下面参考图文件，图生图生成2张候选发我选，不要替我选；我选定后再保存为 ${keyframePathOf(shot, index)} 并告诉我已保存；读不到任一文件就停下告诉我，不要凭空生成。只读列出的文件，没列的资产不要读、不要画。`,
      "参考图：",
      ...(refs.length > 0
        ? refs.map((r) => `- ${r.code} ${r.label}：${r.path}`)
        : ["- （暂无锁定素材文件，先回工作台资产锁定步锁定并交给助手保存）"]),
      "",
      "【生图提示词】",
      `定格瞬间：${cleanVisibleText(freezeMomentOf(shot) || shot.action)}。只画这一个瞬间、一个场景，不要拼贴分屏。`,
      `参考资产：${refs.map((r) => `${r.code} ${r.label}`).join("、") || "（无）"}。${hasRoleRef ? "角色三视图取对应角度，不要把多个角度画进同一张；" : ""}没列的道具不要出现。`,
      solo
        ? `构图：${shot.shotSize || "中景"}，${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏" : "竖屏"}，主体清晰居中、画面下方留字幕安全区。${SOLO_LIFE_STYLE}`
        : isDramaProfile(proj)
        ? `构图：${shot.shotSize || "中景"}，${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏（用横向空间交代地点与人物关系，建筑/街道可低角度显高度差）" : "竖屏"}，主体占比明确、不贴边，画面下方预留字幕安全区。${phoneFramingOf(shot)}${REAL_LOCATION_STYLE}`
        : `构图：${shot.shotSize || "中景"}，9:16竖屏，主体占比明确、不贴边，画面下方预留字幕安全区（关键表情和动作不要落在最底部）。${phoneFramingOf(shot)}${REAL_PHONE_STYLE}`,
      ...(pureInsert
        ? ["插入主体特写：只画定格瞬间里的食物/道具/环境本身，质感细节拍满（热气、纹理、光泽），画面里不要出现任何角色、爪子或人影。"]
        : [`神态：${cleanVisibleText(freezeExpressionState(shot))}。`]),
      ...(isDialogueProfile(proj) && shot.continuityState.trim()
        ? [`本镜连续性（只带这一镜的）：${cleanVisibleText(shot.continuityState.trim())}。${solo ? "穿搭状态、标志色配饰、道具食物状态照此" : "道具持有者、位置、污渍破损、颜色款式、金额数字照此"}，不要无故复原或换样。`]
        : []),
      ...(isDialogueProfile(proj) && !pureInsert && (shot.speaker.trim() || shot.dialogueChannel.trim())
        ? [`入画与口型：${shot.speaker.trim() || "主角"}${shot.dialogueChannel ? `（${shot.dialogueChannel}）` : ""}${shot.dialogueChannel === "画外" || shot.dialogueChannel === "电话" || shot.dialogueChannel === "系统提示" ? (solo ? "——说话人不露脸，画面给主角听的反应；店员/路人只出声不入画" : "——这一镜不露脸，只按定格瞬间露手部/背影或完全不入画，听者反应是画面主体") : "——嘴巴停在张嘴表演的定格状态"}${solo ? "；公共场所背景路人只许远景虚化、不互动" : "；剧情配角只露定格瞬间写明的部分（手部/腿部/背影），不多加无关人物"}。`]
        : []),
      ...(pureInsert
        ? ["物件照参考图：食物/道具/场景严格照参考图；招牌/包装等剧情文字照资产、清晰可读、不可镜像乱码；no subtitles, no captions, no watermark, no unrelated text。"]
        : [solo
          ? "身份照参考图：毛色、体型、眼色、标志色配饰、场景、道具严格照参考图；表情动作按神态与定格瞬间演。招牌/包装剧情文字照资产、不可镜像乱码；no subtitles, no captions, no watermark, no unrelated text，无近景无关人物抢镜，爪子耳朵尾巴完整。"
          : isDramaProfile(proj)
            ? "身份照参考图：毛色、体型、眼色、穿戴装束、场景、道具严格照参考图；表情和动作按上面的神态与定格瞬间演。招牌/箱体Logo等剧情文字照资产、清晰可读、不可镜像乱码；no subtitles, no captions, no watermark, no unrelated text，无多余无关人物，爪子耳朵尾巴完整。"
            : "身份照参考图：毛色、体型、眼色、配饰、场景、道具严格照参考图；表情和动作按上面的神态与定格瞬间演。no subtitles, no captions, no on-screen text, no watermark, no logo，画面里没有任何文字，无多余动物和人物，爪子耳朵尾巴完整。"]),
      `负向词：${solo ? SOLO_NEGATIVE : isDramaProfile(proj) ? DRAMA_NEGATIVE : NEGATIVE}, changed identity, different pet, extra animals, collage, split screen`,
    ];
    return lines.join("\n");
  };

  /* 视频任务包（v1.3.0，按 Muse Video 2 官方提示词写法重构）：
     拆两段——【给助手的操作说明】放附件顺序/@ImageN 标签对应、
     后期配音与字幕稿等制片备注（这些不进生成提示词，否则会被渲染进视频）；
     【视频生成提示词】是干净的、只描述看得见的正文（成片无声无字幕），按骨架
     顺序写：格式（时长/9:16）→场景光线风格（真实手机拍摄）→主体与
     参考绑定（名字 from @ImageN）→定时动作（几秒到几秒，不写「节拍」）
     →景别运镜→画面文字（no subtitles/no captions/no on-screen
     text/no watermark）→声音（最后，silent audio track：no speech,
     no singing, no dialogue, no voiceover, no animal sounds/no
     meowing, no music）。无声无字幕（v1.4.2）：台词/歌词/叫声/字幕
     只留在操作说明的后期稿，唱歌/说话方向干净提示词只保留张嘴
     口型表演、不写台词引号、不出声。
     参考图逐张命名并说明用途，标签按附件顺序从 1 计数、大小写敏感，
     只列实际附件：角色三视图→场景→道具→每镜分镜图（开场帧）。
     负向词精简到关键几项，风格靠正向真实手机拍摄描述立住。 */
  interface VideoAttachment {
    label: string; code: string; name: string; kind: string; path: string; purpose: string;
  }
  const videoAttachments = (groupShotsList: Shot[]): VideoAttachment[] => {
    if (!proj) return [];
    const kindOrder: Record<string, number> = { "角色": 0, "场景": 1, "道具": 2 };
    const byCode = new Map<string, Omit<VideoAttachment, "label">>();
    for (const shot of groupShotsList) {
      for (const ref of lockedRefsForShot(shot)) {
        if (byCode.has(ref.code)) continue;
        const kind = ref.refType.startsWith("角色") ? "角色" : ref.refType.startsWith("场景") ? "场景" : "道具";
        const name = ref.label.replace(/·三视图$/, "").replace(/^(场景|道具)·/, "");
        byCode.set(ref.code, {
          code: ref.code, name, kind, path: ref.path,
          purpose: kind === "角色"
            ? "主角形象来源（三视图合图：同一只的正面/侧面/背面，照它查毛色花纹与标志性解剖特征）"
            : kind === "场景"
              ? "场景（整场发生在这个真实空间里，布局/家具/光线照图）"
              : "道具（外观照图，逐镜保持连续性）",
        });
      }
    }
    const assets = [...byCode.values()].sort((a, b) =>
      (kindOrder[a.kind] ?? 9) - (kindOrder[b.kind] ?? 9) || a.code.localeCompare(b.code));
    const keyframes: Array<Omit<VideoAttachment, "label">> = [];
    for (const shot of groupShotsList) {
      const index = proj.shots.indexOf(shot);
      if (!shotDoneAt(shot, index)) continue;
      keyframes.push({
        code: shotCode(shot, index), name: `镜${index + 1}分镜图`, kind: "分镜图",
        path: keyframePathOf(shot, index),
        purpose: `镜${index + 1}开场帧（这一镜从这张图的构图/姿势/光线开始）`,
      });
    }
    return [...assets, ...keyframes].map((a, i) => ({ ...a, label: `@Image${i + 1}` }));
  };

  const shotVideoPrompt = (
    shot: Shot, index: number, startSec: number,
    attachments: VideoAttachment[], nextShot?: Shot, isFirstInGroup = false,
  ): string => {
    if (!proj) return "";
    const byCode = new Map(attachments.map((a) => [a.code, a]));
    const kf = byCode.get(shotCode(shot, index));
    const shotRefs = lockedRefsForShot(shot);
    const sceneRef = shotRefs.find((r) => r.refType.startsWith("场景"));
    const sceneAtt = sceneRef ? byCode.get(sceneRef.code) : undefined;
    const propAtts = shotRefs
      .filter((r) => r.refType.startsWith("道具"))
      .map((r) => byCode.get(r.code))
      .filter((a): a is VideoAttachment => Boolean(a));
    const voice = directionDef(proj.direction)?.voice;
    const solo = isSoloLifeProfile(proj);
    const pureInsert = shot.shotType === "插入"
      && !shotRefs.some((r) => r.refType.startsWith("角色"));
    const cleanVisible = cleanVisibleText;
    const sameScene = Boolean(nextShot && shot.scene && nextShot.scene
      && (shot.scene === nextShot.scene || shot.scene.includes(nextShot.scene) || nextShot.scene.includes(shot.scene)));
    const transition = !nextShot
      ? "收尾停在运镜落点的姿势和位置上，动作完整收住。"
      : sameScene
        ? `在动作完成/视线移动处自然切到下一镜（${nextShot.shotSize || "中景"}），切镜前后姿势、道具状态、光线连续。`
        : `在动作完成/出画处切到下一镜的「${nextShot.scene || "下一场景"}」（${nextShot.shotSize || "中景"}），形象与光线氛围保持一致。`;
    return [
      `Shot ${index + 1}（${startSec}–${startSec + shot.duration}秒，${shot.shotSize || "中景"}）${kf ? `：${isFirstInGroup ? "clip opens on" : `Shot ${index + 1} opens on`} ${kf.label}——从这张开场帧的构图、姿势和光线开始演，中间状态在约${startSec + Math.round(shot.duration / 2)}秒到达动作中段` : ""}。`,
      sceneAtt && `场景：「${sceneAtt.name}」from ${sceneAtt.label}，the whole scene takes place in ${sceneAtt.label}（整镜都发生在这个真实空间里，布局家具光线照图）。`,
      `动作（${startSec}–${startSec + shot.duration}秒内按先后发生）：${cleanVisible(shot.action)}`,
      pureInsert
        ? "插入特写：只拍食物/道具/环境本身的质感细节（热气、纹理、光泽），画面里不要出现任何角色或爪子。"
        : shot.expression.trim()
        ? `神态表演：${cleanVisible(shot.expression.trim())}。${isCalmShot(shot)
          ? "全程平静自然：眼神放松或专注、呼吸平稳、偶尔自然眨眼，身体姿态随动作变化。"
          : `变化在动作触发点上发生，眉眼、眼神、嘴巴、脸颊、歪头、胡须、耳位、手势和身体姿态演到位，落点停在「${expressionEmotion(shot)}」${nextShot ? `，接向下一镜「${expressionEmotion(nextShot)}」` : ""}。`}`
        : "神态表演：按动作和剧情正常演这一刻的情绪与身体动作。",
      propAtts.length > 0 && `道具连续性：${propAtts.map((a) => `「${a.name}」from ${a.label}`).join("、")}——${isFirstInGroup ? "本镜开头它们的状态照开场帧与动作" : "本镜开头它们的状态与上一镜结尾一致"}（位置/拿法/完好程度按动作），全程在画面里保持同一件、同一状态，状态变化只按动作发生，不消失、不换样、不无故复原。`,
      isDialogueProfile(proj) && shot.continuityState.trim() && `连续性账本（本镜）：${cleanVisible(shot.continuityState.trim())}——${solo ? "穿搭状态、标志色配饰、道具食物状态" : "持有者、位置、污渍破损、颜色款式、金额数字"}全程照此，变化只按动作发生，不无故复原。`,
      isDialogueProfile(proj) && !pureInsert && (shot.speaker.trim() || shot.shotType.trim()) && `口型与入画：${shot.shotType ? `这一镜是${shot.shotType === "对白" ? "口型镜" : `${shot.shotType}镜`}；` : ""}${shot.speaker.trim() ? `口型主体「${shot.speaker.trim()}」${shot.dialogueChannel ? `（${shot.dialogueChannel}）` : ""}` : "无口型主体"}${shot.dialogueChannel === "画外" || shot.dialogueChannel === "电话" || shot.dialogueChannel === "系统提示" ? (solo ? "不露脸：画面给主角听的反应，店员/路人只出声不入画" : "不露脸：只按动作露手部/背影或不入画，画面给听者反应，嘴巴不出现") : "嘴巴在这一镜时长内按句长自然开合、停顿、换气，表情随情绪演"}；全程不出任何声音。${solo ? "公共场所背景路人只许远景虚化、不互动、不抢镜。" : "剧情配角只露动作写明的部分（手部/腿部/背影），不多加无关人物。"} `,
      shot.camera.trim() && `景别运镜：${cleanVisible(shot.shotSize || "中景")}；${cleanVisible(shot.camera.trim())}（一个时间段一个清晰运镜，与动作匹配：快速动作时运镜放稳放宽保细节，大动作不配过快运镜；画面下方留字幕安全区、保持空净）。`,
      solo
        ? `衔接切镜：${shot.continuity ? `${cleanVisible(shot.continuity)}；` : ""}${transition}`
        : shot.continuity && `衔接：${cleanVisible(shot.continuity)}`,
      !solo && `切镜：${transition}`,
      voice && !isDialogueProfile(proj) && `口型表演（无声）：这一镜嘴巴按${voice === "sing" ? "演唱" : "交谈"}的节奏自然开合、停顿、换气，表情和身体律动随情绪演，像正在${voice === "sing" ? "表演一首歌" : "和人交谈"}；但全程不出任何声音，不要发出人声。`,
    ].filter(Boolean).join("\n");
  };

  const groupTaskText = (group: number): string => {
    if (!proj) return "";
    const groups = groupShots(proj.shots, proj.formatProfile);
    const g = groups.find((x) => x.group === group);
    if (!g) return "";
    const starts: number[] = [];
    g.shots.reduce((acc, shot) => { starts.push(acc); return acc + shot.duration; }, 0);
    const attachments = videoAttachments(g.shots);
    const roleAtts = attachments.filter((a) => a.kind === "角色");
    const sceneAtts = attachments.filter((a) => a.kind === "场景");
    const missingKf = g.shots.filter((shot) => !shotDoneAt(shot, proj.shots.indexOf(shot)));
    const voice = directionDef(proj.direction)?.voice;
    // 后期稿（v1.4.2）：台词/歌词/叫声/字幕只进操作说明，供用户
    // 后期手动配声音和字幕；干净生成提示词里一个字都不出现。
    const lines: string[] = [
      `《${projectTitle}》第${group}组视频生成任务（${isDialogueProfile(proj) ? `${profileLabelOf(proj)} ${proj.aspectRatio}，全片约${proj.targetDuration}秒` : "抖音9:16萌宠短视频"}，整组一条视频，约${g.seconds}秒）`,
      "",
      "【给助手的操作说明】（这一段不要粘进视频生成提示词）",
      `项目素材目录：${projectDir(projectId)}。分镜签名 ${groupSig(group)}——剧本或分镜改过后这份任务包作废，以工作台最新复制的为准。`,
      "生成时按下面顺序把参考图作为附件附上，顺序不能乱：提示词里的 @Image1、@Image2…按附件顺序从1计数、大小写敏感，只对应下面实际列出的附件；没列的资产不要附、不要画。读不到任一文件就停下告诉我，不要凭空生成。",
      ...(attachments.length > 0
        ? attachments.map((a) => `- ${a.label} = ${a.code} [${a.kind}]「${a.name}」— ${a.purpose}：${a.path}`)
        : ["- （暂无可附的锁定资产/分镜图文件，先回工作台锁定资产、生成分镜图并交给助手保存）"]),
      ...(missingKf.length > 0
        ? [`注意：${missingKf.map((shot) => `${shotCode(shot, proj.shots.indexOf(shot))} 镜${proj.shots.indexOf(shot) + 1}`).join("、")}的分镜图还没检测到已保存，这几镜没有开场帧附件；先回分镜图步生成保存，或确认不用开场帧再生成。`]
        : []),
      isDialogueProfile(proj)
        ? (g.seconds > 12
          ? `时长提醒：本组 ${g.seconds} 秒是单镜长镜（长片已按8–12秒分组，超12秒的只有单镜本身）——只适合单一连续动作，模型可能自行加跳切；提示词已写明开场帧。`
          : `时长说明：本组 ${g.seconds} 秒（长片按8–12秒一组、按场景/动作单元断组），约10秒是提示词遵循最佳区间。`)
        : g.seconds > 20
          ? `时长提醒：本组 ${g.seconds} 秒超过20秒，模型可能自行加跳切；提示词已逐镜写明开场帧与切镜点。若这一组其实是单一连续动作想一镜到底，生成时把格式行改成 one continuous shot, no cuts 并删掉切镜行；动作很多时建议回工作台拆成约10秒一组（约10秒是提示词遵循最佳区间）。`
          : "时长说明：约10秒是提示词遵循最佳区间；长镜只适合单一连续动作，动作多的一组建议拆成约10秒一组生成。",
      isSoloLifeProfile(proj)
        ? "无声无字幕说明（重要）：生成的视频不要任何角色声音——碎碎念、画外音、叫声、旁白、音乐全不要，画面只保留张嘴口型表演与反应、不出声；不要字幕和无关画面文字，招牌/包装等剧情文字照资产、不可镜像乱码。碎碎念/画外音配音、字幕和环境声由我后期手动配。下面的对白与后期稿不要粘进生成提示词、不要附声音参考、不要让模型配音或上字幕；生成提示词已写 silent audio track + no subtitles。"
        : isDramaProfile(proj)
          ? "无声无字幕说明（重要）：生成的视频不要任何角色声音——对白、叫声、旁白、音乐全不要，画面只保留张嘴口型表演与反应、不出声；不要字幕和无关画面文字，招牌/箱体Logo等剧情文字照资产、不可镜像乱码。多角色配音、字幕、金额特效和环境声由我后期手动配。下面的对白与后期稿不要粘进生成提示词、不要附声音参考、不要让模型配音或上字幕；生成提示词已写 silent audio track + no subtitles。"
        : `无声无字幕说明（重要）：生成的视频不要任何角色声音——萌宠叫声、说话、唱歌、旁白、音乐全不要${voice ? "，唱歌/说话方向也一样，画面只保留张嘴口型表演、不出声" : ""}；也不要字幕和任何画面文字。各种角色的声音和字幕由我后期手动配。下面的后期稿不要粘进生成提示词、不要附声音参考、不要让模型配音或上字幕；生成提示词已写 silent audio track + no subtitles。`,
      isSoloLifeProfile(proj)
        ? `背景（制片备注，不要粘进提示词）：全组情绪弧线 ${g.shots.map((s) => expressionEmotion(s)).join(" → ")}；单人生活档，单主角碎碎念+店员路人画外音、公共场所背景路人远景虚化；标志色配饰与穿搭状态照连续性账本，剧情文字照参考资产。${proj.setupPayoffs.length > 0 ? `道具账本：${proj.setupPayoffs.map((x) => `「${x.setup}」→「${x.payoff}」${x.ledger ? `（${x.ledger}）` : ""}`).join("；")}。` : ""}`
        : isDramaProfile(proj)
          ? `背景（制片备注，不要粘进提示词）：全组情绪弧线 ${g.shots.map((s) => expressionEmotion(s)).join(" → ")}；职业对白短剧，社会配角以画外音/电话/手部/背影出现、不提主人身份；穿戴身份与剧情文字照参考资产不变，表情动作按每镜神态演。${proj.setupPayoffs.length > 0 ? `伏笔账本：${proj.setupPayoffs.map((x) => `埋「${x.setup}」→收「${x.payoff}」${x.ledger ? `（${x.ledger}）` : ""}`).join("；")}。` : ""}`
        : `背景（制片备注，不要粘进提示词）：全组情绪弧线 ${g.shots.map((s) => expressionEmotion(s)).join(" → ")}；萌宠像人一样过完整人类生活、独立自主，镜头后的人不入画、不提主人身份；身份（毛色花纹/体型/眼色/配饰）照参考图不变，表情动作按每镜神态演，演错演没算失败重做。`,
      isDialogueProfile(proj)
        ? "逐句对白与口型时序（制片备注，我后期手动配音加字幕，不要粘进提示词）："
        : "后期配音与字幕稿（制片备注，我后期手动配声音和字幕，不要粘进提示词）：",
      ...g.shots.map((shot, i) => isDialogueProfile(proj)
        ? `- ${starts[i] ?? 0}–${(starts[i] ?? 0) + shot.duration}秒${shot.shotType ? ` [${shot.shotType}镜]` : ""}：${shot.speaker.trim() || "（未填说话人）"}${shot.dialogueChannel ? `（${shot.dialogueChannel}${shot.dialogueChannel === "画内" ? "，露嘴对口型" : "，不露嘴"}）` : ""}「${shot.subtitle || "（无台词）"}」${shot.sound.trim() ? `；环境声/拟音：${shot.sound.trim()}` : ""}${shot.continuityState.trim() ? `；连续性：${shot.continuityState.trim()}` : ""}`
        : `- ${starts[i] ?? 0}–${(starts[i] ?? 0) + shot.duration}秒：字幕${voice ? "/台词歌词" : ""}「${shot.subtitle || "（无）"}」${shot.sound.trim() ? `；声音：${shot.sound.trim()}` : "；声音：（无）"}`),
      ...(isDialogueProfile(proj) && proj.dialogueLines.length > 0
        ? [`对白表全文（制片备注，后期配音以此为准，不要粘进提示词）：${proj.dialogueLines.map((d, i) => `${i + 1}.${d.speaker}（${d.channel}，约${d.seconds}秒${d.lipSync ? "，露嘴" : "，不露嘴"}）「${d.line}」${d.reaction ? `→反应：${d.reaction}` : ""}`).join("；")}`]
        : []),
      "生成后把成片发我，我上传回工作台归档。",
      "",
      "【视频生成提示词】（整段复制给 Muse Video 2，附件按上面顺序）",
      isDialogueProfile(proj)
        ? `格式：${proj.aspectRatio}${proj.aspectRatio === "16:9" ? "横屏" : "竖屏"}视频，约${g.seconds}秒，整组一条视频，共${g.shots.length}个镜头按下面时间段顺序切镜（切点落在动作与表情反应上，短镜也要切干净）。只描述画面里看得见的；成片无声、无字幕。`
        : `格式：9:16竖屏视频，约${g.seconds}秒，整组一条视频${g.shots.length === 1 ? "，one continuous shot, no cuts（一镜到底，不切镜）" : `，共${g.shots.length}个镜头按下面时间段顺序切镜`}。只描述画面里看得见的；成片无声、无字幕。`,
      `场景光线风格：${isSoloLifeProfile(proj) ? SOLO_LIFE_VIDEO_STYLE : isDramaProfile(proj) ? REAL_LOCATION_VIDEO_STYLE : REAL_PHONE_VIDEO_STYLE}`,
      ...(isSoloLifeProfile(proj) ? [] : sceneAtts.length === 1
        ? [`场景绑定：「${sceneAtts[0]!.name}」from ${sceneAtts[0]!.label}，the whole scene takes place in ${sceneAtts[0]!.label}（真实空间本身，不是海报、屏幕或背景板）。`]
        : sceneAtts.length > 1
          ? [`场景绑定：${sceneAtts.map((a) => `「${a.name}」from ${a.label}`).join("；")}——每一镜整镜发生在它下面标明的那个场景图里（真实空间本身，不是海报、屏幕或背景板）。`]
          : []),
      ...(roleAtts.length > 0
        ? roleAtts.map((a) => isSoloLifeProfile(proj)
            ? `主体：「${a.name}」from ${a.label}——同一只真实萌宠，毛色花纹、眼色、体型和标志色配饰严格照三视图；一个人过日子，表情动作按每镜神态演（大半微表情、高潮才放大）。`
            : isDramaProfile(proj)
              ? `主体：「${a.name}」from ${a.label}——同一只真实萌宠，毛色花纹、眼色、体型和穿戴装束（职业装/帽子/背带/随身箱包及Logo文字）严格照穿戴版三视图，正/侧/背一致、文字不可镜像乱码；像人一样工作生活，表情和动作按每镜神态演。`
              : `主体：「${a.name}」from ${a.label}——同一只真实萌宠，毛色花纹、眼色、配饰和体型比例严格照三视图（正/侧/背查花纹与标志性解剖特征），像人一样生活行动，表情和动作按每镜神态演，该夸张就夸张、该平静就平静。`)
        : [isSoloLifeProfile(proj) && g.shots.every((x) => x.shotType === "插入")
            ? "主体：这一组是纯插入镜，只拍食物/道具/环境特写，不出现任何角色。"
            : "主体：同一只真实萌宠，像人一样生活行动，表情和动作按每镜神态演。"]),
      isSoloLifeProfile(proj) ? SOLO_NO_TEXT_LINE : isDramaProfile(proj) ? DRAMA_NO_TEXT_LINE : NO_TEXT_LINE,
      "",
    ];
    g.shots.forEach((shot, i) => {
      lines.push(shotVideoPrompt(shot, proj.shots.indexOf(shot), starts[i] ?? 0, attachments, g.shots[i + 1], i === 0));
      lines.push("");
    });
    lines.push(SILENT_AUDIO_LINE);
    lines.push(isSoloLifeProfile(proj)
      ? "Avoid: subtitles, captions, watermark, unrelated text, mirrored text, garbled lettering, speech, singing, dialogue, voiceover, narration, animal sounds, meowing, barking, music, changed identity, changed signature accessory, abrupt morphing, close-up unrelated people, people stealing focus, shabby, worn, dirty, cluttered, dim."
      : isDramaProfile(proj)
        ? "Avoid: subtitles, captions, watermark, unrelated text, mirrored text, garbled lettering, speech, singing, dialogue, voiceover, narration, animal sounds, meowing, barking, music, changed identity, changed outfit, abrupt morphing, extra unrelated people."
      : "Avoid: subtitles, captions, on-screen text, watermark, logo, speech, singing, dialogue, voiceover, narration, animal sounds, meowing, barking, music, changed identity, abrupt morphing, shabby, worn, dirty, cluttered, dim.");
    return lines.join("\n");
  };

  const copyText = async (text: string, okMsg: string) => {
    // 剪贴板接口在某些 webview 里会挂起不返回：2 秒超时就走
    // textarea 兜底，复制按钮永远有结果，不会点了没反应。
    try {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise((_, reject) => setTimeout(() => reject(new Error("clipboard timeout")), 2000)),
      ]);
      showToast(okMsg);
      return;
    } catch { /* 走兜底 */ }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      showToast(ok ? okMsg : "复制失败，长按文本手动复制");
    } catch {
      showToast("复制失败，长按文本手动复制");
    }
  };
  /* 复制下游提示词时记下当时的分镜签名；之后分镜一改，签名对不上，
     界面就把这份已复制的旧版标已过期，提醒重新复制，不静默沿用。 */
  const copyKeyframePrompt = async (shot: Shot, index: number) => {
    await copyText(keyframePrompt(shot, index), `${shotCode(shot, index)} 提示词已复制，开旁聊粘贴生成`);
    if (proj) patch({ promptSigs: { ...proj.promptSigs, keyframe: { ...proj.promptSigs.keyframe, [shot.id]: shotSig(shot, index) } } });
  };
  const copyGroupTask = async (group: number) => {
    await copyText(groupTaskText(group), `第${group}组任务包已复制，到旁聊粘贴生成视频`);
    if (proj) patch({ promptSigs: { ...proj.promptSigs, video: { ...proj.promptSigs.video, [String(group)]: groupSig(group) } } });
  };
  const copyAllGroupTasks = async () => {
    const groups = groupShots(proj?.shots ?? [], proj?.formatProfile);
    await copyText(groups.map((g) => groupTaskText(g.group)).join("\n\n"), "全部任务包已复制");
    if (proj) {
      patch({
        promptSigs: {
          ...proj.promptSigs,
          video: { ...proj.promptSigs.video, ...Object.fromEntries(groups.map((g) => [String(g.group), groupSig(g.group)])) },
        },
      });
    }
  };

  /* ---------- 导出整包 = 项目目录全部资产 ----------
   * 目录结构与助手电脑 pet-factory/p<项目ID>/ 一致：assets/ 锁定图、
   * keyframes/（空间里确有的旧版分镜图；文件在助手电脑的逐镜明说缺项）、
   * cover/cover.png、videos/group01.mp4…、manifest/清单/剧本/分镜/字幕/
   * 任务包/发布包文本。导出前先列打包清单+缺项，确认后才打包。 */
  interface ExportItem { path: string; label: string; load: () => Promise<Blob> }
  const buildExportPlan = (): { items: ExportItem[]; missing: string[] } => {
    const items: ExportItem[] = [];
    const missing: string[] = [];
    if (!proj) return { items, missing };
    const enc = new TextEncoder();
    const textItem = (path: string, label: string, text: string) =>
      items.push({ path, label, load: async () => new Blob([enc.encode(text)], { type: "text/plain" }) });
    const imgItem = (img: Img, path: string, label: string) =>
      items.push({
        path, label,
        load: async () => {
          const res = await fetch(img.url);
          if (!res.ok) throw new Error(`读取失败（${res.status}）`);
          return new Blob([await blobToPngBytes(await res.blob()) as BlobPart], { type: "image/png" });
        },
      });

    // assets/ 锁定图 + 未锁定缺项
    for (const e of assetEntries()) imgItem(e.img, e.relativePath, `${e.code} [${e.kind}] ${e.name || "未命名"}`);
    proj.assets.forEach((a, ai) => {
      if (!a.imageId) missing.push(`${assetCode(a, ai)} [${a.kind}]「${a.name || "未命名"}」还没锁定图片，不在包里`);
    });
    if (proj.assets.length === 0) missing.push("还没有任何资产卡，assets/ 为空");

    // keyframes/：空间里确有的旧版回填图打包；其余分镜图文件在助手电脑目录，逐镜明说
    proj.shots.forEach((shot, i) => {
      const code = shotCode(shot, i);
      const rel = `keyframes/${code}-shot${String(i + 1).padStart(2, "0")}.png`;
      const img = imgOf(shot.keyframeImageId);
      if (img) imgItem(img, rel, `${code} 镜${i + 1}分镜图`);
      else missing.push(`${rel} 不在包里：分镜图文件在助手电脑目录（${shotDoneAt(shot, i) ? "已检测到保存" : "还没生成"}），空间里没有这张图`);
    });

    // cover/cover.png
    const cover = imgOf(proj.coverImageId);
    if (cover) imgItem(cover, "cover/cover.png", "选定封面");
    else missing.push("cover/cover.png 不在包里：封面还没选定（复制封面提示词到旁聊生成后回传上传）");

    // videos/groupXX.mp4 每组回传成片
    const groups = groupShots(proj.shots, proj.formatProfile);
    for (const g of groups) {
      const video = imgOf(proj.groupVideos[String(g.group)]);
      const ext = video?.mimeType?.includes("quicktime") ? "mov"
        : video?.mimeType?.includes("webm") ? "webm" : "mp4";
      const rel = `videos/group${String(g.group).padStart(2, "0")}.${ext}`;
      if (video) {
        items.push({
          path: rel, label: `第${g.group}组成片视频`,
          load: async () => {
            const res = await fetch(video.url);
            if (!res.ok) throw new Error(`读取失败（${res.status}）`);
            return res.blob();
          },
        });
      } else {
        missing.push(`${rel} 不在包里：第${g.group}组视频还没回传到工作台`);
      }
    }
    if (groups.length === 0) missing.push("还没有分镜分组，videos/ 为空");

    // 文本：manifest/清单/剧本/分镜/字幕/任务包/发布包/项目数据
    const { manifestJson, manifestText } = buildManifest();
    textItem("manifest.json", "素材 manifest", manifestJson);
    textItem("素材清单.txt", "素材清单", manifestText);
    if (proj.script.trim()) {
      textItem("剧本.txt", "剧本（一段故事）",
        `《${projectTitle}》${isDialogueProfile(proj) ? `（${profileLabelOf(proj)} · ${proj.aspectRatio} · 约${proj.targetDuration}秒）` : ""}\n选题：${proj.topic}\n钩子：${proj.hook}\n\n${proj.script}\n`);
    } else missing.push("剧本.txt 不在包里：剧本还是空的");
    if (isDialogueProfile(proj)) {
      textItem("对白表.txt", "对白表（后期配音以此为准）",
        `《${projectTitle}》对白表\n\n${proj.dialogueLines.map((d, i) => `${i + 1}. ${d.speaker}（${d.channel}，约${d.seconds}秒${d.lipSync ? "，露嘴对口型" : "，不露嘴"}）：「${d.line}」${d.reaction ? ` 对方反应：${d.reaction}` : ""}`).join("\n")}\n`);
      textItem(isSoloLifeProfile(proj) ? "道具账本.txt" : "伏笔与回收账本.txt", isSoloLifeProfile(proj) ? "道具账本" : "伏笔与回收/账本",
        `《${projectTitle}》${isSoloLifeProfile(proj) ? "道具账本" : "伏笔与回收/账本"}\n\n${proj.setupPayoffs.map((x, i) => `${i + 1}. 埋：${x.setup} → 收：${x.payoff}${x.timing ? `（时机：${x.timing}）` : ""}${x.ledger ? ` 账本：${x.ledger}` : ""}`).join("\n")}\n`);
      textItem("后期清单.txt", "后期清单（配音表/字幕轴/特效/环境声）",
        `${postProductionText(proj, projectTitle)}\n`);
    }
    const board = proj.shots.map((sh, i) =>
      `镜${i + 1} ${sh.duration}秒${sh.shotType ? ` [${sh.shotType}镜]` : ""}${sh.speaker ? ` 说话人：${sh.speaker}（${sh.dialogueChannel || "画内"}）` : ""} ${sh.shotSize}｜运镜：${sh.camera}｜动作：${sh.action}｜定格瞬间：${sh.freezeMoment || "（未填写）"}｜神态：${sh.expression || "（未填写）"}｜场景：${sh.scene}${sh.continuityState ? `｜连续性：${sh.continuityState}` : ""}｜字幕「${sh.subtitle}」${sh.sound ? `｜声音：${sh.sound}` : ""}${sh.continuity ? `｜衔接：${sh.continuity}` : ""}`).join("\n");
    textItem("分镜表.txt", "分镜表", `《${projectTitle}》分镜表\n\n${board}\n`);
    const subs = groups.map((g) => {
      let acc = 0;
      const rows = g.shots.map((sh) => {
        const row = `- ${acc}–${acc + sh.duration}秒${sh.speaker ? ` ${sh.speaker}（${sh.dialogueChannel || "画内"}）` : ""}：「${sh.subtitle}」${sh.sound ? ` 声音：${sh.sound}` : ""}`;
        acc += sh.duration;
        return row;
      });
      return `第${g.group}组后期配音与字幕稿（声音和字幕后期手动配）：\n${rows.join("\n")}`;
    }).join("\n\n");
    textItem("字幕表.txt", "字幕表", `${subs}\n`);
    textItem("视频任务包.txt", "每组视频任务包", groups.map((g) => groupTaskText(g.group)).join("\n\n"));
    textItem("封面提示词.txt", "封面生成提示词", `${coverPrompt()}\n`);
    textItem("发布包.txt", "抖音发布包",
      `标题：${proj.publish.title}\n文案：${proj.publish.body}\n标签：${proj.publish.tags}\n置顶评论：${proj.publish.pinned}\n封面大字：${proj.publish.coverText}\n${proj.publish.aiLabel ? "发布时勾选AI生成标识" : ""}\n`);
    textItem("项目数据.json", "项目数据（可导入其他 Muse）",
      JSON.stringify({ title: projectTitle, project: proj }, null, 2));
    return { items, missing };
  };

  const exportZip = async () => {
    if (!proj || exporting) return;
    const { items, missing } = buildExportPlan();
    setExportFailures([]);
    const files: Array<{ name: string; blob: Blob }> = [];
    const failures: string[] = [];
    try {
      // 逐项读取（不并行抢内存/网络），每项失败自动重试3次（视频大文件
      // 偶发拉取失败），仍失败不拖垮整包：跳过并如实列出。
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        let lastError: unknown = null;
        let loaded: Blob | null = null;
        for (let attempt = 0; attempt < 3 && !loaded; attempt++) {
          setExporting(`正在打包 ${i + 1}/${items.length}：${item.path}${attempt > 0 ? `（第${attempt + 1}次尝试）` : ""}`);
          try {
            loaded = await item.load();
          } catch (e) {
            lastError = e;
            if (attempt < 2) await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          }
        }
        if (loaded) files.push({ name: item.path, blob: loaded });
        else {
          const raw = lastError instanceof Error ? lastError.message : "读取失败";
          failures.push(`${item.path} 打包失败：${/failed to fetch|network|load failed/i.test(raw) ? "网络读取失败，重试3次仍不行，再点一次导出试试" : raw}`);
        }
      }
      if (files.length === 0) {
        setExportFailures(failures);
        showToast("整包导出失败：一项都没打包上，看下面失败清单");
        return;
      }
      setExporting(`正在组装 zip（${files.length} 项，视频分片打包中）…`);
      const zip = await buildZipStreaming(files, (name, i, total) =>
        setExporting(`正在组装 zip ${i + 1}/${total}：${name}`));
      const msg = await shareOrDownload(zip, `${projectTitle || "萌宠视频"}-整包.zip`);
      setExportFailures(failures);
      showToast(failures.length > 0
        ? `${msg}；整包已导出 ${files.length} 项，${failures.length} 项失败见清单，缺项 ${missing.length} 项未打包`
        : `${msg}；整包已导出 ${files.length} 项${missing.length > 0 ? `，缺项 ${missing.length} 项未打包（见清单）` : "，项目目录资产齐全"}`);
    } catch (e) {
      setExportFailures([...failures, e instanceof Error ? e.message : "导出失败"]);
      showToast(`整包导出失败：已打包 ${files.length} 项但 zip 没组装完，再点一次试试`);
    } finally {
      setExporting(null);
    }
  };

  const exportProjectJson = async () => {
    if (!proj) return;
    const blob = new Blob([JSON.stringify({ title: projectTitle, project: proj }, null, 2)], { type: "application/json" });
    showToast(await shareOrDownload(blob, `${projectTitle || "萌宠视频"}-项目.json`));
  };

  /* 图片库：只保留资产锁定的图片。同一资产只显示一份（与宇宙库同规则）：
     复用副本按来源 key / 内容指纹认回原件，不重复入列；原件优先。 */
  const lockedLibrary = useMemo(() => {
    const items: Array<{ img: Img; label: string; project: string }> = [];
    const seenIds = new Set<number>();
    const seenIdentities = new Set<string>();
    const seenTags = new Set<string>();
    interface LibEntry { a: Asset; ai: number; pid: number; title: string }
    const all: LibEntry[] = [];
    for (const row of state.data?.projects ?? []) {
      if (row.id === projectId) continue;
      try {
        normalizeProject(JSON.parse(row.dataJson)).assets.forEach((a, ai) => {
          if (a.imageId) all.push({ a, ai, pid: row.id, title: row.title });
        });
      } catch { /* skip */ }
    }
    if (proj && projectId !== null) {
      proj.assets.forEach((a, ai) => {
        if (a.imageId) all.push({ a, ai, pid: projectId, title: projectTitle });
      });
    }
    // 原件先入列，复用副本随后只在原件不存在时才补位。
    const ordered = [...all.filter((e) => !e.a.reusedFrom), ...all.filter((e) => e.a.reusedFrom)];
    for (const { a, ai, pid, title } of ordered) {
      const id = a.imageId;
      if (!id || seenIds.has(id)) continue;
      const img = imagesById.get(id);
      if (!img) continue;
      const identity = a.reusedFrom ? reuseSourceKeyOf(a.reusedFrom)
        : universeKeyOf(pid, assetCode(a, ai), id);
      const tag = img.contentTag ?? null;
      if (seenIdentities.has(identity) || (tag && seenTags.has(tag))) continue;
      seenIds.add(id);
      seenIdentities.add(identity);
      // 副本的自身 key 也记下，副本的副本能认回这一份。
      seenIdentities.add(universeKeyOf(pid, assetCode(a, ai), id));
      if (tag) seenTags.add(tag);
      items.push({
        img,
        label: a.kind === "角色" ? `${a.kind}·${a.name || "未命名"}·三视图` : `${a.kind}·${a.name || "未命名"}`,
        project: title,
      });
    }
    return items;
  }, [state.data, imagesById, proj, projectId, projectTitle]);

  /* ---------- shared UI pieces ---------- */
  const textField = (label: string, value: string, onChange: (v: string) => void, rows = 1, placeholder = "") => (
    <div>
      <label className={labelCls}>{label}</label>
      {rows > 1 ? (
        <textarea aria-label={label} className={`${inputCls} mt-1`} rows={rows} value={value} placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)} />
      ) : (
        <input aria-label={label} className={`${inputCls} mt-1`} value={value} placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)} />
      )}
    </div>
  );

  /** 资产候选图：生成中/失败可重试，选1张锁定（不做自动比对）。 */
  const candidateGrid = (opts: {
    genKey: string;
    candidateIds: number[];
    selectedId: number | null;
    onSelect: (id: number) => void;
    onRetry: (variation: number) => void;
    selectLabel: string;
  }) => {
    const slots = slotsByKey[opts.genKey];
    const busy = genBusyKeys.has(opts.genKey);
    return (
      <div>
        {busy && <p className="mt-2 text-[12px] text-[var(--dim)]">生成中…已等 {genElapsed} 秒，通常 15–60 秒一张</p>}
        {slots?.some((s) => s.status === "fail") && (
          <div className="mt-2 space-y-1">
            {slots.map((s, i) => s.status === "fail" ? (
              <div key={i} className="flex items-center gap-2 text-[12px] text-[var(--bad)]">
                <span className="flex-1">第{i + 1}张失败：{s.error}</span>
                <button type="button" aria-label={`重试第${i + 1}张`} className={btnCls} disabled={busy}
                  onClick={() => opts.onRetry(i)}>重试这一张</button>
              </div>
            ) : null)}
          </div>
        )}
        {opts.candidateIds.length > 0 && (
          <div className="mt-2 grid grid-cols-2 gap-2">
            {opts.candidateIds.map((id) => {
              const img = imgOf(id);
              if (!img) return null;
              const selected = opts.selectedId === id;
              return (
                <div key={id} className={`overflow-hidden rounded-md border ${selected ? "border-[rgba(242,239,230,0.55)]" : "border-[var(--border)]"}`}>
                  <button type="button" aria-label="查看大图" className="block w-full" onClick={() => setLightbox(img)}>
                    <img src={img.url} alt={img.filename} className="aspect-[3/4] w-full object-cover" />
                  </button>
                  <div className="p-2">
                    <button type="button" aria-label={opts.selectLabel} disabled={selected}
                      className={`mt-1.5 w-full rounded-md py-1.5 text-[12px] ${selected ? "bg-[var(--text)] text-[var(--bg)]" : "bg-[var(--surface)]"}`}
                      onClick={() => opts.onSelect(id)}>
                      {selected ? "已选定" : opts.selectLabel}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const stepDone = (step: number): boolean => {
    if (!proj) return false;
    switch (step) {
      case 1: return proj.assets.some((a) => a.kind === "角色" && a.imageId);
      case 2: return Boolean(proj.topic.trim() || proj.idea.trim());
      case 3: return Boolean(proj.script.trim());
      case 4: return proj.assets.length > 0 && proj.assets.every((a) => a.imageId);
      case 5: return proj.shots.length > 0;
      case 6: return proj.shots.length > 0 && proj.shots.every((s, i) => shotDoneAt(s, i));
      case 7: return Object.values(proj.groupStatus).some((s) => s === "已生成");
      case 8: return Boolean(proj.publish.title.trim());
      default: return false;
    }
  };

  /* ---------- step bodies ---------- */
  const renderStep = () => {
    if (!proj) return null;
    const step = proj.step;

    if (step === 1) {
      const pets = proj.assets.filter((a) => a.kind === "角色");
      const universePetCount = universeAssets.filter((u) => u.kind === "角色").length;
      return (
        <div className="space-y-4">
          <div className="grid grid-cols-[1.25fr_1fr] gap-2">
            <button type="button" aria-label="选择萌宠三视图参考图" className={`${btnAccent} py-3`}
              disabled={uploading !== null} onClick={() => pickFile({ kind: "pets" }, true)}>
              {uploading === "pets" ? "上传中…" : pets.length === 0 ? "选择萌宠三视图参考图（可多选）" : "再添加一只萌宠（三视图合图）"}
            </button>
            <button type="button" aria-label="从萌宠宇宙库选萌宠" className={`${btnCls} py-3 text-[13px] font-medium`}
              onClick={() => { setPetUniversePicked([]); setPetUniverseSearch(""); setPetUniverseOpen(true); }}>
              从宇宙库选萌宠（{universePetCount}只）
            </button>
          </div>
          <p className="text-[12px] leading-5 text-[var(--dim)]">
            每只萌宠一张三视图合图（正面、侧面、背面在同一张图里），不用分开传三张。多选几张就是几只萌宠，各自建卡；
            也可以从萌宠宇宙库选之前项目已锁定的角色，名字和三视图直接带进来。
            整条流水线严格按三视图生成形象，不擅自改动。没有三视图也可以直接下一步，后面 AI 生成。
          </p>
          {pets.map((pet, i) => {
            const threeView = imgOf(pet.imageId);
            return (
              <div key={pet.id} className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
                <div className="flex items-center gap-2">
                  <input aria-label="萌宠名字" className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--paper)] px-3 py-2 text-[14px]"
                    value={pet.name} placeholder={`给它起个名字（萌宠${i + 1}）`}
                    onChange={(e) => updateAsset(pet.id, { name: e.target.value })} />
                  <button type="button" aria-label={`删除萌宠${i + 1}`} className="px-1 text-[13px] text-[var(--bad)]"
                    onClick={() => patch({ assets: proj.assets.filter((a) => a.id !== pet.id) })}>删除</button>
                </div>
                {pet.reusedFrom && (
                  <p className="mt-1.5 text-[11px] leading-4 text-[var(--dim)]">
                    来自萌宠宇宙库《{pet.reusedFrom.projectTitle}》（p{pet.reusedFrom.projectId}）{pet.reusedFrom.code}，三视图已复制进来
                  </p>
                )}
                <p className={`${labelCls} mt-2`}>三视图参考图（一张合图）</p>
                {threeView ? (
                  <button type="button" aria-label="查看三视图大图" className="mt-1 block w-full" onClick={() => setLightbox(threeView)}>
                    <img src={threeView.url} alt={`${pet.name || `萌宠${i + 1}`}三视图`} className="max-h-64 w-full rounded-md bg-[var(--surface)] object-contain" />
                  </button>
                ) : (
                  <div className="mt-1 flex h-28 items-center justify-center rounded-md bg-[var(--surface)] text-[12px] text-[var(--dim)]">
                    还没有三视图，上传一张合图，或到资产步 AI 生成
                  </div>
                )}
                <button type="button" aria-label={`${threeView ? "更换" : "上传"}萌宠${i + 1}三视图参考图`} className={`${btnCls} mt-2`}
                  disabled={uploading !== null} onClick={() => pickFile({ kind: "asset", id: pet.id })}>
                  {threeView ? "更换三视图" : "上传三视图合图"}
                </button>
              </div>
            );
          })}
        </div>
      );
    }

    if (step === 2) {
      // 两条路线二选一（顶部切换，互不串扰、切路线不触发生成）：
      // A「我自己想主题」：输入框 +「AI想象」，点才按输入生成选题角度
      //   卡，选卡定选题/钩子，也可以不选直接下一步；不显示方向格/灵感。
      // B「没灵感，AI帮我想」：方向格点方向只选中，再点「AI帮我想」
      //   先联网搜热点再生成 3 张灵感卡，点一张即定主题（卡高亮已选 + 显示已定主题），
      //   直接点下一步剧本，绝不再出现 AI想象/二次生成；想换就再点
      //   「换一批」或改选其他卡。已定主题（proj.idea）在两边一致显示。
      const hasTheme = Boolean(proj.idea.trim());
      const route = proj.topicRoute;
      const petNames = [...new Set(proj.assets.filter((a) => a.kind === "角色" && a.name.trim()).map((a) => a.name.trim()))];
      const drama = isDramaProfile(proj);
      const solo = isSoloLifeProfile(proj);
      const classic = !drama && !solo;
      return (
        <div className="space-y-4">
          <div>
            <p className={labelCls}>项目档位（切换不会触发生成，已有内容保留）</p>
            <div className="mt-1 grid grid-cols-1 gap-2" role="group" aria-label="项目档位">
              <button type="button" aria-label="项目档位：经典萌宠短视频" aria-pressed={classic}
                className={`rounded-md border p-3 text-left ${classic ? "border-[rgba(242,239,230,0.55)] bg-[var(--surface)]" : "border-[var(--border)] bg-[var(--paper)]"}`}
                onClick={() => { if (!classic) patch({ formatProfile: "classic", aspectRatio: "9:16", targetDuration: 30 }); }}>
                <span className="serif block text-[15px] font-semibold">经典萌宠短视频{classic ? " · 当前" : ""}</span>
                <span className="mt-0.5 block text-[12px] leading-5 text-[var(--dim)]">9:16竖屏 · 约30秒 · 明亮整洁 · 长镜 · 无声后期配</span>
              </button>
              <button type="button" aria-label="项目档位：单人生活档" aria-pressed={solo}
                className={`rounded-md border p-3 text-left ${solo ? "border-[rgba(242,239,230,0.55)] bg-[var(--surface)]" : "border-[var(--border)] bg-[var(--paper)]"}`}
                onClick={() => { if (!solo) patch({ formatProfile: "solo-life", aspectRatio: "16:9", targetDuration: 90 }); }}>
                <span className="serif block text-[15px] font-semibold">单人生活档{solo ? " · 当前" : ""}</span>
                <span className="mt-0.5 block text-[12px] leading-5 text-[var(--dim)]">默认16:9横屏 · 约60–120秒 · 明亮精致生活实拍 · 自己碎碎念+画外音 · 食物道具插入镜</span>
              </button>
              <button type="button" aria-label="项目档位：职业对白短剧" aria-pressed={drama}
                className={`rounded-md border p-3 text-left ${drama ? "border-[rgba(242,239,230,0.55)] bg-[var(--surface)]" : "border-[var(--border)] bg-[var(--paper)]"}`}
                onClick={() => { if (!drama) patch({ formatProfile: "dialogue-drama", aspectRatio: "16:9", targetDuration: 90 }); }}>
                <span className="serif block text-[15px] font-semibold">职业对白短剧{drama ? " · 当前" : ""}</span>
                <span className="mt-0.5 block text-[12px] leading-5 text-[var(--dim)]">默认16:9横屏 · 约60–120秒 · 真实地点 · 对白推进 · 伏笔回收</span>
              </button>
            </div>
            {(drama || solo) && (
              <div className="mt-2 space-y-2 rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
                <div className="flex items-center gap-2">
                  <span className={`${labelCls} shrink-0`}>画幅</span>
                  {(["16:9", "9:16"] as AspectRatio[]).map((a) => (
                    <button key={a} type="button" aria-label={`画幅 ${a}${a === "16:9" ? "横屏" : "竖屏"}`} aria-pressed={proj.aspectRatio === a}
                      className={`rounded-md px-3 py-2 text-[13px] font-medium ${proj.aspectRatio === a ? "bg-[var(--text)] text-[var(--bg)]" : "bg-[var(--surface)] text-[var(--dim)]"}`}
                      onClick={() => patch({ aspectRatio: a })}>
                      {a}{a === "16:9" ? " 横屏" : " 竖屏"}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <span className={`${labelCls} shrink-0`}>目标时长</span>
                  {[60, 90, 120].map((d) => (
                    <button key={d} type="button" aria-label={`目标时长约${d}秒`} aria-pressed={proj.targetDuration === d}
                      className={`rounded-md px-3 py-2 text-[13px] font-medium ${proj.targetDuration === d ? "bg-[var(--text)] text-[var(--bg)]" : "bg-[var(--surface)] text-[var(--dim)]"}`}
                      onClick={() => patch({ targetDuration: d })}>
                      约{d}秒
                    </button>
                  ))}
                </div>
                <p className="text-[12px] leading-5 text-[var(--dim)]">
                  当前格式 {proj.aspectRatio}{proj.aspectRatio === "16:9" ? "横屏" : "竖屏"} · 约{proj.targetDuration}秒，选题、剧本对白表、资产、分镜、任务包和封面都按这个格式走。
                </p>
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 gap-1 rounded-md border border-[var(--border)] bg-[var(--surface)] p-1" role="group" aria-label="主题路线">
            <button type="button" aria-label="路线：我自己想主题" aria-pressed={route === "manual"}
              className={`rounded px-2 py-2.5 text-[13px] font-medium ${route === "manual" ? "bg-[var(--text)] text-[var(--bg)]" : "text-[var(--dim)]"}`}
              onClick={() => { if (route !== "manual") { patch({ topicRoute: "manual" }); setInspireHint(""); } }}>
              我自己想主题
            </button>
            <button type="button" aria-label="路线：没灵感，AI帮我想" aria-pressed={route === "inspire"}
              className={`rounded px-2 py-2.5 text-[13px] font-medium ${route === "inspire" ? "bg-[var(--text)] text-[var(--bg)]" : "text-[var(--dim)]"}`}
              onClick={() => { if (route !== "inspire") { patch({ topicRoute: "inspire" }); setInspireHint(""); } }}>
              没灵感，AI帮我想
            </button>
          </div>

          {route === "manual" && (
            <>
              {textField("一句话主题", proj.idea, (v) => { patch({ idea: v }); syncTitleWithTheme(v, proj.idea); }, 2, "例如：小猫第一次学游泳")}
              <button type="button" aria-label="AI想象" className={`${btnAccent} w-full py-3`}
                disabled={!hasTheme || ideasBusy || aiBusy !== null}
                onClick={() => void aiGenerate("topic", `围绕主题「${proj.idea.trim()}」${proj.direction ? `按「${proj.direction}」方向` : ""}给选题方向`)}>
                {aiBusy === "topic" ? "AI 正在想…" : "AI想象"}
              </button>
              <p className="text-[12px] text-[var(--dim)]">
                {hasTheme
                  ? "点「AI想象」按这个主题出几个选题角度，选一张定选题；也可以不选，直接点下一步写剧本。打字不会自动生成。"
                  : "先写一句主题，再点「AI想象」出选题角度；没想法就切到上面「没灵感，AI帮我想」。"}
              </p>
              {hasTheme && aiOptions && aiOptionsFor === proj.idea.trim() && (
                <div className="space-y-2">
                  {aiOptions.map((o, i) => (
                    <button key={i} type="button" aria-label={`选方向${i + 1}`} aria-pressed={proj.topic === o.topic}
                      className={`w-full rounded-md border p-3 text-left ${proj.topic === o.topic ? "border-[rgba(242,239,230,0.55)] bg-[var(--surface)]" : "border-[var(--border)] bg-[var(--paper)]"}`}
                      onClick={() => patch({ topic: o.topic, hook: o.hook,
                        ...(solo && soloEngineOf(o.soloEngine) ? { soloEngine: { primary: o.soloEngine, secondary: soloEngineOf(o.soloEngineSecondary) && o.soloEngineSecondary !== o.soloEngine ? o.soloEngineSecondary : "", locked: proj.soloEngine.locked } } : {}) })}>
                      <p className="serif text-[15px] font-semibold">{o.topic}{i === 0 ? " · 推荐" : ""}{proj.topic === o.topic ? " · 已选" : ""}</p>
                      <p className="mt-1 text-[13px] text-[var(--dim)]">钩子：{o.hook}</p>
                      <p className="mt-0.5 text-[13px] text-[var(--dim)]">剧情梗概：{o.script}</p>
                      {solo && soloEngineOf(o.soloEngine) && (
                        <p className="mt-0.5 text-[12px] text-[var(--text)]">结构引擎：{soloEngineName(o.soloEngine)}{o.soloEngineSecondary ? ` + ${soloEngineName(o.soloEngineSecondary)}` : ""}</p>
                      )}
                    </button>
                  ))}
                </div>
              )}
              {textField("选定的选题", proj.topic, (v) => patch({ topic: v }), 1, "选上面的卡，或自己写")}
              {textField("开头钩子（前3秒）", proj.hook, (v) => patch({ hook: v }), 1)}
              <p className="text-[12px] text-[var(--dim)]">定好主题点下一步，AI 会在剧本步自动写一段完整故事，不用在这里写。</p>
            </>
          )}

          {route === "inspire" && (
            <>
              <p className="text-[12px] text-[var(--dim)]">
                {petNames.length > 0
                  ? `已选萌宠：${petNames.join("、")}，灵感会用它的名字。`
                  : "还没选萌宠（第1步可跳过），灵感先用小猫/小狗泛称。"}
              </p>
              <div className="space-y-2">
                <p className={labelCls}>选个方向（点方向只是选中，选好再点下面按钮开始想；也可以随机混搭）</p>
                <div className="grid grid-cols-2 gap-1.5">
                  {[{ name: "随机", desc: solo ? "生活方向混搭出 3 个" : "13 个方向混搭出 3 个" }, ...DIRECTIONS.filter((d) => !solo || d.name !== "双宠互动")].map((d) => (
                    <button key={d.name} type="button" aria-label={`灵感方向 ${d.name}`} aria-pressed={inspireDir === d.name}
                      disabled={ideasBusy}
                      className={`rounded-md border px-2.5 py-2 text-left ${inspireDir === d.name ? "border-[rgba(242,239,230,0.55)] bg-[var(--surface)]" : "border-[var(--border)] bg-[var(--paper)]"}`}
                      onClick={() => {
                        // 点方向只选中高亮，不生成、不改已定主题的方向；
                        // 再点「AI帮我想」才开始想，方向在点卡时才存入项目。
                        setInspireDir(d.name);
                        setInspireHint("");
                      }}>
                      <span className="block text-[13px] font-medium">{d.name}</span>
                      <span className="block text-[11px] leading-4 text-[var(--dim)]">{d.desc}</span>
                    </button>
                  ))}
                </div>
              </div>
              <button type="button" aria-label={ideas && ideas.length > 0 ? "换一批" : "AI帮我想"} className={`${btnAccent} w-full py-3`}
                disabled={ideasBusy || aiBusy !== null}
                onClick={() => {
                  if (!inspireDir) {
                    setInspireHint("先选一个方向（也可以选随机），再点「AI帮我想」开始想。");
                    return;
                  }
                  setInspireHint("");
                  void generateIdeas(inspireDir);
                }}>
                {ideasBusy ? "AI 先联网搜热点，再想灵感…" : ideas && ideas.length > 0 ? "换一批" : "AI帮我想"}
              </button>
              {inspireHint && (
                <p className="text-[12px] text-[var(--text)]" role="status">{inspireHint}</p>
              )}
              {ideasError && <p className="text-[12px] text-[var(--bad)]" role="alert">{ideasError}</p>}
              {hasTheme && (
                <div className="rounded-md border border-[rgba(242,239,230,0.55)] bg-[var(--surface)] p-3" role="status" aria-label="已定主题">
                  <p className={labelCls}>已定主题{proj.direction ? ` · ${proj.direction}` : ""}{solo && soloEngineOf(proj.soloEngine.primary) ? ` · 引擎：${soloEngineName(proj.soloEngine.primary)}${proj.soloEngine.secondary ? `+${soloEngineName(proj.soloEngine.secondary)}` : ""}` : ""}</p>
                  <p className="serif mt-1 text-[15px] font-semibold leading-6">{proj.idea.trim()}</p>
                  {proj.hook.trim() && <p className="mt-0.5 text-[12px] leading-5 text-[var(--dim)]">钩子：{proj.hook.trim()}</p>}
                  <p className="mt-1 text-[12px] text-[var(--dim)]">不用再生成，直接点下一步写剧本；想换就改选其他灵感卡，或点「换一批」。</p>
                </div>
              )}
              {ideas && ideasMeta && (
                <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3" role="status" aria-label="联网搜索依据">
                  <p className="text-[12px] leading-5 text-[var(--dim)]">{ideasMeta.searchNote}</p>
                  {ideasMeta.sources.length > 0 && (
                    <p className="mt-1 text-[11px] leading-5 text-[var(--faint)]">
                      来源：{ideasMeta.sources.map((src, i) => (
                        <span key={src.url}>{i > 0 ? " · " : ""}<a href={src.url} target="_blank" rel="noreferrer" className="underline">{src.title}</a></span>
                      ))}
                    </p>
                  )}
                </div>
              )}
              {ideas && ideas.length > 0 && (
                <div className="space-y-2">
                  {ideas.map((idea) => {
                    const selected = pickedIdea === idea.title
                      || (proj.idea.trim() === idea.theme.trim() && proj.direction === idea.direction);
                    return (
                      <button key={idea.title} type="button" aria-label={`选灵感 ${idea.title}`} aria-pressed={selected}
                        className={`w-full rounded-md border p-3 text-left ${selected ? "border-[rgba(242,239,230,0.55)] bg-[var(--surface)]" : "border-[var(--border)] bg-[var(--paper)]"}`}
                        onClick={() => {
                          // 点卡即定主题：主题/方向/选题/钩子一次定好，
                          // 直接下一步剧本，不再走 AI想象 二次生成。
                          patch({ idea: idea.theme, direction: idea.direction, topic: idea.title, hook: idea.hook,
                            ...(solo && soloEngineOf(idea.soloEngine) ? { soloEngine: { primary: idea.soloEngine, secondary: soloEngineOf(idea.soloEngineSecondary) && idea.soloEngineSecondary !== idea.soloEngine ? idea.soloEngineSecondary : "", locked: proj.soloEngine.locked } } : {}) });
                          syncTitleWithTheme(idea.theme, proj.idea);
                          setPickedIdea(idea.title);
                          showToast(solo && soloEngineOf(idea.soloEngine)
                            ? `已定主题，方向：${idea.direction}，结构引擎：${soloEngineName(idea.soloEngine)}，直接点下一步`
                            : `已定主题，方向：${idea.direction}，直接点下一步`);
                        }}>
                        <span className="flex items-baseline justify-between gap-2">
                          <span className="serif text-[15px] font-semibold">{idea.title}</span>
                          <span className="shrink-0 text-[11px] text-[var(--text)]">{idea.direction}{solo && soloEngineOf(idea.soloEngine) ? ` · 引擎：${soloEngineName(idea.soloEngine)}${idea.soloEngineSecondary ? `+${soloEngineName(idea.soloEngineSecondary)}` : ""}` : ""}{selected ? " · 已选" : ""}</span>
                        </span>
                        <span className="mt-1 block text-[13px] leading-5">{idea.theme}</span>
                        <span className="mt-0.5 block text-[12px] leading-5 text-[var(--dim)]">钩子：{idea.hook}</span>
                        <span className="mt-0.5 block text-[12px] leading-5 text-[var(--dim)]">为什么容易火：{idea.why}</span>
                        <span className="mt-1 block text-[11px] text-[var(--faint)]">建议时长 {idea.duration} · 制作难度 {idea.difficulty}</span>
                        {idea.basis && <span className="mt-0.5 block text-[11px] leading-4 text-[var(--text)]">依据：{idea.basis}</span>}
                      </button>
                    );
                  })}
                  <p className="text-[11px] text-[var(--dim)]">点一张就定主题，方向{solo ? "与结构引擎" : ""}一起存入项目；不满意点「换一批」，不会重复上一批{solo ? "，同批灵感卡结构引擎互不重复" : ""}。</p>
                </div>
              )}
              {!ideas && !hasTheme && (
                <p className="text-[12px] text-[var(--dim)]">选好方向点「AI帮我想」：先联网搜当前抖音热点（唱歌搜热歌榜、吐槽搜时事热梗），再出 3 张灵感卡，点一张就定主题。</p>
              )}
            </>
          )}
        </div>
      );
    }

    if (step === 3) {
      const hasScript = Boolean(proj.script.trim());
      return (
        <div className="space-y-4">
          {aiBusy === "script" ? (
            <div className="rounded-md border border-[rgba(242,239,230,0.55)] bg-[var(--paper)] p-4" role="status" aria-label="剧本生成中">
              <p className="serif text-[15px] font-semibold">AI 正在写这个故事…</p>
              <p className="mt-1 text-[13px] text-[var(--dim)]">一段话讲清起因、经过、转折和结尾；镜头、字幕这些细节后面分镜步再拆，稍等一下。</p>
            </div>
          ) : (
            <button type="button" aria-label="AI生成剧本" className={`${btnAccent} w-full py-3`}
              disabled={aiBusy !== null || !(proj.topic.trim() || proj.idea.trim())}
              onClick={() => void aiGenerate("script", scriptBriefFor(proj), { preview: hasScript, regenerate: hasScript })}>
              {hasScript ? "重新生成故事（先预览，不覆盖当前）" : "AI 写一段完整故事"}
            </button>
          )}
          {isSoloLifeProfile(proj) && (
            <div className="space-y-2 rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
              <p className={labelCls}>结构引擎（先定引擎再写剧本；改选择不触发生成，改了分镜/提示词标过期）</p>
              <div className="grid grid-cols-1 gap-2">
                <label className="flex items-center gap-2 text-[13px]">
                  <span className="shrink-0 text-[var(--dim)]">主引擎</span>
                  <select aria-label="单人生活档主结构引擎" className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--paper)] px-2 py-2 text-[13px]"
                    value={proj.soloEngine.primary}
                    onChange={(e) => patch({ soloEngine: { ...proj.soloEngine, primary: e.target.value,
                      secondary: proj.soloEngine.secondary === e.target.value ? "" : proj.soloEngine.secondary } })}>
                    <option value="">未定（AI 按主题选）</option>
                    <option value="random">随机组合</option>
                    {SOLO_ENGINES.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                  </select>
                </label>
                <label className="flex items-center gap-2 text-[13px]">
                  <span className="shrink-0 text-[var(--dim)]">副引擎</span>
                  <select aria-label="单人生活档副结构引擎" className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--paper)] px-2 py-2 text-[13px]"
                    value={proj.soloEngine.secondary}
                    onChange={(e) => patch({ soloEngine: { ...proj.soloEngine, secondary: e.target.value } })}>
                    <option value="">无副引擎</option>
                    {SOLO_ENGINES.filter((e) => e.id !== proj.soloEngine.primary).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                  </select>
                </label>
                <label className="flex items-center gap-2 text-[13px] text-[var(--dim)]">
                  <input type="checkbox" aria-label="锁定结构引擎" className="h-4 w-4" checked={proj.soloEngine.locked}
                    onChange={(e) => patch({ soloEngine: { ...proj.soloEngine, locked: e.target.checked } })} />
                  锁定引擎（重新生成剧本不换引擎；不锁定则默认换一个）
                </label>
              </div>
              <p className="text-[12px] leading-5 text-[var(--dim)]">
                {proj.soloEngine.primary === "random"
                  ? "随机组合：点生成时抽定主+副引擎（避开最近已用），抽定结果随剧本一起存入项目。"
                  : soloEngineOf(proj.soloEngine.primary)
                    ? `${soloEngineName(proj.soloEngine.primary)}：适用${soloEngineOf(proj.soloEngine.primary)!.fit}；节奏：${soloEngineOf(proj.soloEngine.primary)!.rhythm}。${proj.soloEngine.secondary ? `副引擎${soloEngineName(proj.soloEngine.secondary)}只做点缀。` : ""}`
                    : "还没定引擎：生成剧本时 AI 按主题从15种引擎里选1个主引擎+至多1个副引擎，不硬套「小欲望仪式」。"}
              </p>
              {hasScript && soloFixedChainHit(proj.script) && proj.soloEngine.primary !== "small-desire" && (
                <p className="text-[12px] leading-5 text-[var(--text)]" role="status">
                  提醒：这段剧本明显套了「采购→回家→吃饭→洗碗/代价」固定链，但本集引擎不是「小欲望仪式」。手写内容不拦；想换个拍法可改引擎后点重新生成。
                </p>
              )}
            </div>
          )}
          {!hasScript && aiBusy !== "script" && (proj.topic.trim() || proj.idea.trim()) && (
            <p className="text-[12px] text-[var(--dim)]">进入这一步会自动写一段完整故事；没生成出来就点上面再试。</p>
          )}
          {!(proj.topic.trim() || proj.idea.trim()) && (
            <p className="text-[12px] text-[var(--dim)]">先回上一步把主题定下来，AI 才能写故事。</p>
          )}
          {scriptPreview && (
            <div className="space-y-2 rounded-md border border-[rgba(242,239,230,0.55)] bg-[var(--paper)] p-3">
              <p className="serif text-[15px] font-semibold">新故事预览（还没应用）</p>
              <pre className="whitespace-pre-wrap text-[13px] leading-relaxed">{scriptPreview.script}</pre>
              {isDialogueProfile(proj) && (
                <p className="text-[12px] leading-5 text-[var(--dim)]">
                  附带对白表 {scriptPreview.dialogueLines.length} 句、{isSoloLifeProfile(proj) ? "道具账本" : "伏笔与回收"} {scriptPreview.setupPayoffs.length} 条{isSoloLifeProfile(proj) && soloEngineOf(scriptPreview.soloEngine.primary) ? `，结构引擎：${soloEngineName(scriptPreview.soloEngine.primary)}${scriptPreview.soloEngine.secondary ? `+${soloEngineName(scriptPreview.soloEngine.secondary)}` : ""}` : ""}，应用后一起换上（当前表格会被替换）。
                </p>
              )}
              <div className="flex gap-2">
                <button type="button" aria-label="应用新剧本" className={`${btnAccent} flex-1 py-2.5`}
                  onClick={() => { patch({ script: scriptPreview.script, scenes: [], ...(isDialogueProfile(proj) ? { dialogueLines: scriptPreview.dialogueLines, setupPayoffs: scriptPreview.setupPayoffs } : {}), ...(isSoloLifeProfile(proj) ? { soloEngine: scriptPreview.soloEngine } : {}) }); setScriptPreview(null); showToast("已换成新故事"); }}>
                  用这个新故事
                </button>
                <button type="button" aria-label="放弃新剧本" className={`${btnCls} flex-1 py-2.5`}
                  onClick={() => setScriptPreview(null)}>
                  不用，保留当前
                </button>
              </div>
            </div>
          )}
          <AutoGrowTextarea label="剧本（一段完整故事，可编辑）" value={proj.script}
            onChange={(v) => patch({ script: v })}
            placeholder="AI 自动写的一段完整故事会出现在这里，也可以自己写。镜头、字幕这些细节后面分镜步再拆。" />
          {isDialogueProfile(proj) && (
            <>
              <details open={proj.dialogueLines.length <= 8} className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
                <summary className="cursor-pointer text-[14px] font-medium">
                  对白表（{proj.dialogueLines.length}句 · 约{proj.dialogueLines.reduce((sum, d) => sum + (d.seconds || 0), 0)}秒）
                </summary>
                <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">{isSoloLifeProfile(proj) ? "自言自语、对镜头碎碎念、电话、店员/路人画外音为主，单主角；对方反应可空。分镜和后期配音都以这张表为准，改了下游标过期。" : "对白是剧情发动机：谁说、画内/画外/电话/系统提示、几秒、露不露嘴、对方反应。分镜和后期配音都以这张表为准，改了下游标过期。"}</p>
                <div className="mt-2 space-y-2">
                  {proj.dialogueLines.map((d, i) => (
                    <div key={d.id} className="rounded-md border border-[var(--border)] p-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[12px] text-[var(--dim)]">{i + 1}.</span>
                        <input aria-label={`台词${i + 1}说话人`} className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--paper)] px-2.5 py-2 text-[13px]"
                          value={d.speaker} placeholder="说话人"
                          onChange={(e) => patch({ dialogueLines: proj.dialogueLines.map((x) => x.id === d.id ? { ...x, speaker: e.target.value } : x) })} />
                        <select aria-label={`台词${i + 1}声音位置`} className="rounded-md border border-[var(--border)] bg-[var(--paper)] px-2 py-2 text-[13px]"
                          value={d.channel}
                          onChange={(e) => patch({ dialogueLines: proj.dialogueLines.map((x) => x.id === d.id ? { ...x, channel: e.target.value as DialogueLine["channel"] } : x) })}>
                          <option value="画内">画内</option>
                          <option value="画外">画外</option>
                          <option value="电话">电话</option>
                          <option value="系统提示">系统提示</option>
                        </select>
                        <label className="flex items-center gap-1 text-[12px] text-[var(--dim)]">
                          <input aria-label={`台词${i + 1}预估秒数`} type="number" min={1} max={15}
                            className="w-14 rounded-md border border-[var(--border)] bg-[var(--paper)] px-2 py-2 text-[13px]"
                            value={d.seconds}
                            onChange={(e) => patch({ dialogueLines: proj.dialogueLines.map((x) => x.id === d.id ? { ...x, seconds: Math.max(1, Number(e.target.value) || 1) } : x) })} />
                          秒
                        </label>
                        <label className="flex items-center gap-1 text-[12px] text-[var(--dim)]">
                          <input type="checkbox" aria-label={`台词${i + 1}露嘴对口型`} className="h-4 w-4" checked={d.lipSync}
                            onChange={(e) => patch({ dialogueLines: proj.dialogueLines.map((x) => x.id === d.id ? { ...x, lipSync: e.target.checked } : x) })} />
                          露嘴
                        </label>
                        <button type="button" aria-label={`删除台词${i + 1}`} className="px-1 text-[13px] text-[var(--bad)]"
                          onClick={() => patch({ dialogueLines: proj.dialogueLines.filter((x) => x.id !== d.id) })}>删</button>
                      </div>
                      <input aria-label={`台词${i + 1}内容`} className="mt-2 w-full rounded-md border border-[var(--border)] bg-[var(--paper)] px-2.5 py-2 text-[13px]"
                        value={d.line} placeholder="台词原文"
                        onChange={(e) => patch({ dialogueLines: proj.dialogueLines.map((x) => x.id === d.id ? { ...x, line: e.target.value } : x) })} />
                      <input aria-label={`台词${i + 1}对方反应`} className="mt-2 w-full rounded-md border border-[var(--border)] bg-[var(--paper)] px-2.5 py-2 text-[13px]"
                        value={d.reaction} placeholder={isSoloLifeProfile(proj) ? "对方反应（可空，碎碎念不用填）" : "对方反应（切反应镜的依据）"}
                        onChange={(e) => patch({ dialogueLines: proj.dialogueLines.map((x) => x.id === d.id ? { ...x, reaction: e.target.value } : x) })} />
                    </div>
                  ))}
                  {proj.dialogueLines.length === 0 && (
                    <p className="text-[12px] text-[var(--dim)]">还没有对白表：生成剧本时 AI 会一起给出，也可以点下面手加。</p>
                  )}
                  <button type="button" aria-label="添加一句台词" className={`${btnCls} w-full py-2.5`}
                    onClick={() => patch({ dialogueLines: [...proj.dialogueLines, mkDialogueLine({})] })}>＋ 添加一句台词</button>
                </div>
              </details>
              <details open={proj.setupPayoffs.length <= 6} className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
                <summary className="cursor-pointer text-[14px] font-medium">{isSoloLifeProfile(proj) ? "道具账本" : "伏笔与回收/账本"}（{proj.setupPayoffs.length}条）</summary>
                <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">{isSoloLifeProfile(proj) ? "关键道具/食物的来源、状态与去向（如买的食材最后怎么吃完、代价落在哪）。" : "埋点、回收时机、数字或道具状态。结尾回收主要伏笔、算账闭环；没写回收的自检会拦。"}</p>
                <div className="mt-2 space-y-2">
                  {proj.setupPayoffs.map((x, i) => (
                    <div key={x.id} className="rounded-md border border-[var(--border)] p-2.5">
                      <div className="flex items-center gap-2">
                        <span className="text-[12px] text-[var(--dim)]">{i + 1}.</span>
                        <input aria-label={`伏笔${i + 1}埋点`} className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--paper)] px-2.5 py-2 text-[13px]"
                          value={x.setup} placeholder="埋点（前面埋了什么）"
                          onChange={(e) => patch({ setupPayoffs: proj.setupPayoffs.map((y) => y.id === x.id ? { ...y, setup: e.target.value } : y) })} />
                        <button type="button" aria-label={`删除伏笔${i + 1}`} className="px-1 text-[13px] text-[var(--bad)]"
                          onClick={() => patch({ setupPayoffs: proj.setupPayoffs.filter((y) => y.id !== x.id) })}>删</button>
                      </div>
                      <input aria-label={`伏笔${i + 1}回收`} className="mt-2 w-full rounded-md border border-[var(--border)] bg-[var(--paper)] px-2.5 py-2 text-[13px]"
                        value={x.payoff} placeholder="回收（结尾怎么兑现）"
                        onChange={(e) => patch({ setupPayoffs: proj.setupPayoffs.map((y) => y.id === x.id ? { ...y, payoff: e.target.value } : y) })} />
                      <div className="mt-2 grid grid-cols-2 gap-2">
                        <input aria-label={`伏笔${i + 1}回收时机`} className="min-w-0 rounded-md border border-[var(--border)] bg-[var(--paper)] px-2.5 py-2 text-[13px]"
                          value={x.timing} placeholder="回收时机（如结尾算账时）"
                          onChange={(e) => patch({ setupPayoffs: proj.setupPayoffs.map((y) => y.id === x.id ? { ...y, timing: e.target.value } : y) })} />
                        <input aria-label={`伏笔${i + 1}账本`} className="min-w-0 rounded-md border border-[var(--border)] bg-[var(--paper)] px-2.5 py-2 text-[13px]"
                          value={x.ledger} placeholder="账本（金额/道具状态）"
                          onChange={(e) => patch({ setupPayoffs: proj.setupPayoffs.map((y) => y.id === x.id ? { ...y, ledger: e.target.value } : y) })} />
                      </div>
                    </div>
                  ))}
                  {proj.setupPayoffs.length === 0 && (
                    <p className="text-[12px] text-[var(--dim)]">还没有伏笔账本：生成剧本时 AI 会一起给出，也可以点下面手加。</p>
                  )}
                  <button type="button" aria-label="添加一条伏笔" className={`${btnCls} w-full py-2.5`}
                    onClick={() => patch({ setupPayoffs: [...proj.setupPayoffs, mkSetupPayoff({})] })}>＋ 添加一条伏笔</button>
                </div>
              </details>
            </>
          )}
        </div>
      );
    }

    if (step === 5) {
      const total = proj.shots.reduce((s, x) => s + x.duration, 0);
      const scriptStale = proj.shots.length > 0 && Boolean(proj.shotsScriptSig)
        && proj.shotsScriptSig !== storyboardBasisSig(proj);
      return (
        <div className="space-y-3">
          {!proj.script.trim() && (
            <p className="text-[12px] leading-5 text-[var(--bad)]">
              还没有剧本——先回第3步把剧本定下来，分镜直接按剧本拆。
              <button type="button" aria-label="去剧本步" className="ml-1 text-[var(--text)] underline" onClick={() => goStep(3)}>去第3步</button>
            </p>
          )}
          {scriptStale && (
            <p className="text-[12px] leading-5 text-[var(--bad)]">
              剧本/对白表/账本/资产名已改，分镜还是按旧版拆的，已复制出去的分镜图提示词/视频任务包已标过期。点下面「按剧本重新拆分镜」对齐。
            </p>
          )}
          <button type="button" aria-label="AI按剧本拆分镜" className={`${btnAccent} w-full py-3`}
            disabled={aiBusy !== null || !proj.script.trim()}
            onClick={() => void aiGenerate("storyboard", storyboardBriefFor(proj))}>
            {aiBusy === "storyboard" ? "AI 正在按剧本拆分镜…" : proj.shots.length > 0 ? "按剧本重新拆分镜" : "按剧本拆分镜"}
          </button>
          {proj.shots.length > 0 && (
            <>
              <p className="text-[12px] text-[var(--dim)]">共 {proj.shots.length} 镜 · 约 {total} 秒{isDialogueProfile(proj) ? `（目标约${proj.targetDuration}秒 · ${proj.aspectRatio}）` : ""} · 分 {groupShots(proj.shots, proj.formatProfile).length} 组生成视频{isDialogueProfile(proj) || total > 30 ? "（长片按8–12秒一组）" : "（总时长≤30秒一组）"}</p>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" aria-label="AI一键补神态和定格瞬间" className={`${btnCls} py-2.5`}
                  disabled={aiBusy !== null}
                  onClick={() => void aiGenerate("expression", "只为已有分镜补/重写神态和定格瞬间：萌宠就是一个小小的人，逐镜按剧情写神态（情绪+强度+具体面部/身体动作+变化），该夸张就夸张、该平静就平静；每镜定一个最有代表性的定格瞬间（一句话，只落在一个场景）；神态与无表情标记矛盾的以定格瞬间状态为准修正。不改剧情、动作和运镜")}>
                  {aiBusy === "expression" ? "AI 正在补神态+定格…" : proj.shots.some((s) => !s.expression.trim() || !s.freezeMoment.trim()) ? `AI一键补神态+定格瞬间（${proj.shots.filter((s) => !s.expression.trim() || !s.freezeMoment.trim()).length}镜）` : "AI 重写神态+定格（不改剧情）"}
                </button>
                <button type="button" aria-label="AI按每镜动作重写运镜" className={`${btnCls} py-2.5`}
                  disabled={aiBusy !== null}
                  onClick={() => void aiGenerate("camera", "只重写已有分镜的景别/机位和运镜：结合每镜动作、神态强度、场景、时长选不同的运镜，情绪高潮镜近景或面部特写，写清方向速度、焦点和结尾落点，不改剧情和动作")}>
                  {aiBusy === "camera" ? "AI 正在设计运镜…" : "AI 按每镜动作重写运镜"}
                </button>
              </div>
              {proj.shots.some((s) => !s.expression.trim() || !s.freezeMoment.trim()) && (
                <p className="text-[12px] leading-5 text-[var(--bad)]">
                  有 {proj.shots.filter((s) => !s.expression.trim() || !s.freezeMoment.trim()).length} 镜还没填神态或定格瞬间——神态写清这一镜怎么演，定格瞬间是分镜图要画的那一瞬间。点「AI一键补神态+定格瞬间」，或在下面逐镜手填。
                </p>
              )}
              {proj.shots.some((s) => expressionConflict(s)) && (
                <p className="text-[12px] leading-5 text-[var(--bad)]">
                  有 {proj.shots.filter((s) => expressionConflict(s)).length} 镜神态与无表情标记矛盾——分镜图以定格瞬间状态为准，请修正下面对应镜的神态字段（或点上面 AI 一键补齐自动修正）。
                </p>
              )}
            </>
          )}
          {proj.shots.map((shot, i) => (
            <div key={shot.id} className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
              <div className="flex items-baseline gap-2">
                <p className="serif shrink-0 text-[15px] font-semibold">镜{i + 1}</p>
                <span className="shrink-0 text-[12px] text-[var(--dim)]">{shot.duration}秒{shot.shotType ? ` · ${shot.shotType}镜` : ""}{shot.speaker ? ` · ${shot.speaker}${shot.dialogueChannel ? `（${shot.dialogueChannel}）` : ""}` : ""}</span>
                {!shot.expression.trim() && <span className="shrink-0 whitespace-nowrap text-[12px] text-[var(--bad)]">神态待补</span>}
                {!shot.freezeMoment.trim() && <span className="shrink-0 whitespace-nowrap text-[12px] text-[var(--bad)]">定格待补</span>}
                {expressionConflict(shot) && <span className="shrink-0 whitespace-nowrap text-[12px] text-[var(--bad)]">神态矛盾待修正</span>}
                {isCalmShot(shot) && <span className="shrink-0 whitespace-nowrap text-[12px] text-[var(--dim)]">无表情·自然状态</span>}
                {shot.needsConfirm && <span className="shrink-0 whitespace-nowrap text-[12px] text-[var(--bad)]">动作已改，分镜图待确认</span>}
                <span className="flex-1" />
                <button type="button" aria-label={`上移镜${i + 1}`} className="px-1 text-[var(--dim)]" disabled={i === 0}
                  onClick={() => { const shots = [...proj.shots]; [shots[i - 1], shots[i]] = [shots[i]!, shots[i - 1]!]; patch({ shots }); }}>↑</button>
                <button type="button" aria-label={`下移镜${i + 1}`} className="px-1 text-[var(--dim)]" disabled={i === proj.shots.length - 1}
                  onClick={() => { const shots = [...proj.shots]; [shots[i + 1], shots[i]] = [shots[i]!, shots[i + 1]!]; patch({ shots }); }}>↓</button>
                <button type="button" aria-label={`删除镜${i + 1}`} className="px-1 text-[var(--bad)]"
                  onClick={() => patch({ shots: proj.shots.filter((s) => s.id !== shot.id) })}>删</button>
              </div>
              {shot.shotSize && <p className="mt-0.5 text-[12px] leading-5 text-[var(--dim)]">{shot.shotSize}</p>}
              <div className="mt-2 space-y-2">
                {textField("画面动作", shot.action, (v) => updateShot(shot.id, { action: v }), 2)}
                {textField("定格瞬间（分镜图只画这一瞬间）", shot.freezeMoment, (v) => updateShot(shot.id, { freezeMoment: v }), 2, "一句话：主体姿势+位置+正在做的那一下，只落在一个场景。如：小猫坐在考场门口台阶上，抬起一只爪子正要推开玻璃门，书包滑到肩膀一侧。")}
                {textField("神态（情绪·强度·具体动作）", shot.expression, (v) => updateShot(shot.id, { expression: v }), 3, "像给真人演员写表演，如：情绪：震惊（强度5/5）；面部：瞪大眼、张大嘴、双爪捂脸；身体：猛地后仰、椅子差点翻倒；变化：开镜专注看手机，看到消息瞬间弹起来。平静的镜就写：无表情，自然状态：眼神放松、呼吸平稳。")}
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className={labelCls}>时长(秒)</label>
                    <input aria-label="时长秒" type="number" min={isDialogueProfile(proj) ? 2 : 5} max={30} className={`${inputCls} mt-1`} value={shot.duration}
                      onChange={(e) => updateShot(shot.id, { duration: Math.max(1, Number(e.target.value) || 1) })} />
                  </div>
                  <div className="col-span-2">{textField("景别/机位", shot.shotSize, (v) => updateShot(shot.id, { shotSize: v }))}</div>
                </div>
                {textField("运镜（方向速度 · 焦点 · 停在哪）", shot.camera, (v) => updateShot(shot.id, { camera: v }), 2, "如：低机位贴地缓推、缓停收尾，从中景推到近景，焦点锁在鼻尖，最后停在脸部占画面大半")}
                {textField("所用场景", shot.scene, (v) => updateShot(shot.id, { scene: v }))}
                {textField("后期字幕/台词稿（后期手动加，不进生成提示词）", shot.subtitle, (v) => updateShot(shot.id, { subtitle: v }))}
                {isDialogueProfile(proj) && (
                  <>
                    <div className="grid grid-cols-3 gap-2">
                      <div>
                        <label className={labelCls}>镜头类型</label>
                        <select aria-label={`镜${i + 1}镜头类型`} className={`${inputCls} mt-1`} value={shot.shotType}
                          onChange={(e) => updateShot(shot.id, { shotType: e.target.value })}>
                          <option value="">未标</option>
                          <option value="对白">对白</option>
                          <option value="反应">反应</option>
                          <option value="插入">插入</option>
                          <option value="动作">动作</option>
                          <option value="交代">交代</option>
                        </select>
                      </div>
                      <div>
                        <label className={labelCls}>说话人</label>
                        <input aria-label={`镜${i + 1}说话人`} className={`${inputCls} mt-1`} value={shot.speaker}
                          placeholder="谁说"
                          onChange={(e) => updateShot(shot.id, { speaker: e.target.value })} />
                      </div>
                      <div>
                        <label className={labelCls}>声音位置</label>
                        <select aria-label={`镜${i + 1}声音位置`} className={`${inputCls} mt-1`} value={shot.dialogueChannel}
                          onChange={(e) => updateShot(shot.id, { dialogueChannel: e.target.value })}>
                          <option value="">未标</option>
                          <option value="画内">画内</option>
                          <option value="画外">画外</option>
                          <option value="电话">电话</option>
                          <option value="系统提示">系统提示</option>
                          <option value="无">无</option>
                        </select>
                      </div>
                    </div>
                    {textField("连续性账本（本镜）", shot.continuityState, (v) => updateShot(shot.id, { continuityState: v }), 2, isSoloLifeProfile(proj) ? "穿搭=雨衣/家居服/浴帽；标志色配饰=黄色发夹；道具/食物状态。如：穿搭=家居服；配饰=黄帽子；螺蛳粉=已下锅" : "道具=持有者/位置/状态；污渍破损是否保留；手机餐盒颜色款式；金额=数字。如：餐盒=主角手里完好；手机=黑色；余额=140元")}
                  </>
                )}
                <details>
                  <summary className="cursor-pointer text-[12px] text-[var(--dim)]">声音与衔接</summary>
                  <div className="mt-2 space-y-2">
                    {textField("后期声音稿（叫声/台词/音乐，后期手动配）", shot.sound, (v) => updateShot(shot.id, { sound: v }))}
                    {textField("与下一镜怎么衔接（顺运镜，或在自然点切镜）", shot.continuity, (v) => updateShot(shot.id, { continuity: v }), 2)}
                  </div>
                </details>
              </div>
            </div>
          ))}
          <button type="button" aria-label="添加一镜" className={`${btnCls} w-full py-2.5`}
            onClick={() => patch({ shots: [...proj.shots, mkShot({})] })}>＋ 添加一镜</button>
        </div>
      );
    }

    if (step === 4) {
      const pendingGen = proj.assets.filter((a) => !a.imageId && a.candidates.length === 0);
      const awaitingPick = proj.assets.filter((a) => !a.imageId && a.candidates.length > 0).length;
      const reusableAssets = proj.assets
        .map((a) => ({ a, matches: reuseMatchesFor(a) }))
        .filter((x) => x.matches.length > 0);
      return (
        <div className="space-y-3">
          {isSoloLifeProfile(proj) && (
            <p className="rounded-md border border-[rgba(242,239,230,0.55)] bg-[var(--paper)] p-3 text-[13px] leading-5">
              单人生活档资产：按场景类型定风格——家里明亮奶油，超市/街道/餐馆按场所本身干净明亮生成、不硬塞奶油家具；
              角色/道具中性干净背景，标志色配饰贯穿全片，招牌/包装等剧情文字写进每张卡的「穿戴/文字锁定说明」、不可镜像乱码。
              干净分离不变：场景无主角、道具单件、角色单独。
            </p>
          )}
          {isDramaProfile(proj) && (
            <p className="rounded-md border border-[rgba(242,239,230,0.55)] bg-[var(--paper)] p-3 text-[13px] leading-5">
              职业对白短剧档资产：场景按真实地点生成（生活痕迹与适度磨损保留、不洗成样板间），
              角色做穿戴版三视图（职业装/帽子/背带/随身箱包正侧背一致），招牌/箱体 Logo 等剧情文字
              写进每张卡的「穿戴/文字锁定说明」、不可镜像乱码。干净分离不变：场景无主角、道具单件、角色单独。
            </p>
          )}
          <p className="text-[13px] leading-5 text-[var(--dim)]">
            这一步是定素材（剧本之后、分镜拆解之前）：AI 依据剧本（+主题/对白表/账本）自动分析角色/场景/道具建卡，
            只分析能画成一张资产图的具体名词实体——角色、场景地点（客厅/超市/火锅店）、道具物件（雨伞/火锅/桌子）；
            窗边/桌边/沙发旁这类方位词组，以及动作、情绪、天气、氛围，一律不建卡。你自己手动建/改名的卡不受这个限制。
            并优先检查之前项目有没有可复用的锁定资产——同一萌宠/场景/道具复用旧图，
            你的萌宠宇宙里同一事物一直保持一致。自动匹配发现可复用的会在资产卡上提示，
            你选「复用这个」确认后才复制进本项目，不会自动套用；你也可以点每张卡上的「从宇宙库选」，
            自己从库里手动挑一件填入这张卡；不用就生成新的或自己上传。
            生图会结合剧本上下文定样子——剧情需要什么就生成什么（要真校车就生成真校车，不会生成玩具模型）。
            生成图不满意，在卡上写「增强提示词」说明想要的样子或改哪里，AI 融合后再生成。
            角色图只有角色、场景图只有空场景（不会出现萌宠）、道具图只有道具，融合等到分镜图步。
            全部锁定后，在页面最后保存/导出，再下一步拆分镜。
          </p>
          {aiBusy === "extract" && (
            <p className="text-[13px] text-[var(--text)]">AI 正在依据剧本分析名词实体（角色/场景地点/道具物件）…</p>
          )}
          {reuseChecking && universeAssets.length > 0 && (
            <p className="text-[13px] text-[var(--text)]">正在检查之前的资产有没有可复用的…</p>
          )}
          {reusableAssets.length > 0 && (
            <div className="rounded-md border border-[rgba(242,239,230,0.55)] bg-[var(--paper)] p-3">
              <p className="serif text-[15px] font-semibold">发现可复用资产（{reusableAssets.length} 项）</p>
              <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
                {reusableAssets.map((x) => `「${x.a.name}」可复用《${x.matches[0]!.uni.projectTitle}》的 ${x.matches[0]!.uni.code}「${x.matches[0]!.uni.name}」`).join("；")}。
                在下面对应资产卡里选「复用这个」并确认，就会把图复制进本项目锁定；不用就点「不用，生成新的」。
                也可以点对应资产卡上的「从宇宙库选」，自己从库里手动挑。
              </p>
            </div>
          )}
          <div className="flex gap-2">
            <button type="button" aria-label="一键生成全部待生成资产" className={`${btnAccent} flex-1 py-3`}
              disabled={batchGen !== null || aiBusy === "extract" || pendingGen.length === 0}
              onClick={() => void generateAllAssets()}>
              {batchGen
                ? `正在生成 ${batchGen.done}/${batchGen.total} 项（同时${BATCH_CONCURRENCY}项，其余排队）…`
                : pendingGen.length > 0
                  ? `一键生成全部（${pendingGen.length}项，每项2张）`
                  : "没有待生成的资产"}
            </button>
            {batchGen ? (
              <button type="button" aria-label="停止一键生成" className={`${btnCls} py-3`}
                onClick={() => { batchCancelRef.current = true; showToast("正在生成的这几项跑完就停，排队的不再开始"); }}>
                停止
              </button>
            ) : (
              <button type="button" aria-label="重新分析资产" className={`${btnCls} py-3`}
                disabled={aiBusy !== null || !proj.script.trim()}
                onClick={() => void aiGenerate("extract", "结合剧本（+主题/对白表/账本），只分析能画成一张资产图的具体名词实体：全部角色、场景地点、道具物件，只提取还没有建卡的；窗边/桌边/沙发旁等方位词组与动作、情绪、天气、氛围一律不要")}>
                {aiBusy === "extract" ? "分析中…" : "重新分析"}
              </button>
            )}
          </div>
          {awaitingPick > 0 && !batchGen && (
            <p className="text-[12px] text-[var(--dim)]">有 {awaitingPick} 项已有候选图，选1张锁定即可，不用重新生成。</p>
          )}
          {proj.assets.map((asset, ai) => {
            const locked = imgOf(asset.imageId);
            const genKey = `asset:${asset.id}`;
            const code = assetCode(asset, ai);
            const lockedEntry = assetEntries().find((e) => e.code === code && e.img.id === asset.imageId);
            const reuseMatches = reuseMatchesFor(asset);
            // 已锁定候选区默认折叠（说明+候选大图太占位置），手动展开或
            // 点重新生成/上传/从宇宙库选才展开；未锁定正常展开选图。
            const candidatesExpanded = !locked || expandedAssetIds.has(asset.id);
            const candidateBusy = genBusyKeys.has(genKey);
            const candidateFailed = slotsByKey[genKey]?.some((s) => s.status === "fail") ?? false;
            const showCandidateToggle = Boolean(locked) && (candidatesExpanded || asset.candidates.length > 0 || candidateBusy || candidateFailed);
            return (
              <div key={asset.id} className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
                <div className="flex items-center gap-2">
                  <span className="shrink-0 rounded bg-[var(--surface)] px-1.5 py-1 text-[12px] font-medium">{code}</span>
                  <select aria-label="资产类型" className="rounded-md border border-[var(--border)] bg-[var(--paper)] px-2 py-2 text-[13px]"
                    value={asset.kind} onChange={(e) => updateAsset(asset.id, { kind: e.target.value as Asset["kind"] })}>
                    <option value="角色">角色</option>
                    <option value="场景">场景</option>
                    <option value="道具">道具</option>
                  </select>
                  <input aria-label="资产名称" className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--paper)] px-3 py-2 text-[14px]"
                    value={asset.name} placeholder="名称"
                    onChange={(e) => updateAsset(asset.id, { name: e.target.value })} />
                  {locked
                    ? <span className="text-[12px] text-[var(--ok)]">已锁定</span>
                    : <span className="text-[12px] text-[var(--bad)]">未锁定</span>}
                  <button type="button" aria-label={`删除资产 ${asset.name}`} className="px-1 text-[var(--bad)]"
                    onClick={() => patch({ assets: proj.assets.filter((a) => a.id !== asset.id) })}>删</button>
                </div>
                {reuseMatches.length > 0 && (
                  <div className="mt-2 rounded-md border border-[rgba(242,239,230,0.55)] bg-[var(--surface)] p-2.5">
                    <p className="text-[13px] font-semibold">发现可复用资产</p>
                    <p className="mt-0.5 text-[11px] leading-4 text-[var(--dim)]">
                      之前锁定的同一{asset.kind}可以直接复用，保持宇宙一致；选了并确认才复制进本项目，不会自动套用。
                    </p>
                    <div className="mt-2 space-y-2">
                      {reuseMatches.map((m) => (
                        <div key={m.uni.key} className="flex gap-2">
                          <button type="button" aria-label={`查看可复用资产 ${m.uni.name}`} className="shrink-0" onClick={() => setLightbox(m.uni.img)}>
                            <img src={m.uni.img.url} alt={`${m.uni.kind} ${m.uni.name}`} className="h-20 w-16 rounded-md object-cover" />
                          </button>
                          <div className="min-w-0 flex-1">
                            <p className="text-[13px]">
                              {m.score >= 85 && <span className="mr-1 rounded bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--on-accent)]">推荐复用</span>}
                              {m.uni.code}「{m.uni.name}」
                            </p>
                            <p className="mt-0.5 text-[11px] leading-4 text-[var(--dim)]">
                              {m.uni.key.startsWith("self:") ? "本项目第1步已选" : `来自《${m.uni.projectTitle}》（p${m.uni.projectId}）`} · {m.reason}
                            </p>
                            <p className="break-all text-[10px] leading-4 text-[var(--faint)]">原文件：{m.uni.sourcePath}</p>
                            <button type="button" aria-label={`复用 ${m.uni.name} 到 ${asset.name}`}
                              className={`${btnCls} mt-1.5 px-3 py-1.5 text-[12px]`}
                              disabled={reuseBusyKey !== null}
                              onClick={() => askReuseAsset(asset, m.uni)}>
                              {reuseBusyKey === m.uni.key ? "复制中…" : "复用这个"}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                    <button type="button" aria-label={`不用复用 ${asset.name} 生成新的`}
                      className={`${btnCls} mt-2 px-3 py-1.5 text-[12px]`}
                      onClick={() => dismissReuseFor(asset, reuseMatches)}>
                      不用，生成新的
                    </button>
                  </div>
                )}
                {locked && (
                  <button type="button" aria-label="查看锁定图" className="mt-2 block" onClick={() => setLightbox(locked)}>
                    <img src={locked.url} alt={`${asset.kind} ${asset.name}`} className="max-h-56 w-full rounded-md object-cover" />
                  </button>
                )}
                {locked && asset.reusedFrom && (
                  <p className="mt-1.5 break-all text-[11px] leading-4 text-[var(--dim)]">
                    已复用自《{asset.reusedFrom.projectTitle}》（p{asset.reusedFrom.projectId}）{asset.reusedFrom.code}「{asset.reusedFrom.name}」，
                    复制：{asset.reusedFrom.sourcePath} → {lockedEntry?.fullPath ?? projectDir(projectId) + assetRelativePath(asset.kind, code, asset.name)}
                    （独立副本，源项目删除不影响本项目；保存时助手会把文件复制进本项目目录）
                  </p>
                )}
                {lockedEntry && (
                  <p className="mt-1.5 break-all text-[11px] leading-4 text-[var(--dim)]">
                    {code} 将保存为：{lockedEntry.fullPath}
                  </p>
                )}
                {lockedEntry && diskSavedLoaded && (() => {
                  const prog = saveProgress?.items.find((i) => i.code === lockedEntry.code);
                  if (isEntrySaved(lockedEntry) || prog?.status === "已存") {
                    return <p className="mt-1 text-[11px] text-[var(--ok)]">✓ 已存入助手电脑</p>;
                  }
                  if (prog && (prog.status === "落盘中" || prog.status === "上传中" || prog.status === "等待")) {
                    return <p className="mt-1 text-[11px] text-[var(--text)]">后台保存中：{prog.status}{prog.note ? `（${prog.note}）` : ""}…</p>;
                  }
                  if (prog?.status === "失败") {
                    return <p className="mt-1 text-[11px] text-[var(--bad)]">保存失败{prog.note ? `：${prog.note}` : ""}，到页面最后再点一次补存</p>;
                  }
                  return <p className="mt-1 text-[11px] text-[var(--text)]">待存：锁定后会自动后台存入助手电脑</p>;
                })()}
                <div className="mt-2 flex gap-2">
                  <button type="button" aria-label={`AI生成${asset.name}资产图`}
                    className="min-w-0 flex-1 whitespace-nowrap rounded-full bg-[var(--text)] px-1.5 py-2 text-[12px] font-semibold text-[var(--bg)] disabled:opacity-50"
                    disabled={genBusyKeys.has(genKey) || batchGen !== null} onClick={() => askGenerateAsset(asset)}>
                    {genBusyKeys.has(genKey)
                      ? batchGen ? "生成中…" : `生成中 ${genElapsed}秒…`
                      : batchGen?.queue.includes(asset.id)
                        ? "排队中…"
                        : asset.candidates.length > 0 ? "重新生成2张" : asset.kind === "角色" ? "AI三视图2张" : "AI生成2张"}
                  </button>
                  <button type="button" aria-label={`上传${asset.name}图片`}
                    className="min-w-0 flex-1 whitespace-nowrap rounded-md border border-[var(--border)] bg-[var(--paper)] px-1.5 py-2 text-[12px]"
                    disabled={uploading !== null} onClick={() => { expandAssetCandidates(asset.id); pickFile({ kind: "asset", id: asset.id }); }}>
                    自己上传
                  </button>
                  <button type="button" aria-label={`从萌宠宇宙库为${asset.name || code}手动选图`}
                    className="min-w-0 flex-1 whitespace-nowrap rounded-md border border-[var(--border)] bg-[var(--paper)] px-1.5 py-2 text-[12px]"
                    disabled={reuseBusyKey !== null} onClick={() => openUniverseLibrary(asset)}>
                    从宇宙库选（{universeAssets.filter((u) => u.kind === asset.kind).length}）
                  </button>
                </div>
                {isDialogueProfile(proj) && (
                  <div className="mt-2">
                    <label className={labelCls}>穿戴/文字锁定说明</label>
                    <input aria-label={`穿戴文字锁定说明 ${asset.name || code}`} className={`${inputCls} mt-1`}
                      value={asset.lockNote}
                      placeholder={isSoloLifeProfile(proj) ? (asset.kind === "角色" ? "标志色配饰的样子与颜色，正侧背一致；换装链写这里" : asset.kind === "场景" ? "招牌等剧情文字的准确字样与位置" : "包装/Logo准确字样、颜色款式") : asset.kind === "角色" ? "职业装/帽子/背带/箱包的样子与 Logo 字样，正侧背一致" : asset.kind === "场景" ? "招牌/菜单墙等剧情文字的准确字样与位置" : "Logo/招牌准确字样、颜色款式、磨损状态"}
                      onChange={(e) => updateAsset(asset.id, { lockNote: e.target.value })} />
                  </div>
                )}
                <div className="mt-2 flex gap-2">
                  <input {...FIELDS.aiStage.brief} aria-label={`增强提示词 ${asset.name || code}`}
                    className="min-w-0 flex-1 rounded-md border border-[var(--border)] bg-[var(--paper)] px-3 py-2 text-[13px]"
                    value={asset.enhancePrompt}
                    placeholder={asset.kind === "场景" ? "增强提示词：想要的样子/改哪里，如：换成黄昏暖光、加一扇落地窗" : asset.kind === "角色" ? "增强提示词：想要的样子/改哪里，如：背景换成浅粉色、光线更柔和" : "增强提示词：想要的样子/改哪里，如：换成红色、材质改成木头"}
                    onChange={(e) => updateAsset(asset.id, { enhancePrompt: e.target.value })} />
                  <button type="button" aria-label={`按增强词生成${asset.name || code}`}
                    className="shrink-0 whitespace-nowrap rounded-md border border-[rgba(242,239,230,0.55)] px-3 py-2 text-[12px] font-medium text-[var(--text)] disabled:opacity-50"
                    disabled={!asset.enhancePrompt.trim() || enhancingId !== null || genBusyKeys.has(genKey) || batchGen !== null}
                    onClick={() => void generateAssetEnhanced(asset)}>
                    {enhancingId === asset.id ? "AI 融合中…" : genBusyKeys.has(genKey) ? "生成中…" : "按增强词生成2张"}
                  </button>
                </div>
                {(asset.enhanceLog ?? []).length > 0 && (
                  <div className="mt-1.5 space-y-0.5">
                    {(asset.enhanceLog ?? []).slice(0, 3).map((log, li) => (
                      <p key={`${log.at}-${li}`} className="text-[11px] leading-4 text-[var(--dim)]">
                        增强记录{log.at ? ` ${new Date(log.at).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}` : ""}：「{log.text}」→ 生成{log.imageIds.length}张
                      </p>
                    ))}
                  </div>
                )}
                {showCandidateToggle && (
                  <div className="mt-2 flex items-center gap-2">
                    <p className="min-w-0 flex-1 text-[12px] text-[var(--dim)]">
                      已锁定 · 候选{asset.candidates.length}张{candidateBusy ? " · 生成中…" : candidateFailed ? " · 有生成失败" : ""}
                    </p>
                    <button type="button"
                      aria-label={candidatesExpanded ? `收起${code}候选图` : `展开${code}候选图`}
                      aria-expanded={candidatesExpanded}
                      className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--paper)] px-3 py-1.5 text-[12px]"
                      onClick={() => candidatesExpanded ? collapseAssetCandidates(asset.id) : expandAssetCandidates(asset.id)}>
                      {candidatesExpanded ? "收起" : "展开"}
                    </button>
                  </div>
                )}
                {candidatesExpanded && candidateGrid({
                  genKey,
                  candidateIds: asset.candidates,
                  selectedId: asset.imageId,
                  selectLabel: "选这张锁定",
                  onSelect: (id) => {
                    // 换成自己生成的图就不再是复用副本，清掉来源记录。
                    // 锁定后候选区自动折叠，不占位置。
                    updateAsset(asset.id, { imageId: id, reusedFrom: null });
                    collapseAssetCandidates(asset.id);
                    showToast(asset.kind === "角色" ? "三视图已锁定，进图片库" : "已锁定，进图片库");
                  },
                  onRetry: (v) => void retrySlot(genKey, v, (ids) => updateAsset(asset.id, { candidates: [...new Set([...ids, ...asset.candidates])] })),
                })}
              </div>
            );
          })}
          <button type="button" aria-label="添加资产卡" className={`${btnCls} w-full py-2.5`}
            onClick={() => patch({ assets: [...proj.assets, mkAsset({ kind: "道具" })] })}>＋ 添加资产卡</button>
          <div className="space-y-2 border-t border-[var(--border)] pt-3">
            <p className="text-[13px] leading-5 text-[var(--dim)]">
              资产一锁定就后台自动存入助手电脑（原图直存、不用等全部锁完），选定的图进图片库，未选的候选不进。素材写入助手电脑目录
              <span className="break-all text-[var(--text)]"> {projectDir(projectId)}</span>，
              其中复用的资产会从源项目目录复制到本项目目录（清单里写清源→目标，独立副本不是引用），
              分镜图提示词会按编号引用这些文件；也可以导出资产包 zip 自己交接。
              按钮括号里是待存张数，只补还没存入助手电脑的、已存的不重复交；全部存好按钮变灰，换图或新锁定后会自动后台补存。
            </p>
            <div className="flex gap-2">
              {(() => {
                const lockedCount = assetEntries().length;
                const pendingCount = pendingAssetEntries().length;
                const allSaved = diskSavedLoaded && lockedCount > 0 && pendingCount === 0;
                return (
                  <button type="button" aria-label="准备锁定资产并交给助手保存"
                    className={allSaved
                      ? "flex-1 rounded-md bg-[var(--surface)] px-4 py-3 text-[13px] font-medium text-[var(--faint)]"
                      : `${btnAccent} flex-1 py-3`}
                    disabled={savingDisk !== null || !diskSavedLoaded || lockedCount === 0 || pendingCount === 0}
                    onClick={() => void saveToDisk("assets")}>
                    {savingDisk?.which === "assets"
                      ? `${savingDisk.phase} ${savingDisk.done}/${savingDisk.total}…`
                      : !diskSavedLoaded
                        ? "保存待存资产（读取保存状态…）"
                        : allSaved
                          ? "已全部存入助手电脑"
                          : `立即保存待存资产（待存${pendingCount}张）`}
                  </button>
                );
              })()}
              <button type="button" aria-label="导出资产包zip" className={`${btnCls} py-3`}
                disabled={assetEntries().length === 0} onClick={() => void exportMaterialZip("assets")}>
                导出资产包 zip
              </button>
            </div>
            {saveProgress && saveProgress.items.length > 0 && (
              <div className="space-y-1.5" aria-label="存图进度">
                <div className="flex items-center justify-between text-[12px] text-[var(--dim)]">
                  <span>{saveProgress.phase}</span>
                  <span>{saveProgress.items.filter((i) => i.status === "已存").length}/{saveProgress.items.length} 张</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface)]">
                  <div className="h-full rounded-full bg-[var(--text)] transition-all duration-500"
                    style={{ width: `${Math.round(saveProgress.items.filter((i) => i.status === "已存").length / saveProgress.items.length * 100)}%` }} />
                </div>
                <ul className="space-y-0.5">
                  {saveProgress.items.map((i) => (
                    <li key={i.code} className="flex items-baseline justify-between gap-2 text-[12px]">
                      <span className="min-w-0 truncate">{i.code} {i.name}</span>
                      <span className={i.status === "已存" ? "shrink-0 text-[var(--ok)]"
                        : i.status === "失败" ? "shrink-0 text-[var(--bad)]" : "shrink-0 text-[var(--text)]"}>
                        {i.status === "已存" ? "✓ 已存" : i.status}{i.note && i.status !== "已存" ? `（${i.note}）` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      );
    }

    if (step === 6) {
      const doneCount = proj.shots.filter((s, i) => shotDoneAt(s, i)).length;
      const checking = kfCheck?.projectId === projectId && kfCheck.status === "checking";
      const checkFailed = kfCheck?.projectId === projectId && kfCheck.status === "failed";
      return (
        <div className="space-y-3">
          <p className="text-[13px] leading-5 text-[var(--dim)]">
            {isSoloLifeProfile(proj) ? `单人生活档：分镜图按 ${proj.aspectRatio} 构图、精致生活实拍风，纯插入镜只画食物/道具不带角色。` : isDramaProfile(proj) ? `职业对白短剧档：分镜图按 ${proj.aspectRatio} 构图、真实地点风格，只带本镜连续性与入画范围。` : ""}
            每镜复制精简提示词到旁聊图生图（两段：给助手的操作说明 + 干净的生图提示词，
            只画定格瞬间、只列本镜实际用到的资产，不带剧本全文和字幕声音），
            选定后助手直接把分镜图存到助手电脑目录的 keyframes/ 下面，不用再上传回这里，也不用手动标记：
            每次进来自动检测目录里有没有这镜的图，有就自动折叠。前提是资产步已点「准备并交给助手保存」
            且助手确认落盘（或你已把资产包 zip 给了助手），旁聊才能读到素材文件。
          </p>
          {proj.shots.some((s) => !s.expression.trim() || !s.freezeMoment.trim()) && (
            <p className="text-[12px] leading-5 text-[var(--bad)]">
              有 {proj.shots.filter((s) => !s.expression.trim() || !s.freezeMoment.trim()).length} 镜还没填神态或定格瞬间——
              建议先回第5步点「AI一键补神态+定格瞬间」再生成；没填定格的镜暂时用动作第一段兜底。
            </p>
          )}
          {proj.shots.length > 0 && (
            <div className="flex items-center gap-2">
              <p className="text-[12px] text-[var(--dim)]">
                {checking && kfCheck?.present
                  ? `分镜图已保存 ${doneCount}/${proj.shots.length} 镜（后台检测未保存的镜，可直接复制）`
                  : checking
                    ? "正在检测已保存的分镜图…（可直接复制提示词，不用等）"
                    : checkFailed && kfCheck?.present
                    ? `分镜图已保存 ${doneCount}/${proj.shots.length} 镜（本次检测没成功，按上次检测结果）`
                    : checkFailed
                      ? "检测没成功，下面先按之前的标记显示，点「重新检测」再试"
                      : `分镜图已保存 ${doneCount}/${proj.shots.length} 镜`}
              </p>
              <span className="flex-1" />
              <button type="button" aria-label="重新检测已保存的分镜图" className={btnCls}
                disabled={checking || !projectId}
                onClick={() => { if (projectId) void runKeyframeCheck(projectId, true); }}>
                {checking ? "检测中…" : "重新检测"}
              </button>
            </div>
          )}
          {proj.shots.length === 0 && <p className="py-6 text-center text-[13px] text-[var(--dim)]">还没有分镜，先回第5步拆分镜。</p>}
          {proj.shots.map((shot, i) => {
            const refs = lockedRefsForShot(shot);
            const done = shotDoneAt(shot, i);
            const legacyImg = imgOf(shot.keyframeImageId);
            const code = shotCode(shot, i);
            const expanded = !done || expandedKfShots.has(shot.id);
            if (!expanded) {
              return (
                <div key={shot.id} id={`kf-shot-${shot.id}`}
                  className="flex items-center gap-2 rounded-md border border-[var(--border)] bg-[var(--paper)] px-3 py-2">
                  <p className="serif text-[14px] font-semibold">{code} 镜{i + 1}</p>
                  <span className="text-[12px] text-[var(--ok)]">已保存</span>
                  {shot.needsConfirm && <span className="text-[12px] text-[var(--bad)]">动作改过待确认</span>}
                  <span className="flex-1" />
                  <button type="button" aria-label={`展开镜${i + 1}分镜图详情`} className={btnCls}
                    onClick={() => setExpandedKfShots((prev) => new Set(prev).add(shot.id))}>
                    展开
                  </button>
                </div>
              );
            }
            return (
              <div key={shot.id} id={`kf-shot-${shot.id}`} className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
                <div className="flex items-baseline gap-2">
                  <p className="serif text-[15px] font-semibold">{code} 镜{i + 1} <span className="text-[12px] font-normal text-[var(--dim)]">{shot.duration}秒 · {shot.shotSize}</span></p>
                  <span className="flex-1" />
                  {done
                    ? <span className="shrink-0 text-[12px] text-[var(--ok)]">已保存</span>
                    : <span className="shrink-0 text-[12px] text-[var(--bad)]">待生成</span>}
                  {done && (
                    <button type="button" aria-label={`收起镜${i + 1}分镜图详情`} className={btnCls}
                      onClick={() => setExpandedKfShots((prev) => { const n = new Set(prev); n.delete(shot.id); return n; })}>
                      收起
                    </button>
                  )}
                </div>
                <p className="mt-1 text-[13px]">定格瞬间：{freezeMomentOf(shot) || shot.action}{!shot.freezeMoment.trim() && <span className="text-[var(--bad)]">（未填定格，暂用动作第一段，回第5步补）</span>}</p>
                <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">神态（定格状态）：{freezeExpressionState(shot)}</p>
                {expressionConflict(shot) && <p className="mt-1 text-[12px] leading-5 text-[var(--bad)]">神态与无表情标记矛盾，已以定格瞬间状态为准——建议回第5步修正神态字段。</p>}
                {keyframeStale(shot, i)
                  ? <p className="mt-1 text-[12px] leading-5 text-[var(--bad)]">已复制的提示词已过期：分镜改过，旧版和现在的分镜对不上，重新复制下面这份最新版再生成。</p>
                  : proj.promptSigs.keyframe[shot.id]
                    ? <p className="mt-1 text-[12px] text-[var(--ok)]">已复制的提示词与当前分镜一致（签名 {shotSig(shot, i)}）。</p>
                    : null}
                {shot.needsConfirm && <p className="mt-1 text-[12px] text-[var(--bad)]">动作改过，已保存的分镜图可能对不上，建议重新复制提示词生成。</p>}
                <div className="mt-2 space-y-1">
                  <p className="text-[11px] text-[var(--dim)]">需参考的素材文件：</p>
                  {refs.length === 0 && <p className="text-[11px] text-[var(--bad)]">无（先去资产步锁定图片并交给助手保存，或导出资产包给助手）</p>}
                  {refs.map((r, ri) => (
                    <p key={ri} className="flex items-center gap-1.5 text-[11px] leading-4">
                      <img src={r.img.url} alt={r.label} className="h-6 w-5 shrink-0 rounded-sm object-cover" />
                      <span className="break-all"><b>{r.code}</b> {r.label}：{r.path}</span>
                    </p>
                  ))}
                </div>
                {legacyImg && (
                  <button type="button" aria-label="查看分镜图" className="mt-2 block" onClick={() => setLightbox(legacyImg)}>
                    <img src={legacyImg.url} alt={`镜${i + 1}分镜图`} className="max-h-64 w-full rounded-md object-cover" />
                  </button>
                )}
                <p className="mt-1.5 break-all text-[11px] leading-4 text-[var(--dim)]">
                  {code} {done ? "已保存为" : "选定后助手保存为"}：{keyframePathOf(shot, i)}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" aria-label={`复制镜${i + 1}分镜图生成提示词`} className={btnCls}
                    disabled={!freezeMomentOf(shot)}
                    onClick={() => void copyKeyframePrompt(shot, i)}>
                    {!freezeMomentOf(shot)
                      ? "先补定格瞬间再复制"
                      : keyframeStale(shot, i)
                        ? "重新复制提示词（旧版已过期）"
                        : done ? "重新复制提示词（重做这镜）" : "复制分镜图生成提示词"}
                  </button>
                </div>
                <details className="mt-2">
                  <summary className="cursor-pointer text-[12px] text-[var(--dim)]">提示词内容</summary>
                  <pre className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-[var(--dim)]">{keyframePrompt(shot, i)}</pre>
                </details>
              </div>
            );
          })}
        </div>
      );
    }

    if (step === 7) {
      const groups = groupShots(proj.shots, proj.formatProfile);
      const issues = consistencyIssues();
      const errors = issues.filter((x) => x.level === "error");
      const warnings = issues.filter((x) => x.level === "warn");
      const staleGroups = groups.filter((g) => videoStale(g.group)).map((g) => g.group);
      return (
        <div className="space-y-3">
          <p className="text-[13px] leading-5 text-[var(--dim)]">
            {isSoloLifeProfile(proj) ? `单人生活档（${proj.aspectRatio} · 约${proj.targetDuration}秒）：任务包操作说明带逐句碎碎念/画外音口型时序与环境声，精简风格句不重复全文，组内主镜+插入反应短镜。` : isDramaProfile(proj) ? `职业对白短剧档（${proj.aspectRatio} · 约${proj.targetDuration}秒）：任务包操作说明带逐句对白与口型时序、画外/电话/系统声标记、环境声拟音清单，组内可含多个2–4秒短镜。` : ""}
            空间里不能直接生成视频。每组一键复制任务包到旁聊：操作说明带附件顺序与后期配音/字幕稿、生成提示词按几秒到几秒写每一镜，
            整组一次生成一条视频（{isDialogueProfile(proj) ? "长片按8–12秒一组" : "单组最长30秒，约10秒遵循最佳"}），任务包分操作说明（附件顺序与 @ImageN 标签对应，后期配音与字幕稿只放这里）+干净视频生成提示词（{isSoloLifeProfile(proj) ? "精致生活实拍" : "真实手机拍摄"}、参考图命名绑定、每镜分镜图作开场帧；成片无声无字幕，声音和字幕后期手动配）。
            分镜图是否齐全按进这步时自动检测 keyframes/ 目录的结果算（缺哪镜组卡上会标）。成片传回来归档。
          </p>
          {proj.shots.length > 0 && (
            <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
              <p className="text-[13px] leading-5">
                {proj.shots.some((x) => !x.expression.trim())
                  ? `有 ${proj.shots.filter((x) => !x.expression.trim()).length} 镜还没填神态，先点下面补神态+定格瞬间再复制任务包。`
                  : proj.shots.some((x) => !x.camera.trim())
                    ? "有镜头的运镜还是旧版简写（只有「推近/跟拍」这类）。点下面让 AI 结合每镜动作、神态和场景逐镜重写运镜，剧情和动作不动，任务包立刻变新版。"
                    : "每镜运镜和神态都已单独设计，任务包操作说明有后期配音与字幕稿，生成提示词逐镜带神态表演与运镜。不满意可以让 AI 换一版，剧情和动作不动。"}
              </p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button type="button" aria-label="AI一键补神态和定格瞬间" className={`${btnAccent} py-2.5`}
                  disabled={aiBusy !== null}
                  onClick={() => void aiGenerate("expression", "只为已有分镜补/重写神态和定格瞬间：萌宠就是一个小小的人，逐镜按剧情写清情绪、强度、具体面部动作和身体语言并定一个定格瞬间，该夸张就夸张、该平静就平静，表演重要的镜改近景或面部特写，不改剧情、动作和运镜")}>
                  {aiBusy === "expression" ? "AI 正在补神态+定格…" : "AI一键补神态+定格瞬间"}
                </button>
                <button type="button" aria-label="AI重写全部运镜" className={`${btnCls} py-2.5`}
                  disabled={aiBusy !== null}
                  onClick={() => void aiGenerate("camera", "只重写已有分镜的景别/机位和运镜：结合每镜动作、神态强度、场景、时长选不同的运镜，情绪高潮镜近景或面部特写，写清方向速度、焦点和结尾落点，不改剧情和动作")}>
                  {aiBusy === "camera" ? "AI 正在设计运镜…" : "AI 按每镜动作重写运镜"}
                </button>
              </div>
            </div>
          )}
          {proj.shots.length > 0 && (
            <div className={`rounded-md border bg-[var(--paper)] p-3 ${errors.length > 0 ? "border-[var(--bad)]" : "border-[var(--border)]"}`}>
              <p className="serif text-[15px] font-semibold">
                一致性自检{errors.length > 0 ? `：${errors.length} 处不一致，先修再复制` : "通过"}
              </p>
              <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
                任务包由分镜表派生：{proj.shots.length} 镜 · 共 {proj.shots.reduce((s, x) => s + x.duration, 0)} 秒 ·
                神态/资产编号逐镜引用分镜原文，台词/叫声/字幕只进操作说明的后期稿、不进干净提示词。
                {staleGroups.length > 0 && `第 ${staleGroups.join("、")} 组已复制的任务包已过期（分镜改过），下面预览已是新版，重新复制才算数。`}
              </p>
              {errors.map((x, i) => (
                <p key={`e${i}`} className="mt-1 text-[12px] leading-5 text-[var(--bad)]">✕ {x.text}</p>
              ))}
              {warnings.map((x, i) => (
                <p key={`w${i}`} className="mt-1 text-[12px] leading-5 text-[var(--dim)]">· {x.text}</p>
              ))}
              {errors.length === 0 && warnings.length === 0 && (
                <p className="mt-1 text-[12px] text-[var(--ok)]">镜数、时长、神态、资产编号全部对齐，干净提示词无声无字幕，可以复制任务包。</p>
              )}
            </div>
          )}
          {groups.length === 0 && <p className="py-6 text-center text-[13px] text-[var(--dim)]">还没有分镜，先回第5步。</p>}
          {groups.map((g) => {
            const status = proj.groupStatus[String(g.group)] ?? "待生成";
            const video = imgOf(proj.groupVideos[String(g.group)]);
            const missingKf = g.shots.filter((s) => !shotDoneAt(s, proj.shots.indexOf(s))).length;
            return (
              <div key={g.group} className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
                <div className="flex items-baseline gap-2">
                  <p className="serif text-[15px] font-semibold">第{g.group}组</p>
                  <span className="text-[12px] text-[var(--dim)]">{g.shots.length}镜 · {g.seconds}秒</span>
                  {missingKf > 0 && <span className="text-[12px] text-[var(--bad)]">{missingKf}镜缺分镜图</span>}
                  {videoStale(g.group) && <span className="text-[12px] font-medium text-[var(--bad)]">旧任务包已过期</span>}
                  <span className="flex-1" />
                  <select aria-label={`第${g.group}组状态`} className="rounded-md border border-[var(--border)] bg-[var(--paper)] px-2 py-1.5 text-[12px]"
                    value={status}
                    onChange={(e) => patch({ groupStatus: { ...proj.groupStatus, [String(g.group)]: e.target.value } })}>
                    {GROUP_STATUS.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </div>
                <div className="mt-2 flex gap-1.5 overflow-x-auto no-scrollbar">
                  {g.shots.map((shot) => {
                    const kf = imgOf(shot.keyframeImageId);
                    const idx = proj.shots.indexOf(shot);
                    return kf ? (
                      <button key={shot.id} type="button" aria-label={`镜${idx + 1}分镜图`} onClick={() => setLightbox(kf)}>
                        <img src={kf.url} alt={`镜${idx + 1}`} className="h-20 w-14 shrink-0 rounded object-cover" />
                      </button>
                    ) : (
                      <div key={shot.id} className="flex h-20 w-14 shrink-0 flex-col items-center justify-center gap-0.5 rounded bg-[var(--surface)] px-1 text-center text-[11px] text-[var(--dim)]">
                        <span>{shotCode(shot, idx)}</span>
                        <span className={shotDoneAt(shot, idx) ? "text-[var(--ok)]" : "text-[var(--bad)]"}>{shotDoneAt(shot, idx) ? "已保存" : "待生成"}</span>
                      </div>
                    );
                  })}
                </div>
                {video && <video src={video.url} controls playsInline className="mt-2 max-h-72 w-full rounded-md bg-black" aria-label={`第${g.group}组成片`} />}
                {videoStale(g.group) && (
                  <p className="mt-2 text-[12px] leading-5 text-[var(--bad)]">
                    分镜改过，你之前复制的第{g.group}组任务包已过期、和现在的分镜对不上。下面预览已同步新分镜，重新复制这份再去生成。
                  </p>
                )}
                <details className="mt-2">
                  <summary className="cursor-pointer text-[12px] text-[var(--dim)]">任务包内容（由当前分镜派生，签名 {groupSig(g.group)}）</summary>
                  <pre className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-[var(--dim)]">{groupTaskText(g.group)}</pre>
                </details>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" aria-label={`复制第${g.group}组任务包`} className={btnCls}
                    disabled={errors.length > 0}
                    onClick={() => void copyGroupTask(g.group)}>
                    {errors.length > 0 ? "先修一致性问题再复制" : videoStale(g.group) ? "重新复制任务包（旧包已过期）" : "一键复制任务包"}
                  </button>
                  <button type="button" aria-label={`上传第${g.group}组成片`} className={btnCls}
                    disabled={uploading !== null} onClick={() => pickFile({ kind: "video", group: g.group })}>
                    {video ? "换成片" : "上传成片回填"}
                  </button>
                  {missingKf > 0 && (
                    <button type="button" aria-label="去补分镜图" className={btnCls} onClick={() => goStep(6)}>去补分镜图</button>
                  )}
                </div>
              </div>
            );
          })}
          {groups.length > 1 && (
            <button type="button" aria-label="复制全部任务包" className={`${btnDark} w-full py-3`}
              disabled={errors.length > 0}
              onClick={() => void copyAllGroupTasks()}>
              {errors.length > 0 ? "先修一致性问题再复制全部" : staleGroups.length > 0 ? "重新复制全部任务包（旧包已过期）" : "复制全部任务包"}
            </button>
          )}
        </div>
      );
    }

    // step 8 publish
    const checks = [
      { label: "每镜分镜图已保存", ok: proj.shots.length > 0 && proj.shots.every((s, i) => shotDoneAt(s, i)), step: 6 },
      { label: "资产图全部锁定", ok: proj.assets.length > 0 && proj.assets.every((a) => a.imageId), step: 4 },
      { label: "字幕每句简短", ok: proj.shots.every((s) => s.subtitle.length <= (isDialogueProfile(proj) ? 22 : 14)), step: 5 },
      ...(isDialogueProfile(proj) ? [
        { label: "对白表说话人齐全", ok: proj.dialogueLines.length > 0 && proj.dialogueLines.every((d) => d.speaker.trim() && d.line.trim()), step: 3 },
        ...(isDramaProfile(proj) ? [{ label: "伏笔全部回收", ok: proj.setupPayoffs.length > 0 && proj.setupPayoffs.every((x) => !x.setup.trim() || x.payoff.trim()), step: 3 }] : []),
      ] : []),
      { label: "分镜神态齐全且一致性自检通过", ok: proj.shots.length > 0 && consistencyIssues().every((x) => x.level !== "error"), step: 7 },
      { label: "封面已选定", ok: Boolean(proj.coverImageId), step: 8 },
      { label: "每组视频已回传", ok: groupShots(proj.shots, proj.formatProfile).length > 0 && groupShots(proj.shots, proj.formatProfile).every((g) => proj.groupVideos[String(g.group)]), step: 7 },
      { label: "发布标题已填", ok: Boolean(proj.publish.title.trim()), step: 8 },
    ];
    return (
      <div className="space-y-4">
        <button type="button" aria-label="AI生成发布包" className={`${btnAccent} w-full py-3`}
          disabled={aiBusy !== null} onClick={() => void aiGenerate("publish", "生成抖音发布包")}>
          {aiBusy === "publish" ? "AI 正在写…" : proj.publish.title ? "重新生成发布包" : "AI 生成发布包"}
        </button>
        {textField("标题", proj.publish.title, (v) => patch({ publish: { ...proj.publish, title: v } }))}
        {textField("文案", proj.publish.body, (v) => patch({ publish: { ...proj.publish, body: v } }), 3)}
        {textField("标签", proj.publish.tags, (v) => patch({ publish: { ...proj.publish, tags: v } }), 2, "#萌宠日常 #…")}
        {textField("置顶评论", proj.publish.pinned, (v) => patch({ publish: { ...proj.publish, pinned: v } }), 2)}
        {textField("封面大字", proj.publish.coverText, (v) => patch({ publish: { ...proj.publish, coverText: v } }))}
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" aria-label="勾选AI生成标识" className="h-5 w-5" checked={proj.publish.aiLabel}
            onChange={(e) => patch({ publish: { ...proj.publish, aiLabel: e.target.checked } })} />
          发布时勾选 AI 生成标识
        </label>
        <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
          <p className="text-[14px] font-medium">封面图（复制提示词到旁聊生成）</p>
          <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
            封面不在空间里生成：空间生图带不了锁定资产的像素，生成出来不算参考了资产图。
            和分镜图一样，复制提示词到旁聊，助手读助手电脑里的锁定资产文件真参考生成；
            生成完把图回传上传到这里，选1张设为封面，导出整包时会打包进去。
          </p>
          <div className="mt-2 space-y-1">
            <p className="text-[11px] text-[var(--dim)]">提示词将引用的锁定资产文件：</p>
            {assetEntries().length === 0 && (
              <p className="text-[11px] text-[var(--bad)]">无（先去资产步锁定图片并交给助手保存，或导出资产包给助手）</p>
            )}
            {assetEntries().map((e) => (
              <p key={e.code} className="flex items-center gap-1.5 text-[11px] leading-4">
                <img src={e.img.url} alt={`${e.kind} ${e.name}`} className="h-6 w-5 shrink-0 rounded-sm object-cover" />
                <span className="break-all"><b>{e.code}</b> [{e.kind}] {e.name || "未命名"}：{e.fullPath}</span>
              </p>
            ))}
          </div>
          {proj.shots.length > 0 && (
            <div className="mt-2">
              <label className={labelCls} htmlFor="cover-kf">可选：借一镜分镜图的瞬间/构图</label>
              <select id="cover-kf" aria-label="封面参考分镜图" className={`${inputCls} mt-1`}
                value={coverRefShot()?.shot.id ?? ""}
                onChange={(e) => setCoverKfShotId(e.target.value)}>
                <option value="">不借分镜图（只参考资产图）</option>
                {proj.shots.map((shot, i) => (
                  <option key={shot.id} value={shot.id} disabled={!shotDoneAt(shot, i)}>
                    {shotCode(shot, i)} 镜{i + 1}{shotDoneAt(shot, i) ? "" : "（分镜图未保存）"}：{shot.action.slice(0, 24)}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" aria-label="复制封面生成提示词" className={btnAccent}
              onClick={() => void copyText(coverPrompt(), "封面提示词已复制，开旁聊粘贴生成")}>
              复制封面生成提示词
            </button>
            <button type="button" aria-label="上传封面回填" className={btnCls}
              disabled={uploading !== null} onClick={() => pickFile({ kind: "cover" }, true)}>
              {uploading === "cover" ? "上传中…" : "上传回填（1–2张）"}
            </button>
          </div>
          <details className="mt-2">
            <summary className="cursor-pointer text-[12px] text-[var(--dim)]">提示词内容</summary>
            <pre className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-[var(--dim)]">{coverPrompt()}</pre>
          </details>
          {imgOf(proj.coverImageId) ? (
            <>
              <button type="button" aria-label="查看封面" className="mt-3 block" onClick={() => setLightbox(imgOf(proj.coverImageId))}>
                <img src={imgOf(proj.coverImageId)!.url} alt="封面" className="max-h-64 w-full rounded-md object-cover" />
              </button>
              <p className="mt-1.5 break-all text-[11px] text-[var(--dim)]">
                已选定封面，整包导出为：cover/cover.png（助手电脑目录 {projectDir(projectId)}cover/cover.png）
              </p>
            </>
          ) : (
            <p className="mt-3 text-[12px] text-[var(--bad)]">还没选定封面：复制提示词到旁聊生成后回传上传，或在下面候选里选1张。</p>
          )}
          {proj.coverCandidates.length > 0 && (
            <div className="mt-2 grid grid-cols-2 gap-2">
              {proj.coverCandidates.map((id) => {
                const img = imgOf(id);
                if (!img) return null;
                const selected = proj.coverImageId === id;
                // kind=generated 是旧版空间内生成的（没带参考像素），如实标注，不标一致/推荐。
                const legacy = img.kind === "generated";
                return (
                  <div key={id} className={`overflow-hidden rounded-md border ${selected ? "border-[rgba(242,239,230,0.55)]" : "border-[var(--border)]"}`}>
                    <button type="button" aria-label="查看封面候选大图" className="block w-full" onClick={() => setLightbox(img)}>
                      <img src={img.url} alt="封面候选" className="aspect-[3/4] w-full object-cover" />
                    </button>
                    <div className="p-2">
                      <p className={`text-[11px] ${legacy ? "text-[var(--bad)]" : "text-[var(--dim)]"}`}>
                        {legacy ? "旧版空间生成（未带参考像素）" : "旁聊生成回填"}
                      </p>
                      <div className="mt-1.5 flex gap-1.5">
                        <button type="button" aria-label="选为封面" disabled={selected}
                          className={`flex-1 rounded-md py-1.5 text-[12px] ${selected ? "bg-[var(--text)] text-[var(--bg)]" : "bg-[var(--surface)]"}`}
                          onClick={() => { patch({ coverImageId: id }); showToast("已设为封面，导出整包会打包 cover/cover.png"); }}>
                          {selected ? "已选定" : "选为封面"}
                        </button>
                        <button type="button" aria-label="删除封面候选" className="rounded-md bg-[var(--surface)] px-2 py-1.5 text-[12px] text-[var(--bad)]"
                          onClick={() => patch({
                            coverCandidates: proj.coverCandidates.filter((x) => x !== id),
                            coverImageId: selected ? null : proj.coverImageId,
                          })}>
                          删除
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
          <p className="text-[14px] font-medium">发布前检查</p>
          <div className="mt-2 space-y-1.5">
            {checks.map((c) => (
              <div key={c.label} className="flex items-center gap-2 text-[13px]">
                <span className={c.ok ? "text-[var(--ok)]" : "text-[var(--bad)]"}>{c.ok ? "✓" : "✗"}</span>
                <span className="flex-1">{c.label}</span>
                {!c.ok && c.step !== 7 && (
                  <button type="button" aria-label={`去改 ${c.label}`} className="text-[12px] text-[var(--text)]" onClick={() => goStep(c.step)}>去改</button>
                )}
              </div>
            ))}
          </div>
        </div>
        {isDialogueProfile(proj) && (
          <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
            <p className="text-[14px] font-medium">后期清单（配音/字幕/特效/环境声）</p>
            <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">由对白表+分镜派生：多角色配音表、字幕时间轴、金额/招牌图形特效、环境声拟音。导出整包也会带「后期清单.txt」。</p>
            <details className="mt-2">
              <summary className="cursor-pointer text-[12px] text-[var(--dim)]">查看后期清单</summary>
              <pre className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-[var(--dim)]">{postProductionText(proj, projectTitle)}</pre>
            </details>
            <button type="button" aria-label="复制后期清单" className={`${btnCls} mt-2 w-full py-2.5`}
              onClick={() => void copyText(postProductionText(proj, projectTitle), "后期清单已复制")}>
              复制后期清单
            </button>
          </div>
        )}
        <button type="button" aria-label="复制发布文案" className={`${btnDark} w-full py-3`}
          onClick={() => void copyText(
            `${proj.publish.title}\n${proj.publish.body}\n${proj.publish.tags}`,
            "发布文案已复制，去抖音粘贴",
          )}>
          复制发布文案
        </button>
        <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
          <p className="text-[14px] font-medium">导出整包（项目目录全部资产）</p>
          <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
            按助手电脑目录结构打包：assets/ 锁定图、keyframes/、cover/cover.png、
            videos/ 每组视频、manifest、素材清单和剧本/分镜/字幕/任务包/发布包文本。
            先看打包清单，缺什么会明说，确认后再导出。
          </p>
          {!exportPreview ? (
            <button type="button" aria-label="查看整包打包清单" className={`${btnAccent} mt-2 w-full py-3`}
              onClick={() => { setExportPreview(true); setExportFailures([]); }}>
              导出整包 zip（先看打包清单）
            </button>
          ) : (() => {
            const plan = buildExportPlan();
            return (
              <div className="mt-2">
                <p className="text-[12px] font-medium">将打包 {plan.items.length} 项：</p>
                <ul className="mt-1 space-y-0.5 text-[12px] leading-5 text-[var(--dim)]">
                  {plan.items.map((item) => (
                    <li key={item.path} className="break-all">✓ {item.path}（{item.label}）</li>
                  ))}
                </ul>
                {plan.missing.length > 0 && (
                  <>
                    <p className="mt-2 text-[12px] font-medium text-[var(--bad)]">缺项 {plan.missing.length} 项（不会打包，先补齐或照样导出）：</p>
                    <ul className="mt-1 space-y-0.5 text-[12px] leading-5 text-[var(--bad)]">
                      {plan.missing.map((m, i) => <li key={i} className="break-all">✗ {m}</li>)}
                    </ul>
                  </>
                )}
                {exportFailures.length > 0 && (
                  <>
                    <p className="mt-2 text-[12px] font-medium text-[var(--bad)]">上次打包失败项（其余已打包部分不受影响）：</p>
                    <ul className="mt-1 space-y-0.5 text-[12px] leading-5 text-[var(--bad)]">
                      {exportFailures.map((m, i) => <li key={i} className="break-all">✗ {m}</li>)}
                    </ul>
                  </>
                )}
                {exporting && <p className="mt-2 text-[12px] text-[var(--text)]" role="status">{exporting}</p>}
                <div className="mt-3 flex gap-2">
                  <button type="button" aria-label="确认导出整包zip" className={`${btnAccent} flex-1 py-3`}
                    disabled={exporting !== null} onClick={() => void exportZip()}>
                    {exporting ? "打包中…" : plan.missing.length > 0 ? "照样导出整包 zip" : "确认导出整包 zip"}
                  </button>
                  <button type="button" aria-label="取消导出整包" className={`${btnCls} py-3`}
                    disabled={exporting !== null} onClick={() => setExportPreview(false)}>
                    取消
                  </button>
                </div>
              </div>
            );
          })()}
          <button type="button" aria-label="导出项目JSON" className={`${btnCls} mt-2 w-full py-2.5`} onClick={() => void exportProjectJson()}>
            只导出项目 JSON
          </button>
        </div>
      </div>
    );
  };

  /* ---------- views ---------- */
  const projects = state.data?.projects ?? [];

  const homeView = (
    <div className="space-y-8 pt-2">
      <div className="rise flex items-baseline justify-between border-b border-[var(--border)] pb-4">
        <span className="meta text-[var(--dim)]">萌宠流水线</span>
        <span className="meta text-[var(--faint)]">v{APP_VERSION}</span>
      </div>
      <div>
        <h1 className="serif text-[42px] leading-[1.08]">
          <span className="rise block">抖音萌宠</span>
          <span className="rise rise-1 block">视频<span className="text-[var(--accent)]">流水线</span></span>
        </h1>
        <p className="rise rise-2 mt-4 max-w-xl text-[14px] leading-6 text-[var(--dim)]">
          选萌宠三视图，说一句主题，一步一步带你做完一条。第2步三档可选：经典萌宠短视频、单人生活档（横屏长片、明亮精致生活实拍、碎碎念+短镜插入），或职业对白短剧（横屏、对白推进、伏笔回收）。
        </p>
      </div>
      <div className="rise rise-3">
        <button type="button" aria-label="新建项目" className={`${btnAccent} w-full py-4 text-[15px] sm:w-auto sm:px-10`}
          onClick={() => void startNew()}>
          新建项目 →
        </button>
        <p className="mt-2 text-[12px] leading-5 text-[var(--dim)]">
          点新建先选萌宠三视图（上传或从宇宙库选，也可以跳过），下一步再说主题——没灵感的话，那里有 AI 帮你想。
        </p>
      </div>
      <div>
        <p className={labelCls}>我的项目（{projects.length}）</p>
        {projects.length === 0 && <p className="py-4 text-[13px] text-[var(--dim)]">还没有项目，点上面「新建项目」开始。</p>}
        <div className="mt-2 divide-y divide-[var(--border)]">
          {projects.map((row) => {
            let stepLabel = "";
            try {
              const p = normalizeProject(JSON.parse(row.dataJson));
              stepLabel = `${isDialogueProfile(p) ? `${profileLabelOf(p)} ${p.aspectRatio}·约${p.targetDuration}秒` : "经典档"} · 第${p.step}步 · ${STEPS[p.step - 1]}`;
            } catch { stepLabel = row.status; }
            return (
              <div key={row.id} className="flex items-center gap-2 py-2.5">
                <button type="button" aria-label={`打开项目 ${row.title}`} className="min-w-0 flex-1 text-left"
                  onClick={() => openProject(row.id, row.title, row.dataJson)}>
                  <p className="truncate text-[14px] font-medium">{row.title}</p>
                  <p className="text-[12px] text-[var(--dim)]">{stepLabel} · {new Date(row.updatedAt).toLocaleDateString()}</p>
                </button>
                <button type="button" aria-label={`删除项目 ${row.title}`} className="px-1 text-[13px] text-[var(--bad)]"
                  onClick={() => askDeleteProject(row)}>删除</button>
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex gap-2">
        <button type="button" aria-label="打开图片库" className={`${btnCls} flex-1 py-3`} onClick={() => setView("library")}>
          图片库（只含锁定资产图）
        </button>
        <button type="button" aria-label="打开设置" className={`${btnCls} flex-1 py-3`} onClick={() => setView("settings")}>
          设置
        </button>
      </div>
      <p className="meta border-t border-[var(--border)] pt-4 text-center text-[var(--faint)]">抖音萌宠视频流水线 v{APP_VERSION}</p>
    </div>
  );

  const libraryView = (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <button type="button" aria-label="返回首页" className={btnCls} onClick={() => setView(proj ? "wizard" : "home")}>← 返回</button>
        <h2 className="serif text-[26px]">图片库</h2>
        <span className="text-[12px] text-[var(--dim)]">只保留资产锁定的图片（{lockedLibrary.length}）</span>
      </div>
      {lockedLibrary.length === 0 && (
        <p className="py-8 text-center text-[13px] text-[var(--dim)]">
          还没有锁定的资产图。在资产锁定步选定的角色/场景/道具图会出现在这里。
        </p>
      )}
      {lockedLibrary.length > 0 && (
        <>
          <button type="button" aria-label="导出全部锁定图" className={`${btnCls} w-full py-2.5`}
            onClick={async () => {
              const files: Array<{ name: string; bytes: Uint8Array }> = [];
              for (const [i, item] of lockedLibrary.entries()) {
                try {
                  const res = await fetch(item.img.url);
                  if (res.ok) files.push({ name: `${String(i + 1).padStart(2, "0")}-${item.label}.png`, bytes: new Uint8Array(await res.arrayBuffer()) });
                } catch { /* skip */ }
              }
              showToast(await shareOrDownload(buildZip(files), "锁定资产图.zip"));
            }}>
            导出全部（zip）
          </button>
          <div className="grid grid-cols-2 gap-2">
            {lockedLibrary.map((item) => (
              <div key={item.img.id} className="overflow-hidden rounded-md border border-[var(--border)] bg-[var(--paper)]">
                <button type="button" aria-label={`查看 ${item.label}`} className="block w-full" onClick={() => setLightbox(item.img)}>
                  <img src={item.img.url} alt={item.label} className="aspect-[3/4] w-full object-cover" />
                </button>
                <div className="p-2">
                  <p className="truncate text-[12px] font-medium">{item.label}</p>
                  <p className="truncate text-[11px] text-[var(--dim)]">{item.project}</p>
                  <button type="button" aria-label={`保存 ${item.label}`} className="mt-1 w-full rounded-md bg-[var(--surface)] py-1.5 text-[12px]"
                    onClick={() => void saveImageToPhone(item.img).then(showToast).catch((e) => showToast(e instanceof Error ? e.message : "保存失败"))}>
                    保存图片
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );

  const settingsView = (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <button type="button" aria-label="返回" className={btnCls} onClick={() => setView(proj ? "wizard" : "home")}>← 返回</button>
        <h2 className="serif text-[26px]">设置</h2>
      </div>
      <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
        <p className="text-[14px] font-medium">拿去其他 Muse 用</p>
        <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
          复制建厂文本，粘贴给另一个 Muse，就能建一个一样的通用萌宠流水线（不含任何账号和私人数据）。
        </p>
        <button type="button" aria-label="复制建厂文本到其他Claude" className={`${btnAccent} mt-2 w-full py-2.5`}
          onClick={() => void copyText(BUILD_FACTORY_TEXT, "建厂文本已复制，粘贴给其他 Muse 即可")}>
          复制建厂文本
        </button>
        <button type="button" aria-label="复制拉仓库建空间指令" className={`${btnCls} mt-2 w-full py-2.5`}
          onClick={() => void copyText(SYNC_INSTRUCTION_TEXT, "指令已复制，粘贴给其他 Muse 即可拉仓库建空间")}>
          复制拉仓库建空间指令
        </button>
        <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
          源码在 GitHub 公开仓库 BooleanChar12/douyin-pet-pipeline。把上面这段指令发给
          另一个 Muse（公开仓库可直接拉取、无需授权），它会拉 main 源码逐文件照抄
          建一模一样的空间。没有自动同步，以后想更新时手动让它拉取最新版、只换源码保留它自己的数据。
        </p>
        <button type="button" aria-label="导入项目JSON" className={`${btnCls} mt-2 w-full py-2.5`}
          onClick={() => pickFile({ kind: "importProject" })}>
          导入项目 JSON
        </button>
      </div>
      <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-3">
        <p className="text-[14px] font-medium">关于</p>
        <p className="mt-1 text-[13px]">抖音萌宠视频流水线 v{APP_VERSION}</p>
        <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
          源码唯一源头：GitHub 公开仓库 BooleanChar12/douyin-pet-pipeline（main），任何 Muse 可直接拉取、无需授权。
          没有自动同步：平时不检查版本；只有你明确说拉取/更新时，才比对这里的版本号与仓库 VERSION，
          有新版才拉取、只替换源码文件、保留本地项目数据与图片，跑新增迁移后按验收清单自测并汇报旧版→新版；
          无新版不动，禁止本地私改源码与仓库分叉（详见源码 SYNC.md、UPDATE.md
          与 CHANGELOG.md，复刻包 zip 只当离线备份）。
        </p>
      </div>
    </div>
  );

  return (
    <div id="space-scroll" className="mx-auto h-dvh-safe w-full max-w-[880px] overflow-y-auto px-5 pb-40 pt-5 md:px-10">
      <input ref={fileInputRef} type="file" className="hidden" aria-label="选择文件"
        onChange={(e) => void onFiles(e.target.files)} />

      {/* 只有首次加载（还没有任何数据）才显示加载/失败并挡住界面；
          之后 state 重拉或重拉失败都保留当前界面不卸载，滚动位置、
          展开状态、正在复制的提示词都不受影响。 */}
      {state.isLoading && !state.data && <p className="py-10 text-center text-[13px] text-[var(--dim)]">加载中…</p>}
      {state.isError && !state.data && (
        <div className="py-10 text-center">
          <p className="text-[13px] text-[var(--bad)]">加载失败</p>
          <button type="button" aria-label="重试加载" className={`${btnCls} mt-2`} onClick={() => void state.refetch()}>重试</button>
        </div>
      )}

      {(state.data || proj) && view === "home" && homeView}
      {(state.data || proj) && view === "library" && libraryView}
      {(state.data || proj) && view === "settings" && settingsView}

      {view === "wizard" && proj && (
        <div>
          <div className="flex items-center gap-2">
            <button type="button" aria-label="回首页" className={btnCls}
              onClick={() => { void persist().then(() => { void invalidate(); setView("home"); }); }}>← 首页</button>
            <input aria-label="项目标题" className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-2 py-2 text-[15px] font-medium"
              value={projectTitle}
              onChange={(e) => { setProjectTitle(e.target.value); setSaveState("dirty"); if (saveTimerRef.current) clearTimeout(saveTimerRef.current); saveTimerRef.current = setTimeout(() => void persist(), 900); }} />
            <span className="shrink-0 text-[11px] text-[var(--dim)]">
              {saveState === "saved" ? "已保存" : saveState === "saving" ? "保存中…" : "未保存"}
            </span>
            <button type="button" aria-label="打开图片库" className={btnCls} onClick={() => setView("library")}>图片库</button>
            <button type="button" aria-label="打开设置" className={btnCls} onClick={() => setView("settings")}>设置</button>
          </div>

          <div className="mt-3 flex gap-1 overflow-x-auto no-scrollbar">
            {STEPS.map((name, i) => {
              const n = i + 1;
              const active = proj.step === n;
              return (
                <button key={name} type="button" aria-label={`第${n}步 ${name}`}
                  className={`flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[12px] tracking-[0.08em] ${active ? "font-semibold text-[var(--text)]" : "text-[var(--dim)]"}`}
                  onClick={() => goStep(n)}>
                  {active && <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />}
                  {stepDone(n) && !active ? "✓ " : `${n}.`}{name}
                </button>
              );
            })}
          </div>
          <p className="meta mt-5 text-[var(--dim)]">
            第 {proj.step} 步 / 共 8 步 · {isDialogueProfile(proj) ? `${profileLabelOf(proj)} · ${proj.aspectRatio} · 约${proj.targetDuration}秒` : "经典萌宠短视频 · 9:16"}
          </p>
          <h2 className="serif rise mt-1 text-[32px] leading-[1.1]">{STEPS[proj.step - 1]}</h2>
          <p className="mt-2 max-w-xl text-[13px] leading-6 text-[var(--dim)]">{stepGuideFor(proj)}</p>

          <div className="mt-4">{renderStep()}</div>

          <div className="fixed inset-x-0 bottom-0 border-t border-[var(--border)] bg-[var(--bg)] pb-safe">
            <div className="mx-auto flex w-full max-w-[880px] gap-3 px-5 py-3 md:px-10">
              <button type="button" aria-label="上一步" className={`${btnCls} flex-1 py-3`}
                disabled={proj.step <= 1} onClick={() => goStep(proj.step - 1)}>
                上一步
              </button>
              <button type="button" aria-label="下一步" className={`${btnAccent} flex-[2] py-3`}
                disabled={proj.step >= 8} onClick={() => goStep(proj.step + 1)}>
                {proj.step >= 8 ? "已是最后一步" : `下一步：${STEPS[proj.step]} →`}
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="h-28" aria-hidden="true" />

      {/* AI 生成实时输出面板（v1.9.0）：固定在底部导航上方，不占版面、
          不跳滚动；分段产出逐段出现在这里（同时也落到对应步骤里）。
          完成后自动收起成一行，可展开回看；报错保持展开并可重试。 */}
      {genTasks.length > 0 && (
        <div className="fixed inset-x-0 bottom-24 z-30 flex justify-center px-4" aria-label="AI生成实时输出">
          <div className="w-full max-w-[880px] space-y-2">
            {genTasks.map((t) => {
              const elapsed = Math.max(
                (t.finishedAt ?? genNow) - t.startedAt,
                ((t.finishedTick ?? genTick) - t.startedTick) * 1000,
              );
              const sinceOutput = Math.max(
                Math.floor((genNow - t.lastOutputAt) / 1000),
                genTick - t.lastOutputTick,
              );
              const stalled = t.status === "running" && sinceOutput >= t.stallWarnSec;
              const longStalled = t.status === "running" && sinceOutput >= t.stallRetrySec;
              return (
                <section key={t.id} role="status" aria-label={`${t.title}生成状态`}
                  className="rounded-md border border-[rgba(242,239,230,0.35)] bg-[var(--surface)] px-3.5 py-2.5 shadow-lg">
                  <div className="flex items-center gap-2">
                    <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${t.status === "running" || t.status === "queued" ? "animate-pulse bg-[var(--accent)]" : t.status === "done" ? "bg-[var(--ok)]" : "bg-[var(--bad)]"}`} />
                    <p className="min-w-0 flex-1 text-[13px] font-medium leading-5">
                      {t.title} · {t.status === "queued" ? "排队中" : t.stage}
                    </p>
                    <span className="shrink-0 text-[11px] text-[var(--dim)]">已用时 {fmtElapsed(elapsed)}</span>
                    <button type="button" aria-label={t.collapsed ? `展开${t.title}的生成输出` : `收起${t.title}的生成输出`}
                      className="shrink-0 px-1 text-[12px] text-[var(--dim)]"
                      onClick={() => patchGenTask(t.id, { collapsed: !t.collapsed })}>
                      {t.collapsed ? "展开" : "收起"}
                    </button>
                    {(t.status === "done" || t.status === "error") && (
                      <button type="button" aria-label={`关闭${t.title}的生成面板`}
                        className="shrink-0 px-1 text-[12px] text-[var(--dim)]"
                        onClick={() => setGenTasks((prev) => prev.filter((x) => x.id !== t.id))}>
                        关闭
                      </button>
                    )}
                  </div>
                  {!t.collapsed && (
                    <div className="mt-1.5 space-y-1.5">
                      <p className="text-[12px] leading-5 text-[var(--dim)]">
                        {t.produced ? `已产出：${t.produced} · ` : ""}
                        {t.status === "running"
                          ? sinceOutput <= 2 ? "刚刚有新输出" : `最近一次新输出在 ${sinceOutput} 秒前`
                          : t.status === "done" ? `共用时 ${fmtElapsed(elapsed)}，产出已落到对应步骤里`
                            : t.status === "queued" ? "排队等前面的生成跑完，轮到它会自动开始"
                              : "已产出的部分保留着，没有丢"}
                      </p>
                      {stalled && !longStalled && (
                        <p className="text-[12px] leading-5 text-[var(--text)]">
                          已 {sinceOutput} 秒没有新输出——这一段还在等模型返回，不一定是坏了，再等等看；超过 {t.stallRetrySec} 秒还没动静就可以重试。
                        </p>
                      )}
                      {longStalled && (
                        <p className="text-[12px] leading-5 text-[var(--bad)]">
                          已 {sinceOutput} 秒没有新输出，可能卡住了。可以点重试重新发起（已产出的段落会保留，只补没回来的）。
                        </p>
                      )}
                      {t.items.length > 0 && (
                        <ul className="space-y-0.5">
                          {t.items.map((item, i) => (
                            <li key={i} className="flex items-baseline gap-2 text-[12px] leading-5">
                              <span aria-hidden="true" className={item.status === "done" ? "text-[var(--ok)]" : item.status === "error" ? "text-[var(--bad)]" : "text-[var(--dim)]"}>
                                {item.status === "done" ? "✓" : item.status === "error" ? "✗" : item.status === "running" ? "◐" : "○"}
                              </span>
                              <span className="min-w-0 flex-1 truncate">{item.label}</span>
                              <span className="shrink-0 text-[11px] text-[var(--dim)]">
                                {item.status === "queued" ? "排队中"
                                  : item.status === "running" ? `生成中 · 已等 ${fmtElapsed(Math.max(genNow - (item.startedAt ?? genNow), (genTick - (item.startedTick ?? genTick)) * 1000))}`
                                    : item.status === "done" ? `完成 · 用时 ${fmtElapsed(Math.max((item.finishedAt ?? genNow) - (item.startedAt ?? genNow), ((item.finishedTick ?? genTick) - (item.startedTick ?? genTick)) * 1000))}`
                                      : `失败${item.error ? `：${item.error}` : ""}`}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {t.lines.length > 0 && (
                        <div className="max-h-44 overflow-y-auto rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2" aria-label={`${t.title}已产出内容`}>
                          {t.lines.map((line, i) => (
                            <p key={i} className="whitespace-pre-wrap text-[12px] leading-5 text-[var(--text)]">{line}</p>
                          ))}
                        </div>
                      )}
                      {t.status === "error" && t.error && (
                        <p className="text-[12px] leading-5 text-[var(--bad)]" role="alert">{t.error}</p>
                      )}
                      {t.retry && (t.status === "error" || longStalled) && (
                        <button type="button" aria-label={`${t.retryLabel}${t.title}`}
                          className="rounded-full border border-[rgba(242,239,230,0.35)] px-4 py-1.5 text-[12px] font-medium"
                          onClick={() => { const retry = t.retry; if (retry) retry(); }}>
                          {t.retryLabel}
                        </button>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        </div>
      )}

      {toast && (
        <div className="fixed inset-x-0 bottom-24 z-40 flex justify-center px-4">
          <p className="rounded-full bg-[var(--text)] px-5 py-2.5 text-[13px] font-medium text-[var(--bg)]">{toast}</p>
        </div>
      )}

      {petUniverseOpen && proj && (() => {
        const universePets = universeAssets.filter((u) => u.kind === "角色");
        const q = petUniverseSearch.trim().toLowerCase();
        const filtered = universePets.filter((u) =>
          !q || `${u.name} ${u.code} ${u.projectTitle} p${u.projectId}`.toLowerCase().includes(q));
        const picked = universePets.filter((u) => petUniversePicked.includes(u.key)
          && !universeAlreadyInProject(u, proj.assets, projectId, imagesById));
        return (
          <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40" role="dialog" aria-label="从萌宠宇宙库选萌宠">
            <div className="flex max-h-[92dvh] w-full max-w-[880px] flex-col rounded-t-[24px] border-t border-[var(--border)] bg-[var(--bg)]">
              <div className="border-b border-[var(--border)] px-4 pb-3 pt-4">
                <div className="flex items-center gap-2">
                  <h3 className="serif flex-1 text-[18px] font-semibold">从宇宙库选萌宠（{universePets.length}只）</h3>
                  <button type="button" aria-label="关闭从宇宙库选萌宠" className={`${btnCls} px-3 py-2`}
                    disabled={petUniverseBusy} onClick={() => setPetUniverseOpen(false)}>关闭</button>
                </div>
                <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
                  这里是其他项目已锁定的角色三视图。可勾选多只，确认后每只建一张萌宠卡，
                  名字带入、三视图复制进来并记录来源；资产步直接用同一张三视图，不用重新生成。
                  已在本项目选过的不能重复选。
                </p>
                {universePets.length > 0 && (
                  <input aria-label="搜索宇宙库萌宠" className="mt-2 w-full rounded-md border border-[var(--border)] bg-[var(--paper)] px-3 py-2.5 text-[14px]"
                    value={petUniverseSearch} placeholder="搜名字 / 编号 / 来源项目"
                    onChange={(e) => setPetUniverseSearch(e.target.value)} />
                )}
              </div>
              <div className="flex-1 overflow-y-auto px-4 py-3">
                {universePets.length === 0 ? (
                  <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-4">
                    <p className="serif text-[15px] font-semibold">宇宙库里还没有可复用的萌宠</p>
                    <p className="mt-1 text-[13px] leading-5 text-[var(--dim)]">
                      宇宙库收的是其他项目已锁定的角色三视图，本项目自己的不在库里显示。
                      这一集把角色锁定后，下一个项目就能在这里直接选这只萌宠，形象在你的萌宠宇宙里一直一致。
                      这一步先自己上传三视图合图，或跳过到资产步 AI 生成。
                    </p>
                  </div>
                ) : filtered.length === 0 ? (
                  <p className="py-6 text-center text-[13px] text-[var(--dim)]">没有符合搜索的萌宠，换个关键词看看。</p>
                ) : (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {filtered.map((uni) => {
                      const already = universeAlreadyInProject(uni, proj.assets, projectId, imagesById);
                      const selected = petUniversePicked.includes(uni.key) && !already;
                      return (
                        <div key={uni.key}
                          className={`overflow-hidden rounded-md border bg-[var(--paper)] ${selected ? "border-2 border-[rgba(242,239,230,0.55)]" : "border-[var(--border)]"}`}>
                          <button type="button"
                            aria-label={already ? `萌宠 ${uni.name} 已添加` : selected ? `取消选择萌宠 ${uni.name}` : `选择萌宠 ${uni.name}`}
                            aria-pressed={selected}
                            className="relative block w-full text-left"
                            disabled={already || petUniverseBusy}
                            onClick={() => setPetUniversePicked((prev) =>
                              prev.includes(uni.key) ? prev.filter((k) => k !== uni.key) : [...prev, uni.key])}>
                            <img src={uni.img.url} alt={`${uni.name}三视图`}
                              className={`aspect-[4/3] w-full object-cover ${already ? "opacity-50" : ""}`} />
                            <span aria-hidden="true"
                              className={`absolute left-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[14px] font-semibold ${selected ? "bg-[var(--text)] text-[var(--bg)]" : "border border-[var(--border)] bg-[var(--paper)]/90 text-transparent"}`}>
                              ✓
                            </span>
                            {already && (
                              <span className="absolute right-1.5 top-1.5 rounded bg-[var(--text)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--paper)]">已添加</span>
                            )}
                            {selected && (
                              <span className="absolute right-1.5 top-1.5 rounded bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--on-accent)]">已选</span>
                            )}
                          </button>
                          <div className="space-y-0.5 p-2">
                            <p className="text-[13px] font-medium leading-5">{uni.name}<span className="ml-1 whitespace-nowrap text-[11px] font-normal text-[var(--dim)]">{uni.code}</span></p>
                            <p className="text-[11px] leading-4 text-[var(--dim)]">来自《{uni.projectTitle}》（p{uni.projectId}）</p>
                            <button type="button" aria-label={`查看大图 ${uni.name}`}
                              className="text-[11px] text-[var(--text)] underline"
                              onClick={() => setLightbox(uni.img)}>看大图</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="border-t border-[var(--border)] px-4 py-3 pb-safe">
                <div className="flex items-center gap-2">
                  <p className="min-w-0 text-[13px] text-[var(--dim)]">
                    {picked.length > 0 ? `已选 ${picked.map((u) => u.name).join("、")}` : "勾选要带进来的萌宠"}
                  </p>
                  <button type="button" aria-label="确认添加选中的萌宠"
                    className={`${btnAccent} flex-1 py-3 text-[14px]`}
                    disabled={picked.length === 0 || petUniverseBusy}
                    onClick={() => void addPetsFromUniverse(picked)}>
                    {petUniverseBusy ? "正在复制三视图…" : picked.length > 0 ? `添加选中的 ${picked.length} 只` : "先勾选萌宠"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {universeForAssetId && proj && (() => {
        const targetIndex = proj.assets.findIndex((a) => a.id === universeForAssetId);
        const target = targetIndex >= 0 ? proj.assets[targetIndex] : undefined;
        if (!target) return null;
        const targetCode = assetCode(target, targetIndex);
        const q = universeSearch.trim().toLowerCase();
        const filtered = universeAssets.filter((u) =>
          (universeFilter === "全部" || u.kind === universeFilter)
          && (!q || `${u.name} ${u.code} ${u.kind} ${u.projectTitle} p${u.projectId}`.toLowerCase().includes(q)));
        const picked = universeAssets.find((u) => u.key === universePickedKey
          && !universeAlreadyInProject(u, proj.assets, projectId, imagesById)) ?? null;
        const sameKindCount = universeAssets.filter((u) => u.kind === target.kind).length;
        return (
          <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40" role="dialog" aria-label="萌宠宇宙资产库">
            <div className="flex max-h-[92dvh] w-full max-w-[880px] flex-col rounded-t-[24px] border-t border-[var(--border)] bg-[var(--bg)]">
              <div className="border-b border-[var(--border)] px-4 pb-3 pt-4">
                <div className="flex items-center gap-2">
                  <h3 className="serif flex-1 text-[18px] font-semibold">萌宠宇宙资产库（{universeAssets.length}件）</h3>
                  <button type="button" aria-label="关闭萌宠宇宙资产库" className={`${btnCls} px-3 py-2`}
                    onClick={() => setUniverseForAssetId(null)}>关闭</button>
                </div>
                <p className="mt-1 text-[12px] leading-5 text-[var(--dim)]">
                  为 {targetCode}「{target.name || "未命名"}」选图：默认只显示{target.kind}类（{sameKindCount}件），
                  可切换全部或搜索。选一件确认后，图片会复制填入这张卡锁定并记录来源，算待存
                  {target.imageId ? "；这张卡已有锁定图，确认时会先问你是否替换" : ""}。
                  本项目自己的资产不在库里，已在本项目的不能重复选。
                </p>
                <input aria-label="搜索宇宙资产" className="mt-2 w-full rounded-md border border-[var(--border)] bg-[var(--paper)] px-3 py-2.5 text-[14px]"
                  value={universeSearch} placeholder="搜名字 / 编号 / 来源项目"
                  onChange={(e) => setUniverseSearch(e.target.value)} />
                <div className="mt-2 flex gap-2">
                  {(["全部", "角色", "场景", "道具"] as const).map((kind) => {
                    const count = kind === "全部" ? universeAssets.length : universeAssets.filter((u) => u.kind === kind).length;
                    const active = universeFilter === kind;
                    return (
                      <button key={kind} type="button" aria-label={`筛选${kind}资产`} aria-pressed={active}
                        className={`flex-1 rounded-md px-2 py-2 text-[13px] ${active ? "bg-[var(--text)] font-medium text-[var(--bg)]" : "border border-[var(--border)] bg-[var(--paper)] text-[var(--dim)]"}`}
                        onClick={() => setUniverseFilter(kind)}>
                        {kind}（{count}）
                      </button>
                    );
                  })}
                </div>
              </div>
              <div className="flex-1 overflow-y-auto px-4 py-3">
                {universeAssets.length === 0 ? (
                  <div className="rounded-md border border-[var(--border)] bg-[var(--paper)] p-4">
                    <p className="serif text-[15px] font-semibold">还没有可复用资产</p>
                    <p className="mt-1 text-[13px] leading-5 text-[var(--dim)]">
                      资产库收的是其他项目已锁定的资产，本项目自己锁定的不在库里显示。
                      这一集把资产锁定后，下一个项目在任意资产卡上点「从宇宙库选」就能看到并手动挑图复用，
                      同一只萌宠、同一个场景、同一件道具在你的萌宠宇宙里一直保持一致。
                      这张卡先用 AI 生成或自己上传。
                    </p>
                  </div>
                ) : filtered.length === 0 ? (
                  <p className="py-6 text-center text-[13px] text-[var(--dim)]">
                    {universeFilter === target.kind && !q && sameKindCount === 0
                      ? `库里还没有${target.kind}类资产，切换「全部」看看其他类型，或关掉面板用 AI 生成/自己上传。`
                      : "没有符合当前筛选/搜索的资产，换个关键词或切到「全部」看看。"}
                  </p>
                ) : (
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {filtered.map((uni) => {
                      const already = universeAlreadyInProject(uni, proj.assets, projectId, imagesById);
                      const selected = picked?.key === uni.key;
                      return (
                        <div key={uni.key}
                          className={`overflow-hidden rounded-md border bg-[var(--paper)] ${selected ? "border-2 border-[rgba(242,239,230,0.55)]" : "border-[var(--border)]"}`}>
                          <button type="button"
                            aria-label={already ? `宇宙资产 ${uni.name} 已在本项目` : selected ? `取消选择宇宙资产 ${uni.name}` : `选择宇宙资产 ${uni.name}`}
                            aria-pressed={selected}
                            className="relative block w-full text-left"
                            disabled={already || reuseBusyKey !== null}
                            onClick={() => setUniversePickedKey(selected ? null : uni.key)}>
                            <img src={uni.img.url} alt={`${uni.kind} ${uni.name}`}
                              className={`aspect-[4/3] w-full object-cover ${already ? "opacity-50" : ""}`} />
                            <span aria-hidden="true"
                              className={`absolute left-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md text-[14px] font-semibold ${selected ? "bg-[var(--text)] text-[var(--bg)]" : "border border-[var(--border)] bg-[var(--paper)]/90 text-transparent"}`}>
                              ✓
                            </span>
                            {already && (
                              <span className="absolute right-1.5 top-1.5 rounded bg-[var(--text)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--paper)]">已在本项目</span>
                            )}
                            {selected && (
                              <span className="absolute right-1.5 top-1.5 rounded bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--on-accent)]">已选这件</span>
                            )}
                          </button>
                          <div className="space-y-0.5 p-2">
                            <p className="text-[13px] font-medium leading-5">{uni.code}「{uni.name}」<span className="ml-1 whitespace-nowrap text-[11px] font-normal text-[var(--dim)]">{uni.kind}</span></p>
                            <p className="text-[11px] leading-4 text-[var(--dim)]">来自《{uni.projectTitle}》（p{uni.projectId}）</p>
                            <button type="button" aria-label={`查看大图 ${uni.name}`}
                              className="text-[11px] text-[var(--text)] underline"
                              onClick={() => setLightbox(uni.img)}>看大图</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="border-t border-[var(--border)] px-4 py-3 pb-safe">
                <div className="flex items-center gap-2">
                  <p className="min-w-0 text-[13px] text-[var(--dim)]">
                    {picked ? `已选 ${picked.code}「${picked.name}」` : "选一件填入这张卡"}
                  </p>
                  <button type="button" aria-label="把选中的宇宙资产填入本卡"
                    className={`${btnAccent} flex-1 py-3 text-[14px]`}
                    disabled={!picked || reuseBusyKey !== null}
                    onClick={() => { if (picked) askReuseAsset(target, picked); }}>
                    {reuseBusyKey !== null ? "正在复制…" : picked ? `选这件填入 ${targetCode}` : "先选一件图片"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {confirm && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-md bg-[var(--paper)] p-4 pb-safe">
            <p className="text-[14px] leading-6">{confirm.text}</p>
            <div className="mt-3 flex gap-2">
              <button type="button" aria-label="取消" className={`${btnCls} flex-1 py-2.5`} onClick={() => setConfirm(null)}>取消</button>
              <button type="button" aria-label={confirm.confirmLabel ?? "确认"} className="flex-1 rounded-md bg-[var(--bad)] py-2.5 text-[13px] font-medium text-white"
                onClick={() => { const action = confirm.action; setConfirm(null); action(); }}>{confirm.confirmLabel ?? "确认"}</button>
            </div>
          </div>
        </div>
      )}

      {lightbox && (
        <div className="fixed inset-0 z-50 flex flex-col bg-black/90 p-4 pb-safe">
          <div className="flex justify-end gap-2">
            <button type="button" aria-label="保存大图" className="rounded-md bg-white/15 px-3 py-2 text-[13px] text-white"
              onClick={() => void saveImageToPhone(lightbox).then(showToast).catch((e) => showToast(e instanceof Error ? e.message : "保存失败"))}>
              保存图片
            </button>
            <button type="button" aria-label="关闭大图" className="rounded-md bg-white/15 px-3 py-2 text-[13px] text-white"
              onClick={() => setLightbox(null)}>关闭</button>
          </div>
          <div className="flex flex-1 items-center justify-center overflow-hidden">
            <img src={lightbox.url} alt={lightbox.filename} className="max-h-full max-w-full object-contain" />
          </div>
          <p className="pt-2 text-center text-[12px] text-white/70">{lightbox.filename}</p>
        </div>
      )}
    </div>
  );
}

