// 自媒体制作流水工厂 — server actions.
//
// Image generation: ctx.tool.generate_media (prompt-only; reference images
// enter as vision descriptions via ctx.inference). No external API settings.
// Video cannot be generated inside the space; finished clips are uploaded
// back and archived here.
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";

const imageOut = z.object({
  id: z.number(),
  kind: z.string(),
  url: z.string(),
  filename: z.string(),
  mimeType: z.string().nullable(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  refType: z.string().nullable(),
  note: z.string().nullable(),
  description: z.string().nullable(),
  prompt: z.string().nullable(),
  createdAt: z.string(),
  // 图片内容指纹（blob etag+字节数）：宇宙库聚合去重的兜底依据——
  // 复用副本与原件字节一致时指纹相同。只给已锁定资产图计算，其余为 null。
  contentTag: z.string().nullable(),
});
type ImageOut = z.infer<typeof imageOut>;

async function toImageOut(
  ctx: Ctx,
  row: typeof schema.images.$inferSelect,
  withContentTag = false,
): Promise<ImageOut> {
  let contentTag: string | null = null;
  if (withContentTag) {
    try {
      const meta = await ctx.blobs.head(row.blobKey);
      if (meta) contentTag = `${meta.etag}:${meta.sizeBytes}`;
    } catch { /* 指纹拿不到就靠复用来源链去重，不挡读图 */ }
  }
  return {
    id: row.id,
    kind: row.kind,
    url: await ctx.blobs.getUrl(row.blobKey),
    filename: row.filename,
    mimeType: row.mimeType,
    width: row.width,
    height: row.height,
    refType: row.refType,
    note: row.note,
    description: row.description,
    prompt: row.prompt,
    createdAt: row.createdAt.toISOString(),
    contentTag,
  };
}


const refInput = z.object({
  imageId: z.number().int().positive(),
  filename: z.string().max(300),
  refType: z.string().max(40),
  note: z.string().max(2000),
  description: z.string().max(4000),
});

const generateInput = z.object({
  style: z.string().max(2000),
  prompt: z.string().max(4000),
  // 剧本+分镜故事上下文：资产生图必带。资产卡没有锁定特征描述，
  // 这项资产在剧情里是什么形态/尺度/材质/用法靠上下文判断。
  storyContext: z.string().max(10000).optional(),
  negative: z.string().max(2000),
  camera: z.string().max(2000),
  scene: z.string().max(2000),
  references: z.array(refInput).max(12),
  count: z.number().int().min(1).max(4).optional(),
  // What this image IS. Only asset images are generated in-space, clean and
  // isolated (a scene has no pet in it). Keyframes and the cover fuse
  // character+scene+prop and go through the side-chat handoff instead, so
  // the locked asset pixels are really referenced — no in-space cover route.
  purpose: z.enum(["asset-character", "asset-scene", "asset-prop"]).optional(),
  // 项目档：classic=经典档（奶油样板间资产），dialogue-drama=职业
  // 对白短剧（真实地点/穿戴身份/剧情文字），solo-life=单人生活档
  // （v1.6.0，中性干净资产、奶油只限家里、剧情文字照资产）。
  formatProfile: z.enum(["classic", "dialogue-drama", "solo-life"]).optional(),
  denoise: z.number().min(0).max(1),
  orientation: z.enum(["square", "landscape", "portrait"]),
});

type GenerateInput = z.infer<typeof generateInput>;

const VARIATIONS = [
  "Candidate 1 of 2: the most faithful, straightforward composition, exactly the subject the story context calls for.",
  "Candidate 2 of 2: a slightly different camera angle and framing, but the SAME subject with identical form, scale and colors.",
  "Candidate 3: same subject, identical form and scale.",
  "Candidate 4: same subject, identical form and scale.",
];

function denoiseInstruction(denoise: number): string {
  // Identity fidelity is ALWAYS strict, whatever the composition slider says:
  // the user caught eye color being darkened and requires reference-exact
  // identity. Denoise only licenses composition/pose variation.
  const composition = denoise <= 0.3
    ? "keep composition and pose close to the reference"
    : denoise <= 0.7
      ? "composition and pose may change moderately"
      : "composition and pose may change freely";
  return `STRICT REFERENCE LOCK: the reference images are the single source of truth — reproduce the exact same subject, scene and props as shown, never redesign, beautify or recolor anything. Denoise ${denoise.toFixed(2)} only controls composition: ${composition}; identity must not drift at all.`;
}

/* 资产锁定生成风格（v1.4.1 起，用户发参考图定调）：明亮奶油风家居
   杂志感——米白/奶油色墙面、浅木地板与家具、米白布艺配一个芥末黄
   抱枕点缀、浅木茶几、黄麻地毯、落地窗白纱帘、阳光斜洒进来、墙上
   细木框抽象画、角落一盆绿植；整体干净整洁、光线明亮柔和、色彩
   清爽低饱和，像家居杂志/宜家样板间照片，家具崭新无磨损、无杂物。
   资产图是参考素材，统一按这个基调：奶油明亮、干净整洁、样板间
   质感；场景资产尤其如此（按场所类型适配奶油明亮基调，不把客厅
   家具硬塞进教室/街道），角色/道具同样明亮干净精致（奶油米白干净
   背景、明亮柔和光）。不加环境杂物/生活痕迹/磨损破旧感，不追求
   手机随手拍的真实杂乱（太真实会让素材显得破旧）。服务端在每次资产生图时无条件拼入，不依赖客户端 style。
   真实手机拍摄基线只保留在成片画面：分镜图/封面/视频任务包（客户端
   模板）与分镜文本（REAL_PHONE_GUIDE）。负向词保留动画/CGI/
   塑料感等身份类，另加杂物/磨损/破旧类防素材显旧；干净整洁、柔和
   均匀光不拦截。 */
const ASSET_CLEAN_BASELINE =
  "BRIGHT CREAM HOME-MAGAZINE ASSET STYLE (asset-locking step only — this image is reference material, not a candid phone snapshot): bright, clean, tidy and refined with a warm cream palette, like a home-magazine / IKEA showroom photo — cream and off-white tones, light natural wood, cream fabric, warm jute and natural fibers, one soft mustard-yellow accent, sheer white curtains, bright soft daylight slanting in, fresh low-saturation colors, brand-new furniture and objects with no wear and no clutter. Crisp, well-defined materials and textures; everything clean and like-new unless the story explicitly requires otherwise. Photorealistic and polished — real fur, real materials, real places and objects — but groomed, tidy and presentable: NO everyday clutter, NO traces of use, NO scuffs, stains, wear, shabbiness or worn-out look, and no candid smartphone-snapshot messiness. Scenes follow this tone most fully, adapted to the place (a classroom or street keeps the bright cream light, tidy showroom order and low-saturation palette without forcing living-room furniture into it); character and prop assets keep the same bright cream tone — clean cream/off-white background, bright soft daylight, refined and presentable. (The finished-film frames — storyboard images, cover and video — keep the real smartphone-photo look; only these locked asset reference images use this bright cream style.)";
const ASSET_NEGATIVE =
  "3D render, CGI, animation, cartoon, anime, illustration, plastic look, plush toy look, overly smooth airbrushed fur, beauty filter, excessive cinematic color grading, overdone HDR, artificial AI-generated look, clutter, mess, dirty, stained, scuffed, worn, shabby, worn-out, traces of everyday use, floating subject, floating objects, deformed paws, extra limbs";

const ISOLATION: Record<string, { rule: string; negative: string }> = {
  "asset-character": {
    rule: "ASSET IMAGE — CHARACTER THREE-VIEW SHEET ONLY: one single image showing the SAME one real pet from front, side and back views side by side (a three-view reference sheet), full body in each view, identical identity/colors/accessories in all three views, on a clean cream/off-white background in bright, soft daylight. Each view shows a clean, groomed, photorealistic living pet — fluffy well-kept fur with individual strands, bright clear eyes with real reflections, clean nose/paw texture — like a polished character reference sheet, never a 3D model, plush toy, mascot render or illustration, and never dirty, matted or shabby. This character is a little person living a full human life; identity and anatomy follow the reference/story exactly. No scene, no furniture, no props beyond what the character itself wears, no other animals, no people. This image defines the character material; it is NOT a story moment.",
    negative: "other animals, people, scene background, furniture, landscape, extra characters",
  },
  "asset-scene": {
    rule: "ASSET IMAGE — EMPTY SCENE ONLY: a clean, bright, tidy photorealistic image showing ONLY the empty location itself, exactly the place the story context describes (same layout, furniture, light and time of day the script uses it with), nobody in it. It is a real human-life place at real scale, never a pet corner or miniature set, presented in bright cream home-magazine / showroom style: cream and off-white walls, light wood floor and furniture, cream fabric with one soft mustard-yellow accent, jute or natural-fiber textures, sheer white curtains where there are windows, bright soft daylight slanting in, a thin wood-framed abstract picture and a green plant in the corner where they fit the place, fresh low-saturation colors, brand-new furniture with clean surfaces and everything neatly in place — photorealistic, never a CGI or interior-design render, and with NO clutter, scuffs, stains, wear or traces of use making it look shabby. Adapt the cream bright tone to the place type; do not force living-room furniture into a place that is not a living room. ABSOLUTELY NO cat, NO dog, NO pet, NO animal of any kind, NO people, NO character, no mascot, no silhouette of a creature. Just the real empty setting with its furniture and light, ready to place a character into later. This image defines the scene material; it is NOT a story moment.",
    negative: "cat, dog, pet, animal, kitten, puppy, people, person, character, mascot, creature, silhouette, face, eyes, paws, fur",
  },
  "asset-prop": {
    rule: "ASSET IMAGE — PROP ONLY: a clean, polished product-reference photo of ONLY this single prop/object, the WHOLE object, centered, on a clean cream/off-white background or light wood surface in bright, soft daylight with a gentle soft shadow, at its correct real-world form and scale as the story context requires (a vehicle is a full-size vehicle filling the frame, never a toy or miniature model unless the story explicitly says toy/model). Show it in clean, brand-new condition with crisp material texture, clear details and fresh low-saturation colors in the same bright cream tone — never a 3D render, plastic replica, or a worn, shabby used item (unless the story explicitly says it is old/worn). No animal, no pet, no people, no scene, no furniture, no other objects. This image defines the prop material; it is NOT a story moment.",
    negative: "animal, pet, cat, dog, people, person, character, scene background, furniture, other objects, hands",
  },
};

/* 职业对白短剧档资产基线（v1.5.0）：真实地点、生活痕迹与适度磨损
   保留，穿戴身份三视图，剧情文字照锁定说明。经典档奶油基线在本档
   不适用，不得把地点洗成样板间。干净分离不变。 */
const DRAMA_ASSET_BASELINE =
  "REAL-LOCATION ASSET STYLE (dialogue-drama profile only): photorealistic reference material from a lived-in real place — everyday traces and moderate wear stay honest (scuffed/cracked walls, old tiles, rusted rails, worn furniture, menu boards, stickers, daily objects in place), real available light, real fur/fabric/material texture, true-to-life colors. Readable and tidy enough to use as reference, but NEVER showroom-new, never cream home-magazine styling, never dirty chaos or poverty spectacle. Story-required signage/logo lettering exactly as specified in the subject/lock note, readable, never mirrored, never garbled; no watermark, no unrelated text.";
const DRAMA_ASSET_NEGATIVE =
  "3D render, CGI, animation, cartoon, anime, illustration, plastic look, plush toy look, overly smooth airbrushed fur, beauty filter, excessive cinematic color grading, overdone HDR, artificial AI-generated look, floating subject, floating objects, deformed paws, extra limbs, mirrored text, garbled lettering, unrelated text";
const DRAMA_ISOLATION: Record<string, { rule: string; negative: string }> = {
  "asset-character": {
    rule: "ASSET IMAGE — WORN-IDENTITY CHARACTER THREE-VIEW SHEET ONLY: one single image showing the SAME one real pet from front, side and back views side by side, full body in each view, wearing its full work outfit exactly as the story requires (uniform, hat, straps, carried box/bag) with identical outfit, colors and logo lettering in all three views; the back view shows the box/bag and any back lettering correctly, never mirrored. Photorealistic living pet, real fur strands, real fabric texture, plain neutral background, even daylight. This character is a little person with a real job; identity and outfit are one locked identity. No scene, no furniture, no other animals, no people. This image defines the worn identity; it is NOT a story moment.",
    negative: "other animals, people, scene background, furniture, landscape, extra characters, changed outfit, mirrored text, garbled lettering",
  },
  "asset-scene": {
    rule: "ASSET IMAGE — EMPTY REAL LOCATION ONLY: a photorealistic image of ONLY the empty lived-in location itself, exactly the place the story describes (layout, furniture, light, time of day), nobody in it. Keep its real character: everyday traces and moderate wear stay (scuffed walls, old tiles, rust, menu boards, stickers, daily objects in place) — honest and readable, never showroom-new, never dirty chaos. Story-required signage/menu lettering exactly as specified, readable, never mirrored or garbled. ABSOLUTELY NO cat, NO dog, NO pet, NO animal, NO people, no character, no silhouette. Just the real empty place, ready to stage dialogue in later.",
    negative: "cat, dog, pet, animal, kitten, puppy, people, person, character, mascot, creature, silhouette, face, eyes, paws, fur, mirrored text, garbled lettering",
  },
  "asset-prop": {
    rule: "ASSET IMAGE — PROP ONLY: a photorealistic reference photo of ONLY this single prop/object, the WHOLE object, centered, plain neutral background, even daylight, at its correct real-world form and scale (a vehicle is a full-size vehicle filling the frame, never a toy/miniature unless the story explicitly says so). Condition as the story requires — everyday wear, scuffs or stains stay if the story has them. Any logo/signage lettering spelled exactly as specified, readable, never mirrored, never garbled. No animal, no pet, no people, no scene, no other objects.",
    negative: "animal, pet, cat, dog, people, person, character, scene background, furniture, other objects, hands, mirrored text, garbled lettering",
  },
};

/* 单人生活档资产基线（v1.6.0）：中性干净明亮，奶油样板间只适用于
   家里场景；超市/街道/餐馆按场所本身干净明亮生成，不硬塞奶油家具
   与芥末黄；角色/道具中性干净背景；剧情文字照资产。干净分离不变。 */
const SOLO_ASSET_BASELINE =
  "NEUTRAL CLEAN BRIGHT ASSET STYLE (solo-life profile only): photorealistic reference material, clean, bright and tidy with true-to-life colors and bright even daylight. Home scenes (living room/bedroom/kitchen) may use a warm cream home-magazine tone; supermarkets, streets, small restaurants and other public places keep their OWN real place character — their own shelves, signage, tables, street furniture and light — clean and well-kept, never restyled as a cream living-room showroom, no forced cream furniture, no mustard-yellow accents outside the home. Character and prop assets on a clean neutral background. Story-required signage/packaging lettering exactly as specified, readable, never mirrored, never garbled; no watermark, no unrelated text.";
const SOLO_ASSET_NEGATIVE =
  "3D render, CGI, animation, cartoon, anime, illustration, plastic look, plush toy look, overly smooth airbrushed fur, beauty filter, excessive cinematic color grading, overdone HDR, artificial AI-generated look, clutter, dirty, shabby, worn, dim, floating subject, floating objects, deformed paws, extra limbs, mirrored text, garbled lettering, unrelated text";
const SOLO_ISOLATION: Record<string, { rule: string; negative: string }> = {
  "asset-character": {
    rule: "ASSET IMAGE — CHARACTER THREE-VIEW SHEET ONLY: one single image showing the SAME one real pet from front, side and back views side by side, full body in each view, identical identity/colors and the same signature-color accessory in all three views, on a clean neutral background in bright, soft daylight. Clean, groomed, photorealistic living pet — fluffy well-kept fur with individual strands, bright clear eyes with real reflections. This character is a little person living a full human life alone. No scene, no furniture, no other animals, no people. This image defines the character material; it is NOT a story moment.",
    negative: "other animals, people, scene background, furniture, landscape, extra characters, changed accessory",
  },
  "asset-scene": {
    rule: "ASSET IMAGE — EMPTY SCENE ONLY: a clean, bright, tidy photorealistic image of ONLY the empty location itself, exactly the place the story describes (layout, furniture/shelves, light, time of day), nobody in it, at real human-life scale. Style by place type: a home interior may be warm cream home-magazine style; a supermarket, street or restaurant stays itself — its own shelving, signage, tables and street character, clean and bright with true-to-life colors, NEVER restyled into a cream living-room showroom and no mustard-yellow home accents forced in. Story-required signage lettering exactly as specified, readable, never mirrored or garbled. ABSOLUTELY NO cat, NO dog, NO pet, NO animal, NO people, NO character, no silhouette. Just the empty place, ready to stage the solo-life story in later.",
    negative: "cat, dog, pet, animal, kitten, puppy, people, person, character, mascot, creature, silhouette, face, eyes, paws, fur, mirrored text, garbled lettering",
  },
  "asset-prop": {
    rule: "ASSET IMAGE — PROP ONLY: a clean photorealistic reference photo of ONLY this single prop/object, the WHOLE object, centered, on a clean neutral background in bright, soft daylight, at its correct real-world form and scale (food is real appetizing food at a real portion; a vehicle is full-size, never a toy/miniature unless the story explicitly says so). Crisp material texture and true-to-life colors. Any packaging/signage lettering spelled exactly as specified, readable, never mirrored, never garbled. No animal, no pet, no people, no scene, no other objects.",
    negative: "animal, pet, cat, dog, people, person, character, scene background, furniture, other objects, hands, mirrored text, garbled lettering",
  },
};

function assemblePrompt(input: GenerateInput, variation: number): string {
  const purpose = input.purpose ?? "asset-prop";
  const drama = input.formatProfile === "dialogue-drama";
  const solo = input.formatProfile === "solo-life";
  const iso = (drama ? DRAMA_ISOLATION : solo ? SOLO_ISOLATION : ISOLATION)[purpose]!;
  // 资产卡没有锁定特征描述：资产生图靠剧本故事上下文判断这项
  // 资产在剧情里是什么。参考图识图描述（空间内带不了像素时的通道）
  // 只保留一份，不再叠加任何文字复述。
  const parts: string[] = [iso.rule, drama ? DRAMA_ASSET_BASELINE : solo ? SOLO_ASSET_BASELINE : ASSET_CLEAN_BASELINE, "CREATIVE PREMISE: the pet character is a little person living a complete human life — human work, social life, emotions, expressions and actions. Scenes and props are the real human-life places and objects the story requires, at real scale; never shrink the world into pet supplies, toys or miniatures unless the story explicitly says toy/model/miniature."];
  if (input.style.trim()) parts.push(`Style: ${input.style.trim()}`);
  if (input.prompt.trim()) parts.push(`Subject: ${input.prompt.trim()}`);
  if (input.storyContext?.trim()) {
    parts.push(
      "STORY CONTEXT (script + topic/dialogue/ledger, in Chinese) — read it to decide exactly what this asset IS in this story: its correct identity, form, real-world scale, material, condition, and how it is used; also season, time of day and light where relevant. The context is NOT a scene to depict: do not draw the story events, and the isolation rule above stays absolute (scene stays empty, prop stays alone, character sheet stays a sheet). Any USER ENHANCEMENT in the subject line is the user's explicit correction and takes priority for look/details, but never breaks the isolation rule or the asset style for this profile (classic: bright cream home-magazine; dialogue-drama: lived-in real location with moderate wear and story lettering kept exact; solo-life: neutral clean bright, cream only at home, public places keep their own character, story lettering kept exact). If it asks for cartoon/CGI/plastic looks, render the closest photorealistic version instead.",
      "FORM AND SCALE MUST MATCH THE STORY ROLE: a vehicle the pet rides in, waits for or boards is a REAL full-size vehicle, never a toy, model, miniature or replica — unless the story explicitly says it is a toy/model/miniature, in which case draw exactly that toy/model. Same logic everywhere: food is real food at a real portion (not a plastic replica), buildings/furniture/tools are the real things at real scale, unless the story explicitly says toy/model/miniature. Never shrink a real thing into a cute miniature version.",
      "If a reference-image description below defines this subject's identity, identity follows the reference; the story context then only clarifies role and setting, never overrides the reference.",
      `--- story context ---\n${input.storyContext.trim()}\n--- end of story context ---`,
    );
  }
  if (input.scene.trim()) parts.push(`Setting: ${input.scene.trim()}`);
  if (input.camera.trim()) parts.push(`Camera: ${input.camera.trim()}`);
  for (const [i, ref] of input.references.entries()) {
    const bits = [`Reference image ${i + 1} (${ref.refType || "参考"})`];
    if (ref.description.trim()) bits.push(`what it shows: ${ref.description.trim()}`);
    if (ref.note.trim()) bits.push(`instruction: ${ref.note.trim()}`);
    if (bits.length > 1) parts.push(bits.join("; ") + ".");
  }
  if (input.references.length > 0) parts.push(denoiseInstruction(input.denoise));
  const negatives = [input.negative.trim(), iso.negative,
    drama ? DRAMA_ASSET_NEGATIVE : solo ? SOLO_ASSET_NEGATIVE : ASSET_NEGATIVE,
    drama || solo ? "watermark, unrelated text" : "text, watermark, logo"].filter(Boolean).join(", ");
  parts.push(`Do NOT include: ${negatives}`);
  parts.push(VARIATIONS[variation] ?? VARIATIONS[0]!);
  parts.push(drama || solo
    ? "Single image, no watermark, no border frame; only story-required lettering exactly as specified, readable, never mirrored or garbled."
    : "Single image, no text, no watermark, no logo, no border frame.");
  return parts.join("\n");
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

const slotOut = z.object({
  ok: z.boolean(),
  image: imageOut.nullable(),
  error: z.string().nullable(),
});

async function generateOne(ctx: Ctx, input: GenerateInput, variation: number) {
  const db = ctx.db<typeof schema>();
  const prompt = assemblePrompt(input, variation);
  const media = await ctx.tool.generate_media(prompt, { orientation: input.orientation });
  const blobKey = media.blobKey;
  const mimeType = media.contentType ?? "image/png";
  const [row] = await db
    .insert(schema.images)
    .values({
      kind: "generated",
      blobKey,
      filename: `生成图-${new Date().toISOString().slice(0, 10)}-v${variation + 1}.png`,
      mimeType,
      prompt,
    })
    .returning();
  if (!row) throw new Error("生成图保存失败");
  return toImageOut(ctx, row, true);
}

/* 运镜方法（自写适配，方法论参考开源项目，只读审查、未复制代码/原文）：
   cinematic-skills 的 shot-director（按情绪/场景任务选运镜、写清起点终点与
   不变项）、OpenMontage camera-movements（运镜分类与模型渲染可靠性）、
   fxi-camera-moves（运动/速度/构图约束/结尾落点的四段式）。 */
const CAMERA_GUIDE = `运镜设计（重要，不要只写「手机跟拍/推近」这种简写）：
选运镜先看三件事：这镜讲什么（交代空间/跟随动作/读表情细节/揭示结果/情绪收尾）、主体怎么动（静止、原地小动作、位移及方向、朝向或远离镜头、起身趴下、高低差）、观众情绪（亲近、好奇、搞笑、治愈收尾）。按这三件事从下面选，不要轮着套模板：
- 静止锁定：主体表演本身好看时用，靠主体动作和焦点变化（睡着、发呆、吃东西的治愈镜常用，别每镜都推）。三脚架固定机位才真稳定；手持静止要带绑呼吸的轻微微漂移，不要写成云台锁死。
- 缓推：渐渐关注、进入内心；快推/急推只用于突然发现或搞笑强调，整组最多一次。
- 后拉：揭示处境、交代全貌、结尾放开喘息。
- 横摇/纵摇：机位不动转头，跟随视线或揭示相邻空间/高度差；摇的方向要和主体视线或目标物方位一致。
- 横移/滑轨：整机平行移动，前景背景产生视差，适合揭示一排物件或空间层次。
- 跟拍分四种别混：侧面跟=并肩同行看清步态；背后跟=跟着进入未知；正面后退跟=看清表情；低机位贴地跟=萌宠视角代入。主体位移才用跟拍，方向速度与主体对位。
- 升降：整机垂直移动，揭示高低差（如从地面升到台面、从窝边降到餐垫）。
- 小弧线环绕：只用浅弧（约30–90度）换角度看清主体，禁止360度完整环绕（背面形象容易漂移）。
- 移焦：焦点从前景道具转到主体（或反之），写明起止对象；道具入画、香味/声音先到时很好用。
- 前景遮挡推过：镜头推过门框/家具边缘进入新空间，作换场景的自然过渡。
- 真实手机手持感（重要）：运镜要像真人拿手机拍的——手持跟拍带绑呼吸/脚步的轻微微晃、小幅构图修正、跟随半拍延迟与重新对准主体的过程，推镜是人探身/往前走、拉镜是人后退，不要云台/滑轨/摇臂式的完美平滑；三脚架固定机位真稳定，自拍带手臂距离的轻微晃动。手持感是底色不是主运镜，不要每镜都拿「轻微手持晃动」充数，也不要晃到看不清主体。镜头身份是萌宠自拍/三脚架固定机位/第三人称手机跟拍，镜头后的人不入画、不提主人身份。
写法：shotSize 只写景别+机位角度+起始构图（如「竖屏中近景，低机位接近宠物眼睛高度，主体在画面下半、餐碗在右下」）；camera 用一句话写满六要素：主运动与方向速度（缓/平稳/快，带缓起或缓停）+机位高度角度+景别起止变化（从什么景别到什么景别）+焦点（跟焦对象或移焦起止）+与主体动作的对位（同步跟随/主体先动镜头延迟半拍/主体靠近而镜头不动）+结尾构图落点（停在什么画面上、什么保持不动）。好例：「低机位贴地缓推、缓停收尾，从中景推到近景，焦点锁在鼻尖，主体嗅动时镜头延迟半拍跟上，最后停在脸部占画面大半、餐碗在右下虚化。」坏例：「手机跟拍，推近。」（没速度没角度没落点，生成模型只能猜）
硬规则：一镜一个主运动，复合最多两个且必须由同一主体动作串起（如随起身升起）；运镜与动作匹配——快速动作配静态机位不成立（主体会冲出画面），大动作配过快运镜会损细节，快速动作时运镜放稳、景别放宽保住主体和细节；相邻镜不要重复同一运镜和句式，一组内景别有收有放；景别按这一镜要看什么定：动作和空间重要就中景或全景把身体动作看全，表情和表演重要就近景或面部特写看清脸、运镜落点停在脸上，不按神态强度设门槛；背面镜不能承担需要看脸的表演。运镜与时长匹配：分镜以5秒、10秒左右的长镜为主、可更长甚至一镜到底，运镜要设计成能撑满整镜的一个完整运动弧线（缓起、跟随主体动作推进、缓停落在构图上），不要前2秒动完后面僵住不动；一镜到底要写清整段镜头路径怎么随主体移动/转场、哪里停顿哪里推近；不写相机参数（毫米/光圈/ISO），写可观测结果（主体占比、背景虚化、视差）；避开模型易翻车项：360环绕、推+摇+环绕三连、穿门穿越、跨轴线跳位、要求画出参考图里没见过的背面、无人机航拍、滑轨式完美平滑、电影式浅景深大虚化；机位高度按主体身高和叙事选（自拍感接近它的眼睛高度，第三人称可平视或俯仰），搞笑点可用急推或甩镜作标点，治愈收尾用缓拉或静止定格。`;

/* 全局核心人设（用户定）：萌宠就是一个小小的人，完整的人类生活与情感，
   自己就是主人、独立自主，尽量不出现主人身份。全流水线全部按此。 */
/* 神态方法：像给真人演员写表演——情绪、强度、具体面部/身体动作与变化
   单独成字段；身份锁定与表情动作分开，表情按剧情自由演。 */
const EXPRESSION_GUIDE = `神态设计（重要，像给真人演员写表演）：萌宠就是一个小小的人，表情、情绪和肢体动作按剧情正常写——人会怎么演，它就怎么演。开心可以咧嘴大笑、震惊可以瞪眼张嘴双爪捂脸、委屈可以眼眶含泪、愤怒可以拍桌叉腰、得意可以扬眉抬下巴、害羞可以脸红低头、崩溃可以抱头蹲下；平静、专注、无表情的镜也照实写。由内容决定，不预设大多数镜无表情，不限制表情出现的次数，不给强度封顶；以内容好看、情绪到位为先。
神态字段每镜必填，结构：情绪：<情绪>（强度<N>/5）；面部：<具体面部动作>；身体：<具体身体语言>；变化：开镜<起始状态>，在<触发动作/声音/台词字幕点>时<怎么变>，落点<结束状态>。平静镜写「无表情，自然状态：眼神放松/专注看着<对象>，呼吸平稳，身体<自然姿态>」。禁止只写「满脸抗拒、一脸警惕、满脸兴奋」这类抽象词，必须落到具体动作。
强度标尺只是标明演到什么程度，按剧情选：0=无表情平静，1=淡淡的，2=明显可读，3=情绪饱满，4=强烈反应，5=拉满爆发。需要几处强表情就写几处。
面部动作按情绪挑具体写法，幅度按剧情给足：眉毛（挑起/皱起/倒竖）、眼睑（瞪大/半眯/眯起/下垂）、瞳孔（放大/收缩）、眼神方向（盯住/斜瞥/躲闪/翻白眼/看向镜头/放空）、嘴巴（咧嘴大笑/张大嘴/嘟嘴/咬牙/嘴角上扬或下垂/舔嘴，唱歌说话方向写开合对口型）、脸颊（鼓起/泛红）、胡须（前探/后贴/放松，猫）、歪头（方向+角度）、下巴（抬高/收回/低垂）、耳位（耳朵露在外时写：竖起朝前/后压/一只歪；被帽子等配饰盖住不写耳朵动，用眉眼、嘴巴、胡须、歪头补）。
身体语言按真人表演写：手势（爪子当手用：挥手、捂脸、叉腰、抱臂、拍桌、比心、竖拇指、摊爪、指人、绞爪）、姿态重心（挺胸/后仰/前倾/瘫软/蹦跳/跺脚）、步态（大步走/小跑/踮脚/拖着步子）、尾巴（竖起轻晃/炸毛蓬大/夹紧/摆动/尾尖轻拍）、毛发（炸毛/贴顺）、呼吸（急促起伏/长舒一口气/屏住）。动作同样按人来：站立行走、坐椅子、用餐具、拿手机自拍、开车、打字、跳舞，剧情需要什么就写什么。
情绪词库映射（照此落到具体动作，幅度按剧情）：警惕=眯眼盯住、身体绷紧前探、胡须前探；开心=咧嘴大笑、眼睛弯起、蹦跳挥手；委屈=眼眶含泪、嘴角下垂、低头绞爪；得意=扬眉抬下巴、叉腰挺胸、斜瞥；好奇=睁大眼凑近、头左右歪、胡须前探；害怕=瞪大眼张大嘴、抱头后缩、尾巴夹紧；撒娇=嘟嘴眨眼、歪头蹭、双爪合十；生气=瞪眼咬牙、拍桌叉腰、尾巴甩动；抗拒=翻白眼、扭头抱臂、嘴闭紧；惊讶=瞪大眼张大嘴、双爪捂脸、身体僵住一瞬；专注=视线锁定、身体静止、胡须前探；困倦/满足=眼睑半垂、慢眨眼、身体瘫软、呼吸放缓；害羞=脸红、低头、爪子捂脸或绞在一起；崩溃=抱头蹲下、眼神放空、长叹气。
多只萌宠同镜时逐只写名字+各自神态，反应对比可以拉开。
身份与表情分开锁（硬规则）：毛色花纹、体型、眼色、配饰、场景道具是身份，严格照参考图不可变；表情和动作按神态字段自由演——写了平静就演平静，写了大笑/震惊/落泪就演到位，不要照搬三视图默认脸把表演抹掉。分镜图与视频提示词都要这样写明。
景别配合表演：表情重要就近景或面部特写看清脸，动作和空间重要就中景/全景；按内容选，不按强度设门槛。`;

/* 无声无字幕（v1.4.2，用户定）：生成的视频不要任何角色声音、
   不要字幕/画面文字，声音和字幕用户后期手动配。剧本/分镜的
   台词歌词叫声字幕都是后期稿，只进 subtitle/sound 字段与
   任务包操作说明，绝不进干净生成提示词；唱歌/说话方向画面只
   保留张嘴口型表演、不出声。 */
const SILENT_GUIDE = "无声无字幕（硬规则，所有方向一致）：生成的视频不要任何角色声音——萌宠叫声、说话、唱歌、旁白、音乐全不要，只留静音轨或极轻环境底噪；也不要字幕和任何画面文字。各种角色的声音和字幕由用户后期手动配。所以：台词/歌词/叫声/字幕只写进分镜的后期稿字段（subtitle=后期字幕/台词稿，sound=后期声音稿），action/expression/continuity 只写看得见的动作、张嘴口型表演、表情和姿势，不写叫出声/唱出声/开口说话出声、不写台词引号、不写字幕出现；唱歌/说话方向也一样，嘴巴按节奏开合表演但不出声。声音字幕只写后期落点（后期手动配），不要写成生成时就有声音字幕。";

/* 资产只分析名词实体（v1.8.0，用户定）：资产提取只产出能画成一张
   资产图的具体名词实体——角色/场景地点/道具物件。方位词组与非名词
   一律不建卡。提取提示词写死规则（ASSET_NOUN_GUIDE），服务端返回前
   再用同一份确定性过滤兜底（与客户端 App.tsx 同一份，改这里同步改
   客户端）；只过滤 AI 分析结果，手动卡与已有卡不受影响。 */
const ASSET_NOUN_GUIDE = `资产只分析名词实体（硬规则）：entities 只填能画成一张资产图的具体名词实体三类——角色（具体萌宠/人物）、场景（具体地点名词，如客厅、超市、街道、火锅店、教室、海滩）、道具（具体物件名词，如雨伞、购物袋、火锅、桌子、手机、帽子、黄色校车）。明确禁止产出：方位/位置词组（窗边、桌边、路边、门口边、沙发旁、桌子上、屋里、门外、身后、中间等一切「X边/X旁/X上/X下/X里/X外/X前/X后」）、动作、状态、情绪、时间、天气、光线、氛围、声音、关系、抽象概念、身体部位、镜头说法。正例：剧本「坐在窗边」只提取场景名词（如客厅），或道具窗户（仅当窗户本身是剧情物件时），绝不建「窗边」卡；「桌边放着火锅」只建桌子/火锅，不建桌边；「海边看日出」场景写海滩，不写海边；「桌子上的手机」只建手机（桌子是剧情物件时才另建桌子）。反例（出现即错）：窗边、桌边、沙发旁、桌子上、屋里、开心、委屈、下雨、阳光、氛围、爪子、特写。资产名用规范名词：可带必要的身份限定（黄色校车、红色雨伞、职业装），但不带方位、动作、状态修饰；同物异名保守合并去重（如沙发/沙发椅拿不准可保留其一，但绝不重复建同名）。输出前逐项自检：这一项能不能单独画成一张资产图？名字是不是一个具体名词？带边/旁/上/下/里/外/前/后等方位后缀的，改成它依附的地点/物件名词或直接删掉。`;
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

const SHOT_TIMING_GUIDE = `分镜时长（重要，按剧本内容定，不要拆碎镜）：Muse 一口气最多能生成30秒视频，分镜就按这个能力拆——优先5秒、10秒左右一个分镜，可以更长（12秒、15秒、20秒），内容连贯时甚至一镜到底（一镜20-30秒）。禁止默认拆成一堆2-3秒的碎镜：每镜至少5秒，单镜最长30秒。一个分镜可以包含一串连续动作和表情变化（如走过去→停下闻→抬头反应），在 action 里按先后写清这串动作，不要一个小动作就切一镜。切镜只发生在真需要的时候：换场景、换景别看细节、时间跳跃、笑点需要切近景；同一场景同一串动作能一镜走完就一镜走完。总时长由内容定：简单治愈日常15-25秒、剧情完整约30秒，内容实在长才超过30秒（视频分组单组最长30秒）。时长要匹配动作量（Muse Video 2 写法）：约10秒是提示词遵循最佳区间，动作多的内容优先拆成约10秒一镜/一组，长镜（15秒以上）只适合单一连续动作，不要把三四段不同动作塞进一个长镜；20秒以上的组模型可能自行加跳切，单一连续动作一镜到底时任务包会明说 one continuous shot, no cuts。30秒的视频通常只有3-5镜，甚至1镜。duration 填整数秒（5/8/10/12/15/20/30这类），group 按累计时长分组、每组不超过30秒（总时长≤30秒就只有1组）。`;

/* 真实手机拍摄（v1.3.0，v1.4.1 起只管成片画面）：分镜/运镜按
   真实世界手机实拍写，与客户端分镜图/封面/视频任务包模板同一基线。
   资产锁定步除外：资产图按干净设定图/产品图风格（ASSET_CLEAN_BASELINE），
   资产增强融合也按干净风格，不带成片的杂物痕迹。 */
const REAL_PHONE_GUIDE = "真实手机拍摄基线（硬规则，只管成片画面——分镜/分镜图/封面/视频）：成片画面统一追求真实世界手机拍摄——像真人拿手机在真实生活里拍到的：第三人称手机跟拍/自拍/三脚架视角（镜头后的人不入画、不提主人身份），场景现有光源（窗边自然光或室内真实灯光，有方向有明暗衰减、轻微混合色温），真实毛发一根根分明、真实材质纹理，干净明亮护栏（重要）：环境干净明亮整洁、家具崭新整洁、光线充足清爽（正向写 clean bright tidy home, fresh and well-kept），真实但整洁——真实感来自手机手持/透视/毛发材质，不来自杂物、磨损、昏暗，负向加 shabby/worn/dirty/cluttered/dim，避免成片破旧；手机主摄透视与深景深为主，视频带手持微晃、构图修正、真实运动模糊与毛发动态，不过度磨皮美颜、不用影棚布光、不过度电影调色与 HDR。禁止把画面写成动画/卡通/插画/3D渲染/CGI/建模/影棚棚拍/塑料玩偶感；分镜字段（动作/定格瞬间/景别/运镜/场景/衔接）和剧本里不要出现动画风、卡通风格、3D渲染、CGI、影棚布光、棚拍、电影调色、塑料感、玩偶感、过度磨皮、美颜滤镜这类风格说法（剧情里出现动画片/卡通图案/玩偶道具本身可以，但不要当画面风格），视频步一致性自检会拦截这类词（只查成片画面）。资产锁定步除外：资产图（角色/场景/道具）是参考素材，按明亮奶油风家居杂志/样板间质感生成——米白奶油色、浅木、芥末黄小点缀、阳光斜洒、色彩清爽低饱和、家具崭新无磨损无杂物，场景尤其如此、角色/道具同样明亮干净精致，不加环境杂物/生活痕迹/磨损破旧感；不要把成片的杂物痕迹要求带进资产图，也不要因为资产图干净就把成片画面写成样板间，资产步干净整洁不拦截。";

/* 剧本最佳实践（v1.4.0）：短视频结构骨架——钩子→铺垫/情境→升级
   （2-3个递进）→高潮/兑现→结尾（循环或互动）。剧本仍是一段话，
   骨架只在内部组织故事，不写成场次/时间段清单。 */
const SCRIPT_GUIDE = `剧本结构（业界最佳实践，重要）：剧本仍是一段话完整故事，但内部按骨架写：钩子（0-3秒）→铺垫/情境→升级（2-3个递进，一次比一次更过分/更难/更反差）→高潮/兑现→结尾（循环回开头或留互动问题引评论）。创作顺序反过来想：先定兑现（结尾在画面上回答什么、笑点/反转落在哪一帧），再倒推升级，最后才写钩子——钩子最后想、先有兑现再写开头，承诺与兑现必须对等：钩子提出的问题/悬念，结尾必须在画面上回答，不许只抛悬念不兑现、也不许结尾另开新坑。一条视频只讲一个核心冲突/一个反转，支线、第二个笑点主题都砍掉，宁可把一个冲突递进做透。
钩子（开头第一句/第一帧，硬规则）：从钩子类型库选一种并写成具体画面——结果前置（先闪现结局/最惨最得意的一帧再倒回「事情是这样的」）、矛盾反差（身份与处境打架，如穿西装挤早高峰）、未完成动作（动作做到一半被打断/悬在半空）、具体数字（第7次、只剩3秒、攒了30天）、视觉异常/不可能画面（一眼不对劲的画面）、直视镜头（它突然盯住镜头，像发现了观众）。禁止打招呼式铺垫（「大家好」「今天又是平凡的一天」「早上起床刷牙洗脸」这类流水账开场一律不要），第一帧就要有主体+冲突暗示+视觉钩子，观众0.5秒内知道在看谁、有什么不对劲。静音可读：关掉声音只看画面也要看懂冲突和进展——关键信息落在动作、表情、道具状态上，不靠台词/旁白解释（唱歌/吐槽方向台词是灵魂，但画面本身也要有冲突和表情进展，不能只有一张嘴在动）。
选题一句话能说清「承诺+兑现」（如「它攒了30天零花钱想买冰淇淋，结果店员是它前女友」），陌生人听一遍能复述；说不清就说明冲突还没定，先收紧再写。
结尾二选一并写进故事：循环结尾——最后一帧/最后一句自然接回开头第一帧（同一姿势/同一句话/同一处境重演），提升重看；或互动结尾——留一个具体问题引评论（「你们说它该不该原谅」这类能站队的问题，不要「大家觉得呢」空问）。封面思路顺手埋好：故事里情绪最强的一帧就是封面候选，封面大字是悬念标题（只给一半信息、逼人点进来），剧本里把那一帧写得足够具体，封面步直接取用。
抽象词禁令：剧本禁止「沉思、很开心、非常难过、若有所思、心情复杂」这类拍不出来的无效描述，一律换成可拍的具体动作与画面（开心=咧嘴大笑蹦起来挥爪；难过=耳朵耷拉、抱着碗坐在台阶上半天没动）。
剧本自检（写完在心里逐项核对，不过就改，不要把自检写进剧本）：①钩子3秒内成立吗（第一帧有主体+冲突+视觉钩子、无打招呼铺垫）？②兑现了吗（钩子的问题结尾在画面上回答了、承诺与兑现对等）？③静音看懂吗（关声音只看动作表情能懂冲突进展）？④只有一个核心冲突/反转吗？⑤升级有2-3个递进而不是原地重复吗？⑥结尾是循环或互动问题吗？`;

/* 分镜最佳实践（v1.4.0）：每镜四要素、节奏密度与长镜调和、
   景别曲线、动作中切镜、竖屏安全区。神态/定格瞬间/后期字幕稿/
   后期声音稿字段保留（声音字幕后期手动配）。 */
const STORYBOARD_GUIDE = `分镜拆解（业界最佳实践，重要）：每镜四要素必须齐全——①景别/机位（shotSize：景别+机位角度+起始构图，竖屏写清主体占比，主体不要贴边、画面下方预留字幕安全区并保持空净，字幕后期手动加、不要让关键动作/表情落在画面最底部被后期字幕挡住）；②主体动作（action：一个清晰的主动作串，用进行时动词写「正在做什么」，动作有起势→过程→落点，不要写状态词）；③运镜（camera：有动机——为什么动、观众情绪要什么，一个时间段一个清晰运镜，长镜写完整运动弧线）；④时长+转场（duration 与动作量匹配，continuity 写转场：切镜点选在动作中 cut on motion——动作做到一半/视线移动/出画入画的瞬间切，不要等动作完全停死再切，下一镜顺着动作方向和姿势接上；同场景能顺运镜走完就不切）。
节奏密度参考：12-15秒约4-5个叙事点、25-35秒约7-9个叙事点、45-60秒约10-14个叙事点。但叙事点≠切镜数——与长镜规则调和：一个10秒长镜里可以含2-3个递进叙事点（动作串里写清先后与递进），不为凑密度切碎镜；密度不够时先往长镜里加递进动作点/反应点，密度过高时合并同类点。每一镜（及长镜内每个叙事点）必须带来新信息或视觉变化：新动作、新表情、新道具状态、新空间信息至少占一样；禁止同画面换个光/换个说法重复上一镜，禁止原地重复同一动作凑时长。
景别要有变化曲线：全景交代空间→中景看动作→近景/特写给情绪与高潮，收放交替；连续3镜以上同景别同机位是单调信号，要主动换景别或机位角度（除非一镜到底/固定机位喜剧节奏有意为之，并在 continuity 里写明理由）；高潮/兑现镜用近景或特写看清脸（与神态规则一致），首镜钩子景别要让主体和冲突一眼可读（主体占比够大、冲突道具/表情在画面里），不要用看不清主体的大远景开场。
首尾对位：首镜就是剧本钩子的画面（0-3秒成立），尾镜就是兑现/循环/互动落点——循环结尾尾镜构图姿势与首镜呼应，互动结尾尾镜留出字幕问题的位置（主体看向镜头或停在能站队的画面上）。分镜不许把剧本钩子拆没、不许把兑现拆到看不见。
抽象词禁令（与剧本一致）：action/freezeMoment/continuity 禁止「沉思、很开心、若有所思、氛围感拉满」这类无效描述，一律可拍的具体动作、姿势、道具状态与画面；情绪只写进 expression 且落到具体面部/身体动作。
分镜自检（拆完在心里逐项核对，不过就改，不要把自检写进分镜）：①首镜钩子成立吗（主体+冲突+视觉钩子、3秒内可读）？②每镜都有新信息/视觉变化吗（无同画面重复）？③景别曲线单调吗（连续同景别同机位≥3镜）？④结尾兑现/循环/互动落到了画面上吗？⑤总时长与动作量匹配吗（叙事点密度在参考区间附近、约10秒一组视频生成最佳、长镜只装单一连续动作串）？⑥切镜点在动作中吗、竖屏主体占比与字幕安全区留了吗？⑦action/expression/continuity 只写看得见的动作与张嘴表演、没写出声和字幕要求，台词/叫声/字幕只在 subtitle/sound 后期稿里吗？\n${SILENT_GUIDE}`;

const PET_PERSONA = "核心人设（硬规则）：萌宠就是一个小小的人——人会做什么、能做什么，它就能做什么。它有完整的人类生活、职业、社交、情绪、表情和动作：自己起床、做饭、出门、上班、旅行、交朋友、谈恋爱、吵架、做决定，喜怒哀乐全都有，正常该是什么就是什么，不按宠物习性给它设限。以创作最高质量的自媒体内容为第一目的，主题、剧本、分镜、神态、动作、台词、字幕和所有提示词都按这个来。它自己就是主人、独立自主过自己的生活，尽量不出现主人身份：不要主人出镜、不要主人视角叙事、不要等主人回家/主人喂食/主人逗它/被主人抱这类桥段，台词和字幕里也不要提主人。镜头是萌宠自拍、三脚架固定机位或第三人称跟拍，不是主人拿手机拍它。";

/* 职业对白短剧档（v1.5.0）：与经典档并存的项目档。以下规则在
   formatProfile=dialogue-drama 时覆盖经典档冲突处（9:16/30秒/
   干净明亮/奶油资产/长镜下限/无配角/无文字）；经典档完全不变。 */
const DRAMA_GUIDE = `职业对白短剧档（硬规则，覆盖上文经典档冲突处）：
- 格式以任务给的画幅与目标时长为准（默认16:9横屏、约60/90/120秒），选题、分镜总时长、叙事密度都按这个格式，不要写死9:16/30秒。横屏用空间构图讲故事：门框第一人称、街道跟拍、低角度拍建筑显高度差、柜台内外关系。
- 对白是剧情发动机：每个转折靠台词推进。剧本步同时产出对白表（dialogueLines：speaker 说话人、line 台词原文、channel 画内/画外/电话/系统提示、seconds 预估秒数、lipSync 是否露嘴对口型、reaction 对方反应）和伏笔与回收/账本（setupPayoffs：setup 埋点、payoff 回收、timing 回收时机、ledger 数字或道具状态）。重复梗要变奏升级（同一桥段第二次结果不同），结尾回收主要伏笔、算账闭环（收入/罚款/押金/扣款等数字前后对得上）。台词短、口语、带职业黑话与生活气，每句推进剧情或抖包袱，不写废话寒暄。
- 场景是真实地点：老小区、水泥楼道、锈栏杆、裂墙、天台、小餐馆菜单墙、街边杂物等生活痕迹与适度磨损保留，真实但不脏乱失控、不猎奇贫穷。干净明亮护栏与奶油样板间基线在本档不适用，不要把地点写崭新整洁。
- 社会配角允许出现：顾客/老板/路人以画外音、电话另一端、第一人称手部入画、腿部/背影背景、柜台后声音等低成本方式出现；这不等于主人身份，仍不写主人桥段。分镜写清谁入画、露多少、谁只出声。
- 职业身份靠穿戴版三视图锁定：职业装、帽子、背带、随身箱包正/侧/背一致；招牌/箱体Logo等剧情必需文字照资产锁定说明、不可镜像乱码，只禁无关文字水印。车辆/大道具按真实尺度。
- 分镜节奏：允许2–4秒对白镜、反应镜、插入镜（洒落、接物、招牌、建筑低角度、扔垃圾、金额特效），镜头类型 shotType 填 对白/反应/插入/动作/交代，切点落在台词转折与表情反应；动作/交代镜可5–10秒。视频分组仍约10秒遵循最佳、单组≤30秒，组内可含多个短镜。每镜填 speaker 说话人、dialogueChannel 声音位置（画内/画外/电话/系统提示/无）、continuityState 连续性账本（关键道具在谁手里/位置/状态、污渍破损是否保留、手机餐盒等颜色款式、金额数字，写成「道具=持有者/状态；金额=数字」）。复杂动作（骑车穿人流、跳柜台、爬楼滑扶手、进食）拆成可生成的动作段，不在一镜塞满。
- 声音：生成视频仍无声无字幕供后期配音。台词只进对白表与分镜 subtitle/speaker 字段，action/expression 只写看得见的张嘴口型、反应与动作，不写台词引号、不写出声；画外/电话/系统提示的镜画面给听者反应或手部，不露说话人的脸。meow 写后期声音稿：多角色配音提示+环境声/拟音（如「后期配音：顾客画外音；环境声：楼道脚步、餐馆嘈杂」）。`;

/* 单人生活档结构引擎库（v1.6.1，15种）：没有固定骨架，每集先定引擎。
   原 v1.6.0 固定链只是其中「小欲望仪式」一种。客户端 App.tsx 有同一份
   SOLO_ENGINES 常量，两边必须一致（改这里同步改客户端）。 */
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
const soloEngineLibraryText = SOLO_ENGINES.map((e) => `${e.name}（id=${e.id}；适用：${e.fit}；节奏：${e.rhythm}）`).join("；");
const SOLO_VARIABLES = "变量维度（每集至少变2项，生成时明确选定并落到剧本与分镜）：开场方式（结果前置/声音先行/特写物件/对镜头一句话/环境空镜）、结尾方式（循环呼应/留白情绪/小反转/互动提问/下集钩子——下集钩子只是选项不是必备）、叙事视角（碎碎念/纯观察少台词/电话消息驱动）、场景数与节奏（单场景深挖/多场景跳跃）、笑点来源（翻车/误会/自嘲/意外物件/数字清单）。";
const SOLO_ANTI_CLICHE = "反套路硬规则：禁止默认「采购→回家→吃饭→洗碗/小代价」链，禁止每集季节钩子，禁止小代价必出现，禁止默认出门采购回家吃饭；每集必须有一个具体怪癖/意外物件/专属细节（只属于这一集、换个主角就不成立的那种），台词避免通用治愈腔（不写放之四海皆准的暖心金句，写它此刻具体在想什么）；结构节拍可删减、重排、跳跃，不要求凑齐任何一套节拍。";

/* 单人生活档（v1.6.0 起、v1.6.1 结构引擎库）：中间档——明亮精致生活
   实拍+横屏长片+生活对白+短镜插入。复用职业档对白表/账本/连续性/短镜
   基础设施，换掉风格与剧本规则；经典/职业档规则不变。 */
const SOLO_GUIDE = `单人生活档（硬规则，覆盖上文经典档冲突处）：
- 格式以任务给的画幅与目标时长为准（默认16:9横屏、约60/90/120秒），选题、分镜总时长都按这个格式，不要写死9:16/30秒，也不要用30秒上限话术。分镜按目标时长与引擎节奏分段。
- 没有固定剧本骨架（v1.6.1 重要）：每集先定结构引擎——从15种引擎库选1个主引擎+至多1个副引擎，按所选引擎的节奏组织。原「日常触发→小欲望→出门采购→回家仪式→小代价笑点→情绪收尾带下集钩子」只是引擎库中的「小欲望仪式」一种，明确只是选项之一，禁止每集默认套用、禁止默认出门采购回家吃饭。引擎库：${soloEngineLibraryText}。
- 选引擎规则：用户/灵感卡已定引擎就按定的写；未定时 AI 按主题选最贴合的主引擎+至多1个副引擎，不得硬套「小欲望仪式」，并把主/副引擎 id 填回 soloPrimaryEngine/soloSecondaryEngine（灵感卡填 soloEngine/soloEngineSecondary）。同一批灵感卡结构引擎互不重复。上下文给了其他项目最近已用引擎时避重（最近用过的降权/避开）；没给历史就不要编造历史。同一项目重新生成剧本且未锁定引擎时必须换主引擎（任务说明会给出抽定的新引擎或要求换一个）。
- ${SOLO_VARIABLES}
- ${SOLO_ANTI_CLICHE}
- 不强制核心冲突、不强制2-3个递进升级、不套钩子类型库；开头按所选引擎的开场方式抓人，陪伴感与新鲜感并重。单主角一个人过日子，不写双宠对手戏、不写闺蜜分工。
- 对白：以自言自语、对镜头碎碎念、电话、店员/路人画外音为主。剧本步同时产出对白表（dialogueLines：speaker、line、channel 画内/画外/电话/系统提示、seconds、lipSync、reaction 可空——碎碎念没有对方就填空字符串）和道具账本（setupPayoffs：setup 关键道具/食物来源、payoff 去向/兑现、timing 时机、ledger 状态）。台词短、生活话、具体，不写通用治愈腔。
- 成片风格：真实生活实拍但精致——明亮干净、自然光/场景现有光充足、主体清晰居中可读、背景适度柔化、轻微手持感、真实毛发材质、食物与道具特写有质感（蒸汽/油光/纹理）。不要写业余抓拍词：不要随手拍不完美、不要主体贴边、不要自动对焦寻找、不要曝光呼吸、不要深景深禁令式说法。公共场所允许背景路人远景虚化路过不互动，店员只出声不抢镜；负向只防无关近景人物。招牌/包装等剧情文字照资产、不可镜像乱码，只禁无关文字/字幕/水印。
- 表情强度分布（题材分布，不是克制规则）：大半镜1–2档微表情（淡淡开心、专注、满足、嫌弃地皱鼻子这类具体小动作），高潮/兑现镜3档，5档只留真笑点一处左右。神态字段结构不变（情绪+强度+面部+身体+变化），只是强度按这个分布选。
- 换装连续性：每镜 continuityState 含穿搭状态（写「穿搭=雨衣/家居服/浴帽/出门装」）+标志色配饰（贯穿全片不变，如黄帽子/绿发夹）+关键道具食物状态；换装必须有交代（回家换家居服、洗澡戴浴帽），相邻镜穿搭无故跳变是穿帮。
- 分镜节奏与镜头词库：主镜5–8秒+插入/反应2–3秒。镜头词库：环境交代（横屏交代街道/超市/家里空间）、跟拍（出门路上）、过肩（看货架/看锅）、第一人称爪子（拿商品、开冰箱、夹菜）、自拍碎碎念（对镜头说话）、食物俯拍特写（蒸汽纹理）、道具插入（包装、数值、玻璃起雾、灶台）、反应近景（试吃表情）、情绪空镜（窗外雨、起雾玻璃、季节落点）。shotType 填 对白/反应/插入/动作/交代，speaker/dialogueChannel 每镜填（无台词填空/无）。纯食物/道具/空镜插入镜：shotType=插入，action 与 freezeMoment 只写插入主体本身、不要提主角名字、不要写爪子入画（第一人称爪子镜是动作镜不是纯插入，要提主角名字）；有主角的镜 action 与 freezeMoment 写主角名字。视频分组按8–12秒一组（场景/动作单元断组），group 字段照此填。
- 资产按场景类型：家里场景可以明亮奶油，超市/街道/餐馆按场所本身干净明亮（货架招牌桌椅照场所），不硬塞奶油家具与芥末黄；角色/道具中性干净背景，标志色配饰写进角色 lockNote。
- 声音：生成视频仍无声无字幕供后期配音。台词只进对白表与分镜 subtitle/speaker，action/expression 只写看得见的张嘴口型与动作，不写台词引号、不写出声；画外/电话镜画面给主角听的反应。meow 写后期声音稿（碎碎念/画外音配音提示+环境声，如「后期配音：主角碎碎念、店员画外音；环境声：超市广播、雨声」）。`;

/* 分镜任务专用精简档位规则（v1.8.1）：拆分镜时只带与分镜有关的
   规则，不再把引擎库全文、资产规则、对白表格式等整份 SOLO_GUIDE/
   DRAMA_GUIDE 塞进每一次调用——长片分镜本来输出就大，提示词再堆
   无关规则会直接生成超时（90 秒单人生活档实测 inference timed out）。
   剧本/选题/资产/增强仍用完整版指南，规则本身不删、只是分任务带。 */
const SOLO_STORYBOARD_GUIDE = `单人生活档分镜规则（硬规则，覆盖经典档冲突处）：
- 格式照任务给的画幅与目标时长（默认16:9横屏、约60/90/120秒），不要写死9:16/30秒。单主角一个人过日子，不写双宠对手戏；不强制核心冲突/递进升级/钩子类型库，分镜节奏服从本集已定的结构引擎（节拍可删减、重排、跳跃，不把分镜凑成采购-回家-吃饭-代价链，除非引擎就是小欲望仪式）。
- 对白以自言自语、对镜头碎碎念、电话、店员/路人画外音为主；台词照对白表原文填 subtitle、说话人填 speaker、声音位置填 dialogueChannel（画内/画外/电话/系统提示/无），不另编台词。生成视频无声无字幕：action/expression 只写看得见的张嘴口型与动作，不写台词引号、不写出声；meow 写后期配音与环境声稿。
- 成片风格：真实生活实拍但精致——明亮干净、自然光/场景现有光充足、主体清晰居中可读、背景适度柔化、轻微手持感、真实毛发材质、食物与道具特写有质感。不要业余抓拍词（随手拍不完美/主体贴边/自动对焦寻找/曝光呼吸）。公共场所背景路人远景虚化不互动、店员只出声；招牌/包装等剧情文字照资产、不可镜像乱码，只禁无关文字/字幕/水印。
- 表情强度分布（题材分布，不是克制）：大半镜1–2档微表情、高潮/兑现镜3档、5档只留真笑点一处左右；神态字段结构不变（情绪+强度+面部+身体+变化）。
- 每镜 continuityState 含穿搭状态（写「穿搭=…」）+标志色配饰（贯穿全片不变）+关键道具/食物状态；换装必须有交代，相邻镜穿搭无故跳变是穿帮。
- 节奏与镜头词库：主镜5–8秒+插入/反应2–3秒；镜头词库：环境交代/跟拍/过肩/第一人称爪子/自拍碎碎念/食物俯拍特写/道具插入/反应近景/情绪空镜。shotType 填 对白/反应/插入/动作/交代。纯食物/道具/空镜插入镜：shotType=插入，action 与 freezeMoment 只写插入主体本身、不提主角名字、不写爪子入画；有主角的镜 action 与 freezeMoment 写主角名字。视频分组按8–12秒一组，group 照此填。`;
const DRAMA_STORYBOARD_GUIDE = `职业对白短剧分镜规则（硬规则，覆盖经典档冲突处）：
- 格式照任务给的画幅与目标时长（默认16:9横屏、约60/90/120秒），不要写死9:16/30秒。对白是剧情发动机：台词照对白表原文填 subtitle、说话人填 speaker、声音位置填 dialogueChannel（画内/画外/电话/系统提示/无），不另编台词；伏笔与回收/账本照上下文，结尾回收主要伏笔、数字前后对得上。
- 场景是真实地点：生活痕迹与适度磨损保留，真实但不脏乱失控；干净明亮护栏与奶油样板间基线在本档不适用。社会配角以画外音、电话另一端、第一人称手部、腿部/背影背景出现（不等于主人身份），写清谁入画、露多少、谁只出声。职业穿戴身份与招牌/箱体Logo等剧情文字照资产、不可镜像乱码，只禁无关文字水印；车辆/大道具按真实尺度。
- 节奏：2–4秒对白镜/反应镜/插入镜为主，动作/交代镜5–10秒；shotType 填 对白/反应/插入/动作/交代，切点落在台词转折与表情反应；视频分组约10秒遵循最佳、单组≤30秒，group 照此填。复杂动作拆成可生成的动作段。
- 每镜 continuityState 写连续性账本（关键道具在谁手里/位置/状态、污渍破损、颜色款式、金额数字）。生成视频无声无字幕：action/expression 只写看得见的张嘴口型、反应与动作，不写台词引号、不写出声；meow 写后期配音与环境声拟音稿。`;

const aiShot = z.object({
  duration: z.number(),
  shotSize: z.string(),
  camera: z.string(),
  expression: z.string(),
  action: z.string(),
  freezeMoment: z.string(),
  scene: z.string(),
  continuity: z.string(),
  subtitle: z.string(),
  meow: z.string(),
  group: z.number(),
  // 职业对白短剧档（v1.5.0）：镜头类型/说话人/声音位置/连续性账本；
  // 经典档填空字符串。
  shotType: z.string(),
  speaker: z.string(),
  dialogueChannel: z.string(),
  continuityState: z.string(),
});
const aiDialogueLine = z.object({
  speaker: z.string(),
  line: z.string(),
  channel: z.string(),
  seconds: z.number(),
  lipSync: z.boolean(),
  reaction: z.string(),
});
const aiSetupPayoff = z.object({
  setup: z.string(),
  payoff: z.string(),
  timing: z.string(),
  ledger: z.string(),
});

/* ---- 素材落盘约定（与客户端一致） ----
   每项目一目录 ~/workspace/your_files/pet-factory/p<项目ID>/
   assets/characters|scenes|props/ 资产锁定图，keyframes/ 助手选定后直接保存的分镜图（不上传回工作台），
   manifest.json + 素材清单.txt。文件名 编号-英文类型，如
   A01-character-threeview.png（每只萌宠一张三视图合图）、A02-scene-livingroom.png、K01-shot01.png。 */

function slugAscii(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
}
function extOf(_mimeType: string | null): string {
  // 文件名统一 .png（客户端保存/导出时把像素转成 PNG），路径全程一致。
  return "png";
}

/** 项目数据里引用的全部空间内素材 id（资产锁定图/候选/分镜图/封面/成片视频，含旧版三槽位）。 */
function collectImageIds(dataJson: string): Set<number> {
  const ids = new Set<number>();
  let root: unknown;
  try { root = JSON.parse(dataJson); } catch { return ids; }
  const singleKeys = new Set(["imageId", "keyframeImageId", "coverImageId", "front", "side", "back"]);
  const listKeys = new Set(["candidates", "coverCandidates"]);
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (singleKeys.has(key) && typeof value === "number") ids.add(value);
      else if (listKeys.has(key) && Array.isArray(value)) {
        for (const v of value) if (typeof v === "number") ids.add(v);
      } else if (key === "groupVideos" && value && typeof value === "object") {
        for (const v of Object.values(value as Record<string, unknown>)) {
          if (typeof v === "number") ids.add(v);
        }
      } else if (key === "qcByImage" && value && typeof value === "object") {
        for (const k of Object.keys(value as Record<string, unknown>)) {
          const n = Number(k);
          if (Number.isInteger(n) && n > 0) ids.add(n);
        }
      }
      walk(value);
    }
  };
  walk(root);
  return ids;
}

/** 复用来源：这项资产是从之前哪个项目的哪件锁定资产复制来的。
 *  保存落盘时按 copyFrom（源路径）→ fullPath（本项目目标路径）复制，
 *  是独立副本不是引用，源项目以后删除不影响本项目。 */
interface ReuseSource {
  projectId: number;
  projectTitle: string;
  code: string;
  name: string;
  kind: string;
  sourcePath: string;
  sourceImageId: number;
}

interface MaterialEntry {
  code: string;
  name: string;
  kind: string;
  note: string;
  imageId: number;
  relativePath: string;
  fullPath: string;
  filename: string;
  mimeType: string | null;
  blobKey: string;
  url: string;
  dataReady: boolean;
  dataChars: number;
  reusedFrom: ReuseSource | null;
  /** 复用资产的复制关系：源目录文件 → 本项目目录文件。非复用为 null。 */
  copyFrom: string | null;
}

/* ---- 分镜图自动检测（快速版） ----
 * 保存状态不再靠手动标记。检测本身只是查文件是否存在（一条 shell
 * 命令批量 stat 全部待查镜、毫秒级，绝不读图看内容），慢的从来是
 * 启动助手任务（ctx.agent.spawnTask 是完整 agent 循环；特权通道
 * 写/查的是沙箱同名路径、已实测假阳性，不能用来查真实目录）。
 * 所以尽量少启动、启动了也只干一件事：
 * - 自动检测只查未保存的镜，已确认存在的默认仍在、不重查；
 *   全部已保存时直接回上次结果，根本不启动任务（秒回）。
 * - 手动「重新检测」(force) 才全量核对，文件被删能感知。
 * - 任务提示词压到最短：一条现成命令 + 立刻 confirmKeyframeCheck
 *   回写，禁止读图/逐个推理/做其他任何事。
 * 旧 keyframeDone 手动标记只在从未检测过时作临时显示。 */
async function expectedKeyframes(ctx: Ctx, projectId: number) {
  const db = ctx.db<typeof schema>();
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!project) throw new Error("项目不存在");
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(project.dataJson) as Record<string, unknown>;
    data = (parsed.factory && typeof parsed.factory === "object" ? parsed.factory : parsed) as Record<string, unknown>;
  } catch { /* empty */ }
  const shots = (Array.isArray(data.shots) ? data.shots : []) as Array<Record<string, unknown>>;
  const directory = `~/workspace/your_files/pet-factory/p${project.id}/`;
  return {
    projectTitle: project.title,
    directory,
    shots: shots.map((shot, i) => {
      const code = typeof shot.code === "string" && shot.code ? shot.code : `K${String(i + 1).padStart(2, "0")}`;
      const stem = `${code}-shot${String(i + 1).padStart(2, "0")}`;
      return { code, stem, relativePath: `keyframes/${stem}.png`, fullPath: `${directory}keyframes/${stem}.png` };
    }),
  };
}

function parsePresentCodes(json: string | undefined): string[] {
  try {
    const v = JSON.parse(json ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/* 本轮检测的合并基底：{token, base}。自动检测只查未保存的镜，
 * base=已确认存在的镜号，confirm 时与新查到的取并集；全量检测
 * base=[]、结果整体替换。token 标识本轮，旧轮次迟到回写直接忽略，
 * 防两轮检测交叉时把已保存的镜误报成未保存。 */
function parseCheckBase(json: string | undefined): { token: string; base: string[] } {
  try {
    const v = JSON.parse(json ?? "[]") as unknown;
    if (Array.isArray(v)) return { token: "", base: parsePresentCodes(json) };
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      return {
        token: typeof o.token === "string" ? o.token : "",
        base: Array.isArray(o.base) ? o.base.filter((x): x is string => typeof x === "string") : [],
      };
    }
  } catch { /* fall through */ }
  return { token: "", base: [] };
}

async function buildMaterials(ctx: Ctx, projectId: number) {
  const db = ctx.db<typeof schema>();
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!project) throw new Error("项目不存在");
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(project.dataJson) as Record<string, unknown>;
    data = (parsed.factory && typeof parsed.factory === "object" ? parsed.factory : parsed) as Record<string, unknown>;
  } catch { /* empty */ }
  const shortId = `p${project.id}`;
  const directory = `~/workspace/your_files/pet-factory/${shortId}/`;
  const assets = (Array.isArray(data.assets) ? data.assets : []) as Array<Record<string, unknown>>;
  const shots = (Array.isArray(data.shots) ? data.shots : []) as Array<Record<string, unknown>>;

  const wanted: Array<{ code: string; name: string; kind: string; note: string; imageId: number; dir: string; base: string; reusedFrom: ReuseSource | null }> = [];
  const parseReuse = (a: Record<string, unknown>): ReuseSource | null => {
    const r = a.reusedFrom;
    if (!r || typeof r !== "object") return null;
    const o = r as Record<string, unknown>;
    if (typeof o.projectId !== "number" || typeof o.sourcePath !== "string" || !o.sourcePath) return null;
    return {
      projectId: o.projectId,
      projectTitle: String(o.projectTitle ?? ""),
      code: String(o.code ?? ""),
      name: String(o.name ?? ""),
      kind: String(o.kind ?? ""),
      sourcePath: o.sourcePath,
      sourceImageId: typeof o.sourceImageId === "number" ? o.sourceImageId : 0,
    };
  };
  assets.forEach((a, i) => {
    const kind = String(a.kind ?? "");
    if (kind !== "角色" && kind !== "场景" && kind !== "道具") return;
    const code = typeof a.code === "string" && a.code ? a.code : `A${String(i + 1).padStart(2, "0")}`;
    const name = String(a.name ?? "");
    const reusedFrom = parseReuse(a);
    // 旧版正/侧/背三槽位迁移：原正面图优先成为该萌宠的三视图参考图。
    const slots = (a.slots ?? {}) as Record<string, unknown>;
    if (kind === "角色") {
      const id = typeof slots.front === "number" ? slots.front
        : typeof a.imageId === "number" ? a.imageId
        : typeof slots.side === "number" ? slots.side
        : typeof slots.back === "number" ? slots.back : null;
      if (id) wanted.push({ code, name, kind, note: "", imageId: id, dir: "assets/characters", base: `${code}-character-threeview`, reusedFrom });
    } else if (typeof a.imageId === "number") {
      const en = kind === "场景" ? "scene" : "prop";
      wanted.push({
        code, name, kind, note: "", imageId: a.imageId,
        dir: kind === "场景" ? "assets/scenes" : "assets/props",
        base: `${code}-${en}-${slugAscii(name) || en}`,
        reusedFrom,
      });
    }
  });
  const keyframeWanted: typeof wanted = [];
  shots.forEach((s, i) => {
    if (typeof s.keyframeImageId !== "number") return;
    const code = typeof s.code === "string" && s.code ? s.code : `K${String(i + 1).padStart(2, "0")}`;
    keyframeWanted.push({
      code, name: `镜${i + 1}`, kind: "分镜图", note: [s.freezeMoment ? `定格瞬间：${String(s.freezeMoment)}` : String(s.action ?? ""), s.expression ? `神态：${String(s.expression)}` : ""].filter(Boolean).join("；"),
      imageId: s.keyframeImageId, dir: "keyframes",
      base: `${code}-shot${String(i + 1).padStart(2, "0")}`,
      reusedFrom: null,
    });
  });
  if (typeof data.coverImageId === "number") {
    keyframeWanted.push({ code: "COVER", name: "封面", kind: "封面", note: "", imageId: data.coverImageId, dir: "cover", base: "cover", reusedFrom: null });
  }

  const all = [...wanted, ...keyframeWanted];
  const rows = all.length > 0
    ? await db.select().from(schema.images).where(inArray(schema.images.id, [...new Set(all.map((w) => w.imageId))]))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const toEntry = async (w: (typeof wanted)[number]): Promise<MaterialEntry | null> => {
    const row = byId.get(w.imageId);
    if (!row) return null;
    const relativePath = `${w.dir}/${w.base}.${extOf(row.mimeType)}`;
    return {
      code: w.code, name: w.name, kind: w.kind, note: w.note, imageId: w.imageId,
      relativePath, fullPath: `${directory}${relativePath}`,
      filename: row.filename, mimeType: row.mimeType, blobKey: row.blobKey,
      url: await ctx.blobs.getUrl(row.blobKey),
      dataReady: false, dataChars: 0,
      reusedFrom: w.reusedFrom,
      copyFrom: w.reusedFrom ? w.reusedFrom.sourcePath : null,
    };
  };
  const assetEntries = (await Promise.all(wanted.map(toEntry))).filter((e): e is MaterialEntry => e !== null);
  const keyframeEntries = (await Promise.all(keyframeWanted.map(toEntry))).filter((e): e is MaterialEntry => e !== null);
  // Which entries already have bytes prepared for the assistant to pull.
  const prepared = await db
    .select({
      code: schema.materialExports.code,
      complete: schema.materialExports.complete,
      chars: sql<number>`length(${schema.materialExports.dataBase64})`,
    })
    .from(schema.materialExports)
    .where(eq(schema.materialExports.projectId, projectId));
  const preparedByCode = new Map(prepared.map((p) => [p.code, p]));
  for (const e of [...assetEntries, ...keyframeEntries]) {
    const p = preparedByCode.get(e.code);
    e.dataReady = !!p && p.complete === 1;
    e.dataChars = p && p.complete === 1 ? p.chars : 0;
  }
  // 分镜图由助手直接保存到助手电脑目录，空间里通常没有图；清单按每镜列
  // 目标路径与是否已保存——以自动检测（keyframe_checks）为准，文件在
  // 才算已保存；从未检测过才用旧手动标记临时显示。
  // keyframeEntries 只含空间里确有图片的旧版分镜图/封面，供拉取落盘。
  const [kfCheck] = await db.select().from(schema.keyframeChecks)
    .where(eq(schema.keyframeChecks.projectId, projectId));
  const kfPresent = kfCheck?.checkedAt ? new Set(parsePresentCodes(kfCheck.presentJson)) : null;
  const keyframeList = shots.map((shot, i) => {
    const code = typeof shot.code === "string" && shot.code ? shot.code : `K${String(i + 1).padStart(2, "0")}`;
    const relativePath = `keyframes/${code}-shot${String(i + 1).padStart(2, "0")}.png`;
    return {
      code, name: `镜${i + 1}`, kind: "分镜图", note: [shot.freezeMoment ? `定格瞬间：${String(shot.freezeMoment)}` : String(shot.action ?? ""), shot.expression ? `神态：${String(shot.expression)}` : ""].filter(Boolean).join("；"),
      imageId: typeof shot.keyframeImageId === "number" ? shot.keyframeImageId : null,
      saved: kfPresent ? kfPresent.has(code)
        : shot.keyframeDone === true || typeof shot.keyframeImageId === "number",
      relativePath, fullPath: `${directory}${relativePath}`,
    };
  });
  const coverEntry = keyframeEntries.find((e) => e.code === "COVER");
  const groupVideos = (data.groupVideos && typeof data.groupVideos === "object"
    ? data.groupVideos : {}) as Record<string, unknown>;
  const videoList = Object.entries(groupVideos)
    .filter(([, v]) => typeof v === "number")
    .map(([g, v]) => {
      const relativePath = `videos/group${String(Number(g)).padStart(2, "0")}.mp4`;
      return { group: Number(g), imageId: v as number, saved: true, relativePath, fullPath: `${directory}${relativePath}` };
    })
    .sort((a, b) => a.group - b.group);
  const manifest = {
    project: { id: project.id, shortId, title: project.title, directory },
    generatedAt: new Date().toISOString(),
    assets: assetEntries.map(({ url: _u, blobKey: _b, ...rest }) => rest),
    keyframes: keyframeList,
    cover: coverEntry ? (({ url: _u, blobKey: _b, ...rest }) => rest)(coverEntry) : null,
    videos: videoList,
  };
  const lines = [
    `《${project.title}》素材清单`,
    `项目目录：${directory}`,
    "",
    "资产锁定图：",
    ...assetEntries.map((e) => e.reusedFrom
      ? `${e.code} [${e.kind}] ${e.name || "未命名"} → ${e.fullPath}\n    复用自《${e.reusedFrom.projectTitle}》（p${e.reusedFrom.projectId}）${e.reusedFrom.code}「${e.reusedFrom.name}」，复制：${e.reusedFrom.sourcePath} → ${e.fullPath}（独立副本，不是引用）`
      : `${e.code} [${e.kind}] ${e.name || "未命名"} → ${e.fullPath}`),
    "",
    "分镜图（助手选定后直接保存到下面路径，不上传回工作台）：",
    ...keyframeList.map((e) => `${e.code} ${e.name} → ${e.fullPath}（${e.saved ? "已保存" : "待生成"}）${e.note ? `\n    画面：${e.note}` : ""}`),
    "",
    coverEntry
      ? `COVER 封面 → ${coverEntry.fullPath}`
      : `COVER 封面 → ${directory}cover/cover.png（未选定）`,
    "",
    "每组成片视频（回传工作台后纳入整包）：",
    ...(videoList.length > 0
      ? videoList.map((v) => `第${v.group}组 → ${v.fullPath}（已回传）`)
      : ["（还没有回传的成片）"]),
  ];
  return {
    projectId: project.id,
    projectTitle: project.title,
    shortId,
    directory,
    assets: assetEntries,
    keyframes: keyframeEntries,
    manifestJson: JSON.stringify(manifest, null, 2),
    manifestText: lines.join("\n") + "\n",
  };
}

const reuseSourceOut = z.object({
  projectId: z.number(), projectTitle: z.string(), code: z.string(),
  name: z.string(), kind: z.string(), sourcePath: z.string(), sourceImageId: z.number(),
});

const materialEntryOut = z.object({
  code: z.string(), name: z.string(), kind: z.string(), note: z.string(),
  imageId: z.number(), relativePath: z.string(), fullPath: z.string(),
  filename: z.string(), mimeType: z.string().nullable(), blobKey: z.string(), url: z.string(),
  dataReady: z.boolean(), dataChars: z.number(),
  reusedFrom: reuseSourceOut.nullable(),
  copyFrom: z.string().nullable(),
});

/* ---- 逐张已存快照：资产步按钮的待存张数以此为准 ----
 * confirmSavedToDisk 回写 savedPaths 后，把对应资产当时的
 * code/路径/imageId/blobKey 快照记进 save_status.saved_json；
 * 之后换图/重新锁定/复用复制进来（imageId 变了）或改名改路径，
 * 都不再匹配快照，重新算待存。pending_json 是交给助手的那一批
 * 快照，确认时只认这一批，避免保存途中换的图被误记已存。 */
interface SavedSnapshot {
  code: string;
  relativePath: string;
  fullPath: string;
  imageId: number;
  blobKey: string;
}

const savedSnapshotOut = z.object({
  code: z.string(),
  relativePath: z.string(),
  fullPath: z.string(),
  imageId: z.number(),
  blobKey: z.string(),
});

function parseSnapshots(json: string | null | undefined): SavedSnapshot[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s): s is SavedSnapshot => {
      if (!s || typeof s !== "object") return false;
      const o = s as Record<string, unknown>;
      return typeof o.code === "string" && typeof o.relativePath === "string"
        && typeof o.fullPath === "string" && typeof o.imageId === "number";
    }).map((s) => ({ ...s, blobKey: typeof s.blobKey === "string" ? s.blobKey : "" }));
  } catch {
    return [];
  }
}

const snapshotOf = (e: MaterialEntry): SavedSnapshot => ({
  code: e.code, relativePath: e.relativePath, fullPath: e.fullPath,
  imageId: e.imageId, blobKey: e.blobKey,
});

/** 同编号新快照覆盖旧的（换图重存后只留最新一张的记录）。 */
function mergeSnapshots(existing: SavedSnapshot[], added: SavedSnapshot[]): SavedSnapshot[] {
  const byCode = new Map(existing.map((s) => [s.code, s]));
  for (const s of added) byCode.set(s.code, s);
  return [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
}

/** 路径比对归一：~/ 与 /home/<user>/ 展开写法、扩展名差异都不算换文件，
 *  只认 workspace/your_files/... 起的目录+文件名主干。 */
function pathKey(p: string): string {
  const idx = p.indexOf("workspace/your_files/");
  const tail = idx >= 0 ? p.slice(idx) : p.replace(/^~\//, "");
  return tail.replace(/\.[A-Za-z0-9]+$/, "");
}

export const Actions = {
  getState: defineAction({
    description: "读取项目与图片。图片库只展示已锁定的资产图，由客户端按项目资产筛选。",
    request: z.object({}),
    response: z.object({
      images: z.array(imageOut),
      projects: z.array(
        z.object({
          id: z.number(),
          title: z.string(),
          template: z.string(),
          status: z.string(),
          dataJson: z.string(),
          updatedAt: z.string(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const imageRows = await db
        .select()
        .from(schema.images)
        .orderBy(desc(schema.images.id))
        .limit(400);
      const projectRows = await db
        .select()
        .from(schema.projects)
        .orderBy(desc(schema.projects.updatedAt))
        .limit(100);
      // 只给各项目已锁定的资产图算内容指纹（宇宙库去重兜底），
      // 候选/历史图不算，避免每次读状态都逐张 head 全部图片。
      const lockedImageIds = new Set<number>();
      for (const row of projectRows) {
        try {
          const data = JSON.parse(row.dataJson) as { assets?: Array<{ imageId?: unknown }> };
          for (const a of data.assets ?? []) {
            if (typeof a.imageId === "number") lockedImageIds.add(a.imageId);
          }
        } catch { /* 单个项目数据坏了不挡整体读取 */ }
      }
      const images = await Promise.all(
        imageRows.map((r) => toImageOut(ctx, r, lockedImageIds.has(r.id))),
      );
      return {
        projects: projectRows.map((r) => ({
          id: r.id,
          title: r.title,
          template: r.template,
          status: r.status,
          dataJson: r.dataJson,
          updatedAt: r.updatedAt.toISOString(),
        })),
        images,
      };
    },
  }),

  uploadReference: defineAction({
    description: "上传一张参考图并保存（锁定为资产后才进图片库）。",
    request: z.object({
      dataBase64: z.string().min(1).max(16_000_000),
      mimeType: z.string().max(60),
      filename: z.string().min(1).max(300),
      width: z.number().int().positive().max(20000),
      height: z.number().int().positive().max(20000),
      refType: z.string().max(40),
      note: z.string().max(2000),
    }),
    response: z.object({ image: imageOut }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const blobKey = `reference/${crypto.randomUUID()}`;
      await ctx.blobs.put(blobKey, base64ToBytes(args.dataBase64), {
        contentType: args.mimeType || "image/jpeg",
      });
      const [row] = await db
        .insert(schema.images)
        .values({
          kind: "reference",
          blobKey,
          filename: args.filename,
          mimeType: args.mimeType || "image/jpeg",
          width: args.width,
          height: args.height,
          refType: args.refType,
          note: args.note,
        })
        .returning();
      if (!row) throw new Error("参考图保存失败");
      ctx.invalidateQueries();
      return { image: await toImageOut(ctx, row, true) };
    },
  }),

  uploadVideo: defineAction({
    description: "把在聊天里生成好的成片视频上传回填归档（上限约45MB）。",
    request: z.object({
      dataBase64: z.string().min(1).max(64_000_000),
      mimeType: z.string().max(60),
      filename: z.string().min(1).max(300),
      note: z.string().max(500),
    }),
    response: z.object({ image: imageOut }),
    async handler(ctx, args) {
      if (!args.mimeType.startsWith("video/")) throw new Error("只能上传视频文件");
      const db = ctx.db<typeof schema>();
      const blobKey = `video/${crypto.randomUUID()}`;
      await ctx.blobs.put(blobKey, base64ToBytes(args.dataBase64), {
        contentType: args.mimeType,
      });
      const [row] = await db
        .insert(schema.images)
        .values({
          kind: "video",
          blobKey,
          filename: args.filename,
          mimeType: args.mimeType,
          note: args.note,
        })
        .returning();
      if (!row) throw new Error("成片保存失败");
      ctx.invalidateQueries();
      return { image: await toImageOut(ctx, row) };
    },
  }),

  updateReferenceMeta: defineAction({
    description: "更新参考图的参考类型与备注。",
    request: z.object({
      imageId: z.number().int().positive(),
      refType: z.string().max(40),
      note: z.string().max(2000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.images)
        .set({ refType: args.refType, note: args.note })
        .where(eq(schema.images.id, args.imageId));
      return { ok: true };
    },
  }),

  describeReference: defineAction({
    description: "自动识图：把参考图转成文字描述并缓存，仅在生成带不了参考像素时兜底带入（有参考图时提示词不复述描述）。",
    request: z.object({
      imageId: z.number().int().positive(),
      dataBase64: z.string().min(1).max(16_000_000),
      mimeType: z.string().max(60),
      refType: z.string().max(40),
    }),
    response: z.object({ description: z.string() }),
    async handler(ctx, args) {
      if (args.mimeType !== "image/jpeg" && args.mimeType !== "image/png") {
        throw new Error("识图只支持 JPG/PNG 图片");
      }
      const focus =
        args.refType.includes("角色")
          ? "注意：这是一张三视图合图，同一只萌宠的正面、侧面、背面多个角度画在同一张图里，是同一只、不要当成多只。综合所有角度逐项写清这一只萌宠的：物种/品种/年龄感/体型、毛色花纹与分布（结合正/侧/背确认花纹在全身的位置）、眼睛颜色的准确色调与瞳孔图案、耳朵尾巴爪子的形状颜色、标志性毛发或斑纹位置、身上佩戴的衣物配饰的款式颜色、其他可识别特征。颜色写准确色调词，不要把浅色写深、不要把一种颜色写成另一种，并注明 do not change these colors"
          : args.refType === "场景参考"
            ? "逐项写清：地点、空间布局、家具与关键物件的位置、地面材质、真实生活杂物与使用痕迹、现有光源的方向与色温、氛围；这是真实生活空间的手机照片，不要写成室内设计效果图"
            : "逐项写清：道具的形状、颜色、真实材质纹理与磨损痕迹、尺度感；这是真实物品的手机照片，不要写画风/线条/插画式描述";
      const result = await ctx.inference.complete(
        `这是一张生图参考图（${args.refType || "参考"}），后续生成必须严格照它复刻、不得擅自改动任何特征。请用英文写一段可直接拼进生图提示词的锁定描述，${focus}。颜色必须写准确色调词，不要把浅色写深、不要擅自改变任何颜色。只写画面内容本身，不要评价，不要提及「参考图」三个字。控制在 140 个英文词以内。`,
        {
          schema: z.object({ description: z.string() }),
          images: [
            {
              dataBase64: args.dataBase64,
              mimeType: args.mimeType,
              filename: "reference.jpg",
            },
          ],
          timeout_secs: 90,
        },
      );
      const description = result.description.trim();
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.images)
        .set({ description })
        .where(eq(schema.images.id, args.imageId));
      ctx.invalidateQueries();
      return { description };
    },
  }),

  runGenerate: defineAction({
    description: "真实生成两张候选图（部分成功保留成功图）。这是资产锁定步生图，风格是明亮奶油风家居杂志/样板间质感（米白奶油色墙面、浅木地板家具、米白布艺配芥末黄点缀、黄麻地毯、白纱帘、阳光斜洒、细木框抽象画、角落绿植，色彩清爽低饱和、家具崭新无磨损无杂物；场景尤其如此，角色/道具同样明亮干净精致；不追求手机随手拍的真实杂乱，真实手机拍摄只保留在分镜图/封面/视频成片），负向词含3D渲染/CGI/动画/卡通/插画/塑料感/玩偶感/杂物/磨损/破旧/AI感/漂浮/畸形爪子。资产图（角色三视图干净精致设定图/空场景干净整洁的场景设定图/道具干净的产品图，干净分离不变）必须带 storyContext（剧本+主题/对白表/账本上下文）判断形态与真实尺度，画面干净分离；用户增强提示词经 aiStage kind=enhance 融合后拼进 prompt 且不破坏干净分离；formatProfile 分流资产风格：classic 奶油样板间、dialogue-drama 真实地点磨损、solo-life 中性干净明亮（奶油只限家里，超市街道餐馆按场所本身）。分镜图与封面不在空间生成，走旁聊提示词交接真参考锁定资产文件。",
    request: generateInput,
    response: z.object({
      slots: z.array(slotOut),
      mode: z.string(),
      promptPreview: z.string(),
    }),
    async handler(ctx, args) {
      const count = Math.min(4, Math.max(1, args.count ?? 2));
      const settled = await Promise.allSettled(
        Array.from({ length: count }, (_, v) => generateOne(ctx, args, v)),
      );
      const slots = settled.map((s) =>
        s.status === "fulfilled"
          ? { ok: true, image: s.value, error: null }
          : {
              ok: false,
              image: null,
              error: s.reason instanceof Error ? s.reason.message : String(s.reason),
            },
      );
      ctx.invalidateQueries();
      return {
        slots,
        mode: "native",
        promptPreview: assemblePrompt(args, 0),
      };
    },
  }),

  retrySlot: defineAction({
    description: "单独重试生成两张候选中的某一版。",
    request: generateInput.extend({ variation: z.number().int().min(0).max(3) }),
    response: z.object({ slot: slotOut }),
    async handler(ctx, args) {
      const { variation, ...input } = args;
      try {
        const image = await generateOne(ctx, input, variation);
        ctx.invalidateQueries();
        return { slot: { ok: true, image, error: null } };
      } catch (e) {
        return {
          slot: {
            ok: false,
            image: null,
            error: e instanceof Error ? e.message : String(e),
          },
        };
      }
    },
  }),

  createProject: defineAction({
    description: "新建一个流水线项目（按条/集存档，含当前步骤）。",
    request: z.object({
      title: z.string().trim().min(1).max(120),
      template: z.string().max(80),
      status: z.string().max(40),
      dataJson: z.string().max(500_000),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // First-open race (two views at once) must not create duplicate projects.
      const recent = await db.select().from(schema.projects).orderBy(desc(schema.projects.id)).limit(5);
      const dupe = recent.find(
        (r) => r.title === args.title && r.template === args.template && Date.now() - r.createdAt.getTime() < 15_000,
      );
      if (dupe) return { id: dupe.id };
      const [row] = await db
        .insert(schema.projects)
        .values({ title: args.title, template: args.template, status: args.status, dataJson: args.dataJson })
        .returning();
      if (!row) throw new Error("新建项目失败");
      ctx.invalidateQueries();
      return { id: row.id };
    },
  }),

  saveProject: defineAction({
    description: "保存流水线项目的全部步骤数据、标题与状态。",
    request: z.object({
      id: z.number().int().positive(),
      title: z.string().trim().min(1).max(120),
      status: z.string().max(40),
      dataJson: z.string().max(500_000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.projects)
        .set({ title: args.title, status: args.status, dataJson: args.dataJson, updatedAt: new Date() })
        .where(eq(schema.projects.id, args.id));
      return { ok: true };
    },
  }),

  deleteProject: defineAction({
    description: "二次确认后删除一个流水线项目：项目数据、空间内该项目独占的图片/视频素材与素材准备数据一并删除，并启动助手任务递归删除助手电脑素材目录 ~/workspace/your_files/pet-factory/p<项目ID>/ 的全部文件，助手删完校验后用 confirmProjectDeleted 回写（界面轮询 getSaveStatus，status=deleted 才算目录删完）。confirmed 必须为 true（界面二次确认后才传）。",
    request: z.object({
      id: z.number().int().positive(),
      confirmed: z.literal(true),
    }),
    response: z.object({
      ok: z.boolean(),
      directory: z.string(),
      deletedImages: z.number(),
      keptSharedImages: z.number(),
      detail: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, args.id));
      if (!project) throw new Error("项目不存在（可能已删除）");
      const directory = `~/workspace/your_files/pet-factory/p${args.id}/`;
      const setStatus = async (status: string, detail: string) => {
        const values = { projectId: args.id, status, detail, updatedAt: new Date() };
        await db.insert(schema.saveStatus).values(values)
          .onConflictDoUpdate({ target: schema.saveStatus.projectId, set: values });
      };
      // 空间服务端的文件系统是沙箱，删不到助手电脑的真实目录（与落盘同理），
      // 递归删除必须由助手任务在真实磁盘上执行。先启动助手任务、启动成功
      // 才删空间内数据：启动失败就什么都不删，用户可再点一次重试，不留孤儿目录。
      // 状态先写 deleting，助手删完回写 deleted，避免回写被这里覆盖。
      await setStatus("deleting", `助手正在递归删除素材目录 ${directory}`);
      const message = `用户已在萌宠流水线空间里二次确认删除项目《${project.title}》（projectId=${args.id}）。请递归删除该项目在助手电脑上的整个素材目录，空间服务端删不到真实磁盘，必须由你执行。

要删除的目录（只删这一个，不许动其他任何目录和文件）：${directory}
里面可能有 assets/characters、assets/scenes、assets/props、keyframes、videos 等子目录与 manifest.json、素材清单.txt、分镜图、成片等全部文件，全部递归删除，连目录本身一起删掉。

步骤：
1. 先核对路径：把 ~ 展开为你的 home 目录，确认目标正是 ~/workspace/your_files/pet-factory/p${args.id} 这一个目录（项目 ID 对得上）。如果 p${args.id} 是符号链接，只删链接本身、不要跟随链接删它指向的位置。
2. 目录存在就先数一下里面共有多少个文件，然后递归删除整个目录（rm -rf 该目录）；目录不存在就不用删。
3. 校验：确认该目录已经不存在。
4. 调用空间 ${ctx.slug} 的 confirmProjectDeleted 回写 {projectId:${args.id}, ok:true, detail:"已递归删除素材目录 ${directory}（共 N 个文件）"}；目录原本不存在则 detail 写「素材目录原本不存在，无需删除」；任一步失败则 ok:false 并在 detail 写清原因，不要谎报成功。
只做删除与校验，不要动 pet-factory 下其他 p<项目ID> 目录，不要改空间里的其他项目。`;
      const result = await ctx.agent.spawnTask(message, {
        expectsAction: "confirmProjectDeleted",
        dedupeKey: `pet-factory-delete-p${args.id}`,
      });
      if (!result.ok) {
        await setStatus("delete-failed", `助手删除任务启动失败，项目未删除：${result.error}`);
        throw new Error(`助手任务没启动起来，项目还没删：${result.error}。再点一次删除试试`);
      }
      // 空间内清理：该项目独占的图片/视频（锁定图、候选、封面、成片）连
      // blob 一起删；被其他项目也引用的（导入 JSON 复制过来的）保留。
      const mine = collectImageIds(project.dataJson);
      const others = await db.select().from(schema.projects);
      const shared = new Set<number>();
      for (const other of others) {
        if (other.id === args.id) continue;
        for (const id of collectImageIds(other.dataJson)) shared.add(id);
      }
      const exclusive = [...mine].filter((id) => !shared.has(id));
      const keptSharedImages = mine.size - exclusive.length;
      let deletedImages = 0;
      if (exclusive.length > 0) {
        const rows = await db.select().from(schema.images)
          .where(inArray(schema.images.id, exclusive));
        for (const row of rows) {
          try { await ctx.blobs.delete(row.blobKey); } catch { /* blob 已不在也算删掉 */ }
        }
        await db.delete(schema.images).where(inArray(schema.images.id, exclusive));
        deletedImages = rows.length;
      }
      await db.delete(schema.materialExports)
        .where(eq(schema.materialExports.projectId, args.id));
      await db.delete(schema.keyframeChecks)
        .where(eq(schema.keyframeChecks.projectId, args.id));
      await db.delete(schema.projects).where(eq(schema.projects.id, args.id));
      ctx.invalidateQueries();
      return {
        ok: true,
        directory,
        deletedImages,
        keptSharedImages,
        detail: `项目已删除，空间内素材删了 ${deletedImages} 张${keptSharedImages > 0 ? `，${keptSharedImages} 张被其他项目共用已保留` : ""}；助手正在递归删除素材目录 ${directory}`,
      };
    },
  }),

  confirmProjectDeleted: defineAction({
    description: "助手递归删除某项目素材目录 ~/workspace/your_files/pet-factory/p<项目ID>/ 并校验目录不存在后回写结果（ok 与说明），界面据此提示目录是否真的删完。",
    request: z.object({
      projectId: z.number().int().positive(),
      ok: z.boolean(),
      detail: z.string().max(2000),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const values = {
        projectId: args.projectId,
        status: args.ok ? "deleted" : "delete-failed",
        detail: args.detail || (args.ok ? "素材目录已递归删除" : "素材目录删除失败"),
        updatedAt: new Date(),
      };
      await db.insert(schema.saveStatus).values(values)
        .onConflictDoUpdate({ target: schema.saveStatus.projectId, set: values });
      // 不 invalidateQueries：界面自己轮询 getSaveStatus 更新状态。
      // 无差别失效会让客户端重拉整份 state（全部项目+图片），手机上
      // 看起来像整页刷新重进，还会和进第6步自动检测形成循环。
      return { ok: true };
    },
  }),

  aiStage: defineAction({
    description: "用服务端文本模型生成某一步（选题角度/剧本/资产提取（只分析名词实体）/按剧本拆分镜（每镜含定格瞬间）/单场/单镜/重写运镜/一键补神态+定格瞬间/发布包/资产增强提示词融合），结果由用户确认后才应用。剧本与分镜按业界最佳实践（v1.4.0）：剧本一段话内部按钩子0-3秒→铺垫→2-3个递进升级→高潮兑现→循环/互动结尾骨架写，钩子类型库（结果前置/矛盾反差/未完成动作/具体数字/视觉异常/直视镜头）、禁打招呼铺垫、静音可读、一个核心冲突、承诺与兑现对等、选题一句话承诺+兑现、抽象词禁令、剧本自检；分镜每镜四要素（景别机位/主体动作进行时/有动机运镜/时长转场）+神态定格后期字幕稿后期声音稿，生成视频无声无字幕（不要任何角色声音和画面文字，声音字幕后期手动配，唱歌说话只保留张嘴口型表演），叙事点密度（12-15秒4-5个、25-35秒7-9个、45-60秒10-14个，叙事点≠切镜数与长镜调和）、每镜新信息、景别变化曲线、切镜点在动作中、竖屏主体占比与字幕安全区、分镜自检。成片画面（分镜/分镜图/封面/视频）统一真实手机拍摄（真实世界实拍、现有光源、真实毛发材质、手持动态），剧本与分镜不写动画/CG/影棚类风格说法，视频步自检拦截（只查成片画面）；资产锁定图是参考素材，按明亮奶油风家居杂志/样板间质感生成（米白奶油色、浅木、芥末黄小点缀、阳光斜洒、色彩清爽低饱和、崭新无磨损无杂物，场景尤其如此、角色/道具同样明亮干净精致），资产增强融合也按这个基调。三档（formatProfile）：classic 经典档不变；dialogue-drama 职业对白短剧（真实地点/对白冲突/伏笔回收）；solo-life 单人生活档 v1.6.0/v1.6.1（16:9约90秒、无固定骨架的15种结构引擎库、每集先定主+副引擎、灵感卡带引擎标签同批不重复、历史引擎避重、重新生成默认换引擎、碎碎念+画外音对白表 reaction 可空、精致生活实拍、表情大半1–2档、穿搭连续性、主镜5–8秒+插入反应2–3秒、纯插入镜不带角色、资产按场景类型奶油只限家里）。流水线顺序（共8步，v1.8.0 删除成片想象步）：选萌宠→说主题→剧本→资产锁定（依据剧本+主题/对白表/账本提取名词实体资产）→分镜拆解（按剧本+对白表/账本/已锁定资产名拆）→分镜图→生成视频→发布包。资产只分析名词实体：角色/场景地点/道具物件，方位词组（窗边/桌边/沙发旁）与动作、情绪、天气、氛围一律不建卡，提取提示词规则+确定性过滤双层把关，手动卡不受限、已有卡不自动删。旧项目已有 vision 数据保留在 JSON 里不展示不使用，旧步号映射到新8步。长片分镜防超时（v1.8.1）：60秒以上分镜服务端按约30秒一段分段并行拆再拼接（按对白表顺序均分、单段失败重试一次），每个任务只产出它需要的字段，分镜类只带分镜专用精简规则、每镜字段限长，运镜/补神态只回需要的字段不抄回整表。AI生成实时输出（v1.9.0）：可选 part 分段参数让客户端拆段调用逐段显示（选题两批/剧本两段/资产按类别/分镜按段/运镜神态按镜批/发布包两段），不传 part 行为不变，底层无逐字流式不做假进度。",
    request: z.object({
      kind: z.enum(["topic", "script", "scene", "storyboard", "shot", "camera", "expression", "publish", "extract", "enhance"]),
      template: z.string().max(80),
      brief: z.string().max(4000),
      context: z.string().max(14000),
      formatProfile: z.enum(["classic", "dialogue-drama", "solo-life"]).optional(),
      aspectRatio: z.enum(["9:16", "16:9"]).optional(),
      targetDuration: z.number().int().min(10).max(300).optional(),
      // 单人生活档结构引擎（v1.6.1）：已定/抽定的主副引擎、是否锁定、
      // 是否重新生成、其他项目最近已用引擎（避重，没有历史传空）。
      soloEnginePrimary: z.string().max(40).optional(),
      soloEngineSecondary: z.string().max(40).optional(),
      soloEngineLocked: z.boolean().optional(),
      soloRegenerate: z.boolean().optional(),
      avoidEngines: z.array(z.string().max(40)).max(15).optional(),
      // 分段生成（v1.9.0 实时输出）：客户端把一次生成拆成几段并行/
      // 顺序调用，每段一回来就先显示，不等全部拼完。index 从 0 起，
      // count 是总段数；from/to 是运镜/补神态的镜号范围（1 起、含两端）。
      // 不传 part 时行为与旧版一致（整任务一次生成）。
      part: z.object({
        index: z.number().int().min(0).max(7),
        count: z.number().int().min(1).max(8),
        from: z.number().int().min(1).max(60).optional(),
        to: z.number().int().min(1).max(60).optional(),
      }).optional(),
    }),
    response: z.object({
      options: z.array(z.object({ topic: z.string(), hook: z.string(), script: z.string(), soloEngine: z.string(), soloEngineSecondary: z.string() })),
      soloPrimaryEngine: z.string(),
      soloSecondaryEngine: z.string(),
      script: z.string(),
      scenes: z.array(
        z.object({
          title: z.string(),
          action: z.string(),
          dialogue: z.string(),
          emotion: z.string(),
        }),
      ),
      entities: z.array(
        z.object({
          category: z.string(),
          name: z.string(),
          lockNote: z.string(),
        }),
      ),
      dialogueLines: z.array(aiDialogueLine),
      setupPayoffs: z.array(aiSetupPayoff),
      shots: z.array(aiShot),
      title: z.string(),
      body: z.string(),
      tags: z.string(),
      pinned: z.string(),
      coverText: z.string(),
    }),
    async handler(ctx, args) {
      const drama = args.formatProfile === "dialogue-drama";
      const solo = args.formatProfile === "solo-life";
      const aspect = args.aspectRatio ?? (drama || solo ? "16:9" : "9:16");
      const target = args.targetDuration ?? (drama || solo ? 90 : 30);
      // v1.8.1 起每个任务只要求它真正产出的字段（见下方按任务精简
      // 输出结构），不再让模型把无关字段逐个填空。
      const empty = "只填本任务要求的字段。";
      const task =
        args.kind === "topic"
          ? `生成 4 个不同的选题角度，每个填 options 一项：topic 选题、hook 开头钩子（前3秒抓人，从钩子类型库选：结果前置/矛盾反差/未完成动作/具体数字/视觉异常/直视镜头，写成具体画面、禁止打招呼式铺垫）、script 一句话剧情梗概（只是方向，不是剧本；一句话说清「承诺+兑现」，陌生人听一遍能复述，一条只讲一个核心冲突/反转）。萌宠就是一个小小的人，按完整人类生活、职业、社交和情感想角度，角度要彼此明显不同，以内容质量和看点为先。\n${SCRIPT_GUIDE}${empty}`
          : args.kind === "script"
            ? `写剧本：就是一段话，讲清楚这个故事就行。基于主题与选定选题方向创作；萌宠形象以参考图为准，故事里只写名字、性格和动作，不要描写毛色、眼色、配饰等外形（有参考图，文字复述是冗余）。
script 填一段完整的故事，约150-300字，一段话写完（不要分段、不要标题、不要列表）：起因、经过、转折或笑点、结尾都讲清楚，让人读完就知道这条视频演什么；萌宠的性格和情绪变化在故事里自然带出来。开头第一句就要有画面感和钩子，能勾住人看下去。
不要写场次、时间段、镜头景别运镜、字幕文案、叫声提示这些详细字段——那些是下一步分镜拆解的事，这一步只讲故事。例外：上下文内容方向是唱歌对口型/开口说话吐槽时，故事里要把关键歌词/台词写出来（唱什么、说什么、情绪怎么变），这是这个方向的灵魂。唱歌方向按主题里定的那首歌写（歌名歌手不要换、不要编造榜单名次），写清唱哪一段、为什么这首歌适合它唱；吐槽方向对象任意——时事热点、事物现象、生活里的一切都可以吐槽，不限定主人（也尽量别写主人）。即使上下文里有旧版的详细剧本，也不要照它的格式写，只写一段话故事。
故事要能拍成 9:16 竖屏萌宠短视频：萌宠就是一个小小的人，人会做什么、能做什么它就能做什么，职业、社交、情绪、表情和动作都按完整人类生活写，正常该是什么就是什么；多只萌宠时写清谁在做什么、不混淆。\n${SCRIPT_GUIDE}\n${empty}`
              : args.kind === "scene"
              ? `只重写用户指定的这一场，scenes 只填一场（title/action/dialogue/emotion），与前后场衔接。${empty}`
              : args.kind === "storyboard"
                ? `按剧本拆分镜表（依据剧本+对白表/账本/已锁定资产名）：shots 填分镜表，严格照剧本的故事顺序与画面拆：每镜对应剧本的一段情节，时长与剧本节奏对齐，切镜点、表演、运镜、字幕声音落点都照剧本与对白表，场景名沿用已锁定资产名，不许另编一套。剧本只是一段完整故事，不要漏掉关键情节，也不要加故事里没有的戏。镜数由内容决定、宁少勿碎：能一镜走完的不要切，能10秒讲完的不要拆成三镜。shotSize 只写景别、机位角度和起始构图，camera 按下面运镜方法逐镜设计（长镜运镜要撑满整镜、写清运动弧线和落点；一镜到底写清整段镜头路径），continuity 写清这一镜怎么接到下一镜：同一串动作顺着运镜走完就不切，真要切就在动作完成/视线移动/声音衔接的自然点切，并写清前后姿势、位置、道具、光线如何接上。action 写这一镜内的连续动作串（按先后顺序，如「走过去→停下闻碗→抬头看镜头→坐下」），不要复述萌宠外形毛色配饰，也不要堆抽象情绪词。freezeMoment 写定格瞬间（重要）：这一镜最有代表性的静图瞬间，一句话写清主体姿势+位置+正在做的那一下（如「小猫坐在考场门口台阶上，抬起一只爪子正要推开玻璃门，书包滑到肩膀一侧」）。分镜图只画这一个瞬间，所以必须只落在一个场景、一组姿势里：一镜跨两个场景时选最有代表性的那个场景定格，不要把两个场景写进同一句；不要写动作链、不要箭头串多个动作；神态与定格瞬间必须一致——定格那一刻有表情就写具体表情、没表情就写无表情，禁止神态写无表情而定格瞬间里又有明显表情（或反过来）。expression 按下面神态方法写：像给真人演员写表演，逐镜按剧情写情绪、强度、具体面部/身体动作和变化，该夸张就夸张、该平静就平静。scene 写所用场景名称，subtitle 写后期字幕稿短句（每句不超过12字；长镜可以一句对应其中一个落点，没有合适字幕填空；只是后期手动加的字幕稿，生成画面不上字幕），meow 写后期声音稿：默认写用户后期手动配的声音（如「后期手动配：萌宠叫一声/环境声/音乐」，没有填空），生成视频本身无声；上下文内容方向是唱歌对口型/开口说话吐槽时，meow 写「后期手动配演唱/说话：<这一镜的歌词/台词>」，subtitle 写同一句歌词/台词，action 只写嘴巴按节奏开合的口型表演并明说不出声（不写唱出声/开口说话出声、不写台词引号），expression 与歌词/台词情绪对齐（嘴型开合、眉眼、表情和肢体动作随句意演到位，该夸张就夸张）。每镜字段写精炼、信息密度不降但不啰嗦（长片镜数多，字段写太长会生成超时）：action 不超过70字、expression 不超过60字、camera 不超过60字、freezeMoment 不超过45字、continuity 不超过45字、continuityState 不超过50字、meow 不超过35字、shotSize 不超过30字；不要复述规则、不要重复同一信息。
${STORYBOARD_GUIDE}${drama || solo ? "" : `\n${SHOT_TIMING_GUIDE}`}
${EXPRESSION_GUIDE}
${CAMERA_GUIDE}${drama || solo ? "" : `\n${REAL_PHONE_GUIDE}`}
${empty}`
                : args.kind === "shot"
                  ? `只重写用户指定的这一镜，shots 只填一镜，字段同分镜表（shotSize 只写景别/机位/起始构图，camera 按运镜方法写，expression 按神态方法写清情绪强度与具体面部/身体动作，freezeMoment 写定格瞬间一句话只落一个场景），与前后镜衔接（能一镜走完不切、真要切就在自然点切，衔接写法同分镜表；神态与前后镜衔接，按剧情演）。
${STORYBOARD_GUIDE}
${EXPRESSION_GUIDE}
${CAMERA_GUIDE}
${REAL_PHONE_GUIDE}
${empty}`
                  : args.kind === "camera"
                  ? `只重写已有分镜的运镜，不改剧情：shots 必须与上下文现有分镜同数量、同顺序逐镜对应，每镜只认真写 shotSize（景别+机位角度+起始构图）和 camera（按下面运镜方法，结合这一镜的动作、场景、字幕情绪、时长和前后镜选运镜）；每镜只填 shotSize 和 camera 两个字段（其余字段不用返回、服务端不会动它们），不要增删镜、不要改动作。景别配合表演：动作和空间重要就中景/全景看清身体动作，表情和表演重要就近景或面部特写看清脸、camera 落点停在脸上，按内容选、不按强度设门槛。长镜运镜设计成撑满整镜的完整运动弧线。旧版 shotSize 里混着的简写运镜（如「手机跟拍，推近」）要拆开：景别机位留 shotSize，运镜按方法重写进 camera 并写具体。通盘看一组：相邻镜运镜不重复、景别有收有放、表情重要的镜近景或面部特写、急推/甩镜整组最多一次。
${CAMERA_GUIDE}
${REAL_PHONE_GUIDE}
${empty}`
                  : args.kind === "expression"
                  ? `只为已有分镜补/重写神态和定格瞬间，不改剧情：shots 必须与上下文现有分镜同数量、同顺序逐镜对应。每镜按下面神态方法写 expression：萌宠就是一个小小的人，像给真人演员写表演一样逐镜按剧情写（情绪+强度+具体面部动作+身体语言+变化触发点），该开心大笑、震惊、落泪、生气就照实写，该平静就写平静，不预设大多数镜无表情、不限制强表情次数和强度。结合这一镜的动作、字幕、声音、剧本和前后镜判断情绪怎么走，抽象词落成具体动作。同时每镜写 freezeMoment 定格瞬间：freezeMoment 写定格瞬间（重要）：这一镜最有代表性的静图瞬间，一句话写清主体姿势+位置+正在做的那一下（如「小猫坐在考场门口台阶上，抬起一只爪子正要推开玻璃门，书包滑到肩膀一侧」）。分镜图只画这一个瞬间，所以必须只落在一个场景、一组姿势里：一镜跨两个场景时选最有代表性的那个场景定格，不要把两个场景写进同一句；不要写动作链、不要箭头串多个动作；神态与定格瞬间必须一致——定格那一刻有表情就写具体表情、没表情就写无表情，禁止神态写无表情而定格瞬间里又有明显表情（或反过来）。已有定格瞬间且与动作神态一致的原样抄回，缺的或跨两场景的重新定。神态与无表情标记矛盾时以定格瞬间那一刻的状态为准修正 expression（定格有表情就写具体表情、没表情就写无表情自然状态，不要两边打架）。shotSize 只在表情表演重要、需要看清脸时改成近景或面部特写，其余镜原样填回；每镜只填 expression、freezeMoment、shotSize 三个字段（其余字段不用返回、服务端不会动它们），不要增删镜、不要改动作和运镜。
${EXPRESSION_GUIDE}
${empty}`
                  : args.kind === "enhance"
                  ? `资产增强提示词融合：用户对这项资产的 AI 生成图不满意，写了附加要求（在用户要求里）。把用户的话增强融合成一段英文生图提示词片段，填进 script 字段（只填这一段英文，不要解释、不要标题）。要求：①把用户意图展开成具体可画的视觉细节——颜色、材质、光线、构图、氛围、要改掉什么、要加上什么，写得比用户原话更明确、更可执行；②结合上下文里这项资产的类型/名称/剧本/对白表/账本，让增强与剧情一致；③绝不破坏干净分离：场景资产仍是空场景（严禁出现猫/任何动物/人物，用户说加猫也要改写成场景本身的变化）、角色仍是同一只萌宠三视图合图（已有参考图时不改毛色眼色配饰等身份，除非用户明确说改外形）、道具仍是单个道具干净背景；场景和道具按完整人类生活的真实场所与物件写，不缩成宠物用品或迷你版；④用户要求与剧情冲突时以用户要求为准（这是他的修正），但身份锁定、干净分离与资产干净风格不让步：增强片段必须保持明亮奶油风家居杂志/样板间质感（米白奶油色、浅木、芥末黄小点缀、阳光斜洒、色彩清爽低饱和、崭新无磨损无杂物，不加环境杂物/生活痕迹/磨损破旧感；用户明确要求做旧/破旧状态时才按他的来），用户要求动画/卡通/CGI/塑料玩偶感时改写成最接近的干净写实版本，不要把这类词写进片段。${empty}`
                  : args.kind === "extract"
                  ? `结合剧本（+主题/对白表/账本）提取资产清单填 entities（资产锁定在分镜拆解之前，这一步不依赖分镜）。\n${ASSET_NOUN_GUIDE}\ncategory 只能是 角色/场景/道具 之一。name 必须把这项资产在剧情里的真实形态写清楚、不许含糊：场景名用剧本里的叫法（后续分镜 scene 字段会沿用这个名字）；道具按剧情里的真实身份和尺度命名——萌宠过的是完整人类生活，它要坐/等/上的校车就叫「黄色校车（真车）」，不要只叫「汽车」，也不要写成宠物玩具或迷你版；剧本明确写了玩具/模型/微缩的才叫「玩具校车模型」这类名字；食物、家具、工具同理，写清是什么、什么状态（如「温羊奶拌鸡肉碎」）。角色只写名字，不要描写外形毛色配饰（形象以三视图参考图为准）；角色名照本项目已选定萌宠/剧本里的称呼，剧本里只有泛称就写泛称（如「小猫」），不要从别处借名字、不要编造名字。资产卡没有描述字段，不要输出任何锁定特征/外形描述——生图时会把剧本和分镜上下文直接带给生图 AI 判断样子。只提取剧本/对白表/账本里真实出现的名词实体，不要编造。上下文里已经列出的资产不要重复提取——名称相近、指同一角色/场景/道具的也算已有（已有「校车」就不要再提取「黄色校车（真车）」），不要换个名字再提取一遍；只提取还没有建卡的，全部已有时 entities 填空数组。${empty}`
                  : `生成抖音发布包：title 标题（一句话带萌宠和本条看点+钩子）、body 正文（1-2句）、tags 为5-8个标签（空格分隔、带#，含萌宠相关标签）、pinned 置顶评论（抛互动问题）、coverText 封面大字（短，悬念标题：只给一半信息、逼人点进来，配故事里情绪最强的一帧做封面；不要把兑现/结局写在封面上剧透）。title 同理带钩子悬念但不剧透兑现，pinned 置顶评论抛能站队的具体互动问题（与剧本互动结尾呼应，没有就新抛一个）。萌宠就是一个小小的人，文案按它的完整人类生活和情绪写，看点正常放大，不把它写成被饲养的宠物。${empty}`;
      const soloEngineNote = (() => {
        if (!solo) return "";
        const prim = soloEngineOf(args.soloEnginePrimary ?? "");
        const sec = soloEngineOf(args.soloEngineSecondary ?? "");
        // 分镜类任务不产出引擎字段：只告诉它本集引擎与节奏，不带
        // 引擎库全文和填回要求（v1.8.1 防生成超时）。
        if (args.kind !== "script" && args.kind !== "topic") {
          return prim
            ? `\n本集结构引擎：主引擎「${prim.name}」（节奏：${prim.rhythm}）${sec && sec.id !== prim.id ? `，副引擎「${sec.name}」只做点缀` : ""}。节奏服从这个引擎，不要换引擎、不要套其他引擎的固定链。`
            : "";
        }
        const avoid = (args.avoidEngines ?? []).filter((id) => soloEngineOf(id));
        const lines: string[] = [];
        if (prim) lines.push(`本集已定结构引擎：主引擎「${prim.name}」（id=${prim.id}；适用：${prim.fit}；节奏：${prim.rhythm}）${sec && sec.id !== prim.id ? `，副引擎「${sec.name}」（id=${sec.id}）只做点缀不抢主线` : "，无副引擎"}。严格按这个引擎写，soloPrimaryEngine 填「${prim.id}」、soloSecondaryEngine 填「${sec && sec.id !== prim.id ? sec.id : ""}」，不要换引擎、不要套其他引擎的固定链。`);
        else lines.push("本集引擎未定：先按主题从引擎库选1个最贴合的主引擎+至多1个副引擎（不得硬套「小欲望仪式」，除非主题真的就是想吃想做一件事认真兑现），再按所选引擎写；把主/副引擎 id 填回 soloPrimaryEngine/soloSecondaryEngine（副引擎没有填空字符串）。选题任务每个角度各选引擎、角度之间引擎互不重复，填进该角度的 soloEngine/soloEngineSecondary。");
        if (args.soloRegenerate && !args.soloEngineLocked) lines.push("这是同一项目重新生成剧本且引擎未锁定：主引擎必须与上一版不同（已定新引擎时按新引擎写；未定时避开上下文里上一版的引擎另选一个）。");
        if (avoid.length > 0) lines.push(`其他单人生活档项目最近已用引擎（避重，越靠前越近、越要避开/降权）：${avoid.map((id) => soloEngineOf(id)!.name).join("、")}。`);
        return `\n${lines.join("\n")}`;
      })();
      const storyboardKind = args.kind === "storyboard" || args.kind === "shot" || args.kind === "camera" || args.kind === "expression";
      const soloAddendum = !solo ? "" : `
${storyboardKind ? SOLO_STORYBOARD_GUIDE : SOLO_GUIDE}${soloEngineNote}
本项目格式：${aspect}${aspect === "16:9" ? "横屏" : "竖屏"}，目标约${target}秒。${args.kind === "script"
        ? `剧本任务按单人生活档执行：先定结构引擎（见上），script 写约400-700字一段话完整故事、按所选引擎节奏写顺（节拍可删减重排跳跃，不凑固定链），dialogueLines 填完整对白表（约${target <= 60 ? "10-16" : target <= 90 ? "14-22" : "18-28"}句，自言自语/碎碎念/电话/店员路人画外音为主，reaction 可空，预估秒数合计接近${target}秒的对白量、留出动作插入时间），setupPayoffs 填3-6条道具账本（关键道具/食物来源与去向）；关键台词在故事里带出，对白表是台词唯一完整版。不强制核心冲突/递进升级/钩子类型库。`
        : args.kind === "storyboard" || args.kind === "shot"
          ? `分镜任务按单人生活档执行：总时长约${target}秒，主镜5–8秒+插入/反应2–3秒，用镜头词库（环境交代/跟拍/过肩/第一人称爪子/自拍碎碎念/食物俯拍特写/道具插入/反应近景/情绪空镜），不要套经典档长镜下限；每镜必填 shotType/speaker/dialogueChannel/continuityState（continuityState 含穿搭=…+标志色配饰+道具食物状态），subtitle 填这一镜台词原文（与对白表一致），meow 填后期配音与环境声稿；纯插入镜不提主角名字，有主角的镜写主角名字；表情大半1–2档、高潮3档；group 按8–12秒一组填。分镜节奏服从剧本所用的结构引擎，节拍可删减重排跳跃，不把分镜凑成采购-回家-吃饭-代价链（引擎是小欲望仪式时除外）。`
            : args.kind === "extract"
              ? "资产提取按单人生活档执行：角色 lockNote 写标志色配饰（贯穿全片）与换装链（雨衣/家居服/浴帽等）；场景按场所类型命名（家里可奶油，超市/街道/餐馆按场所本身，lockNote 写招牌等剧情文字准确字样）；道具含食材、包装、灶具等（lockNote 写包装文字/颜色款式）。不要提取第二只主角宠物。"
              : args.kind === "enhance"
                ? "增强融合按单人生活档执行：保持中性干净明亮、按场所类型（奶油只限家里，超市街道餐馆不硬塞奶油家具芥末黄）、标志色配饰一致、剧情文字准确。"
                : args.kind === "topic"
                  ? `选题按单人生活档执行：每个角度先选结构引擎（角度之间引擎互不重复，填 soloEngine/soloEngineSecondary），角度是单主角生活片、按所选引擎想，时长约${target}秒、${aspect}，不推双宠互动、不强制冲突反转，禁止四个角度都套采购-回家-吃饭链。`
                  : args.kind === "publish"
                    ? "发布包按单人生活档执行：标题带本集具体事件/怪癖细节与陪伴感，不剧透结尾落点；不要默认写成食物季节悬念，除非本集引擎就是天气季节限定或小欲望仪式。"
                    : args.kind === "expression"
                      ? "补神态按单人生活档执行：强度分布大半1–2档微表情、高潮3档、5档只留真笑点（题材分布不是克制）；纯插入镜神态写「无角色插入镜」即可。"
                      : "其余字段照任务说明，shotType/speaker/dialogueChannel/continuityState 原样抄回不要改。"}`;
      const dramaAddendum = !drama ? "" : `
${storyboardKind ? DRAMA_STORYBOARD_GUIDE : DRAMA_GUIDE}
本项目格式：${aspect}${aspect === "16:9" ? "横屏" : "竖屏"}，目标约${target}秒。${args.kind === "script"
        ? `剧本任务按对白短剧档执行：script 写约400-700字一段话完整故事（职业身份、冲突升级、重复梗变奏、结尾回收/算账闭环），dialogueLines 填完整对白表（约${target <= 60 ? "10-16" : target <= 90 ? "14-22" : "18-28"}句，预估秒数合计接近${target}秒的对白量、留出动作反应时间），setupPayoffs 填3-6条伏笔与回收/账本；关键台词在故事里带出，对白表是台词唯一完整版。`
        : args.kind === "storyboard" || args.kind === "shot"
          ? `分镜任务按对白短剧档执行：总时长约${target}秒，镜数按对白节奏定（对白/反应/插入镜2–4秒为主，动作/交代镜5–10秒），不要套经典档长镜下限；每镜必填 shotType/speaker/dialogueChannel/continuityState，subtitle 填这一镜的台词原文（与对白表一致、不要另编），meow 填后期配音与环境声拟音稿。`
            : args.kind === "extract"
              ? "资产提取按对白短剧档执行：角色提取穿戴版身份资产（name 写清如「主角名（职业穿戴版三视图）」，lockNote 写职业装/帽子/背带/箱包样子与Logo准确字样）；场景按真实地点命名（lockNote 写招牌/菜单墙等剧情文字准确字样与生活痕迹）；道具含随身箱包、车辆（真实尺度）、招牌等（lockNote 写Logo字样/颜色款式/磨损状态）。经典档 entities 的 lockNote 填空字符串，本档必填。"
              : args.kind === "enhance"
                ? "增强融合按对白短剧档执行：保持真实地点生活痕迹与适度磨损、穿戴身份一致、剧情文字准确，不改成奶油样板间/崭新整洁。"
                : args.kind === "topic"
                  ? `选题按对白短剧档执行：每个角度是职业身份+对白冲突+伏笔回收的短剧，时长约${target}秒、${aspect}，钩子落在第一句台词或职业处境反差上。`
                  : args.kind === "publish"
                    ? "发布包按对白短剧档执行：标题带职业身份与对白金句悬念，不剧透结尾回收/算账结果。"
                    : "其余字段照任务说明，shotType/speaker/dialogueChannel/continuityState 原样抄回不要改。"}`;
      /* 分段生成说明（v1.9.0）：客户端拆段调用时，每段只产出自己那
         一份，先到先显示。说明拼在任务说明之后、优先级最高，覆盖
         上文「一次生成全部」的说法；不传 part 时为空、行为不变。 */
      const part = args.part && args.part.count > 1 ? args.part : null;
      const partNote = !part ? "" : (() => {
        const k = part.index + 1;
        if (args.kind === "topic") return `\n\n分段要求（最高优先级）：选题角度分${part.count}批并行生成，你只负责第${k}批，只生成2个角度（options 填2项），不要生成4个。${k === 1 ? "这一批钩子优先用结果前置/矛盾反差，角度偏情绪共鸣与身份反差。" : "这一批钩子优先用未完成动作/具体数字/视觉异常/直视镜头，角度偏笑点、悬念与连载感，与常见角度明显拉开，不要和另一批撞题材。"}单人生活档时每个角度的结构引擎仍互不重复。`;
        if (args.kind === "script") {
          if (drama || solo) return k === 1
            ? `\n\n分段要求（最高优先级）：剧本分两段生成，你负责第1段：只写 script 一段话完整故事（长度与结构照上文档位要求）和引擎字段，dialogueLines 与 setupPayoffs 这次不要填（下一段依据你写好的故事再填对白表与账本）。关键台词仍在故事里带出。`
            : `\n\n分段要求（最高优先级）：剧本分两段生成，你负责第2段：故事已经写好、在上下文「已写好的剧本」里，不要重写故事、script 填空字符串；只依据这个故事填 dialogueLines 完整对白表与 setupPayoffs 账本（句数/秒数/条数照上文档位要求），台词与故事里带出的关键台词一致。`;
          return k === 1
            ? `\n\n分段要求（最高优先级）：剧本分两段顺序写，你负责前半段：script 只填故事的前半段（约80-160字，一段话）：钩子开场、起因和经过推进到转折点前停住，不要写转折兑现和结尾，不要分段不要标题。`
            : `\n\n分段要求（最高优先级）：剧本分两段顺序写，前半段已写好、在上下文「已写好的前半段」里。你只续写后半段：script 只填后半段文字（约70-150字），紧接前半段最后一句往下写转折/笑点与结尾，拼起来是一段完整故事；不要重复前半段内容、不要另起一段、不要标题。`;
        }
        if (args.kind === "extract") {
          const cat = ["角色", "场景", "道具"][part.index] ?? "道具";
          return `\n\n分段要求（最高优先级）：资产分析按类别分三段并行，你只负责「${cat}」这一类：entities 只填 category=${cat} 的名词实体，其他类别一律不要填（另外两段在并行提取）。${cat}的提取规则、命名与去重照上文。`;
        }
        if (args.kind === "publish") return k === 1
          ? `\n\n分段要求（最高优先级）：发布包分两段并行生成，你负责第1段：只填 title、coverText、pinned 三个字段，body 与 tags 填空字符串。`
          : `\n\n分段要求（最高优先级）：发布包分两段并行生成，你负责第2段：只填 body 与 tags 两个字段，title、coverText、pinned 填空字符串。`;
        if (args.kind === "camera" || args.kind === "expression") {
          const from = part.from ?? 1; const to = part.to ?? from;
          return `\n\n分段要求（最高优先级）：${args.kind === "camera" ? "运镜重写" : "补神态+定格"}分批并行，你只负责上下文分镜的第${from}–${to}镜：shots 只填这${to - from + 1}镜、同顺序逐镜对应，不要返回其他镜。通盘考虑仍看全表（相邻镜不重复、景别曲线），但只输出你负责的这几镜。`;
        }
        return "";
      })();
      const basePrompt = `${solo
          ? `你是一个抖音单人生活档策划，正在做一条 ${aspect}${aspect === "16:9" ? "横屏" : "竖屏"}、约${target}秒的萌宠单人生活片（明亮精致生活实拍、自己碎碎念+店员路人画外音、食物道具插入镜；生成视频无声无字幕、声音字幕后期手动配，剧情文字照资产）。`
          : drama
            ? `你是一个抖音职业对白短剧策划，正在做一条 ${aspect}${aspect === "16:9" ? "横屏" : "竖屏"}、约${target}秒的萌宠职业对白短剧（真实地点、对白推进、伏笔回收；生成视频无声无字幕、声音字幕后期手动配，剧情必需文字照资产）。`
            : "你是一个抖音萌宠短视频策划，正在做一条 9:16 竖屏萌宠短视频（萌宠自拍/三脚架/第三人称跟拍感、画面内无文字、生成视频无声无字幕、声音和字幕后期手动配）。"}
${PET_PERSONA}${dramaAddendum}${soloAddendum}
用户要求：${args.brief || "做一条新的萌宠视频"}
已有内容与锁定规则（必须遵守，不要推翻已确认决定）：
${args.context}
萌宠称呼（硬规则，通用版不预设萌宠）：只有上下文明确给了「本项目已选定的萌宠」名字，或用户要求/主题里自己写了名字，才用那个名字；否则一律用「小猫/小狗/萌宠」泛称，禁止编造具体名字，也禁止假设是之前项目/萌宠宇宙里的某只已有角色。
任务：${task}${partNote}
${args.kind === "script" && !drama && !solo ? "剧本只写一段话故事，不要展开场次、镜头、字幕等细节，那些留给分镜步；" : "只说核心，不啰嗦，"}简体中文（生图/视频提示词除外）。`;
      /* 按任务精简输出结构（v1.8.1 防生成超时）：以前所有任务共用
         一个全字段结构，模型每步都要把无关字段逐个填空；长片分镜
         （90 秒十几镜×每镜十几个字段）一次生成直接 inference
         timed out。现在每个任务只要求它真正产出的字段，其余字段
         服务端填默认值，响应结构不变、客户端不用改。 */
      const result = {
        options: [] as Array<{ topic: string; hook: string; script: string; soloEngine: string; soloEngineSecondary: string }>,
        soloPrimaryEngine: "",
        soloSecondaryEngine: "",
        script: "",
        scenes: [] as Array<{ title: string; action: string; dialogue: string; emotion: string }>,
        entities: [] as Array<{ category: string; name: string; lockNote: string }>,
        dialogueLines: [] as Array<z.infer<typeof aiDialogueLine>>,
        setupPayoffs: [] as Array<z.infer<typeof aiSetupPayoff>>,
        shots: [] as Array<z.infer<typeof aiShot>>,
        title: "",
        body: "",
        tags: "",
        pinned: "",
        coverText: "",
      };
      const infer = async <T,>(prompt: string, schema: z.ZodType<T>): Promise<T> =>
        ctx.inference.complete(prompt, { schema, timeout_secs: 150 });
      const blankShot = (): z.infer<typeof aiShot> => ({
        duration: 0, shotSize: "", camera: "", expression: "", action: "",
        freezeMoment: "", scene: "", continuity: "", subtitle: "", meow: "",
        group: 1, shotType: "", speaker: "", dialogueChannel: "", continuityState: "",
      });
      if (args.kind === "storyboard" && (part || target >= 60)) {
        /* 长片分镜分段并行拆（v1.8.1）：60 秒拆 2 段、90 秒拆 3 段、
           120 秒拆 4 段，每段约 30 秒同时生成再按段拼接。一次拆
           完整张 90 秒分镜表实测必然超时；分段后每段输出约 1/3，
           总耗时约等于一段。分段按对白表顺序均分（上下文里数对白
           句数），没有对白表就按剧本情节进度均分；每段都带完整
           剧本+对白表+账本上下文，承接关系靠分段要求写清。 */
        const segments = part ? part.count : Math.min(4, Math.ceil(target / 30));
        const dialogueCount = (args.context.match(/^\d+\.\s[^\n]*（(?:画内|画外|电话|系统提示)/gm) ?? []).length;
        const segPrompt = (k: number): string => {
          const a = Math.round((target * (k - 1)) / segments);
          const b = Math.round((target * k) / segments);
          const lineRange = dialogueCount >= segments
            ? `，对应对白表第 ${Math.floor((dialogueCount * (k - 1)) / segments) + 1}–${Math.floor((dialogueCount * k) / segments)} 句`
            : "（按剧本情节进度均分到这一段）";
          return `${basePrompt}

分段拆解要求（最高优先级，覆盖上文「拆完整分镜表」的说法）：全片约${target}秒，服务端把分镜拆成${segments}段并行生成，你只负责第${k}段（共${segments}段），覆盖全片约第${a}–${b}秒对应的剧本情节${lineRange}。只输出本段的分镜（本段时长合计约${b - a}秒、通常5–8镜），不要重复其他段的情节和台词，不要把全片都拆完；本段台词照对白表原文填 subtitle、说话人照对白表。${k === 1 ? "首镜就是钩子画面。" : "承接上一段结尾的道具/穿搭/位置状态，第一镜顺着上一段最后一镜接上。"}${k === segments ? "尾镜落兑现/循环/互动收尾。" : "最后一镜为下一段留自然衔接，不要提前收尾兑现。"}group 填 ${k}。`;
        };
        if (part) {
          // 客户端分段调用（v1.9.0）：只生成这一段就返回，界面立刻
          // 显示这一段分镜；失败重试由客户端按段发起。
          const r = await infer(segPrompt(part.index + 1), z.object({ shots: z.array(aiShot) }));
          result.shots = r.shots;
        } else {
          const parts = await Promise.all(
            Array.from({ length: segments }, async (_, i) => {
              const schema = z.object({ shots: z.array(aiShot) });
              try {
                return await infer(segPrompt(i + 1), schema);
              } catch {
                // 单段失败重试一次（其余段并行不受影响），再失败才整体报错。
                return infer(segPrompt(i + 1), schema);
              }
            }),
          );
          result.shots = parts.flatMap((seg) => seg.shots);
        }
      } else if (args.kind === "topic") {
        const r = await infer(basePrompt, z.object({
          options: z.array(z.object({ topic: z.string(), hook: z.string(), script: z.string(), soloEngine: z.string(), soloEngineSecondary: z.string() })),
          soloPrimaryEngine: z.string(),
          soloSecondaryEngine: z.string(),
        }));
        result.options = r.options;
        result.soloPrimaryEngine = r.soloPrimaryEngine;
        result.soloSecondaryEngine = r.soloSecondaryEngine;
      } else if (args.kind === "script" && part && part.index === 1 && (drama || solo)) {
        // 第2段只填对白表+账本（故事第1段已写好、客户端带在上下文里）。
        const r = await infer(basePrompt, z.object({
          dialogueLines: z.array(aiDialogueLine),
          setupPayoffs: z.array(aiSetupPayoff),
        }));
        result.dialogueLines = r.dialogueLines;
        result.setupPayoffs = r.setupPayoffs;
      } else if (args.kind === "script") {
        const r = await infer(basePrompt, z.object({
          script: z.string(),
          dialogueLines: z.array(aiDialogueLine),
          setupPayoffs: z.array(aiSetupPayoff),
          soloPrimaryEngine: z.string(),
          soloSecondaryEngine: z.string(),
        }));
        result.script = r.script;
        result.dialogueLines = r.dialogueLines;
        result.setupPayoffs = r.setupPayoffs;
        result.soloPrimaryEngine = r.soloPrimaryEngine;
        result.soloSecondaryEngine = r.soloSecondaryEngine;
      } else if (args.kind === "scene") {
        const r = await infer(basePrompt, z.object({
          scenes: z.array(z.object({ title: z.string(), action: z.string(), dialogue: z.string(), emotion: z.string() })),
        }));
        result.scenes = r.scenes;
      } else if (args.kind === "extract") {
        const r = await infer(basePrompt, z.object({
          entities: z.array(z.object({ category: z.string(), name: z.string(), lockNote: z.string() })),
        }));
        result.entities = r.entities;
      } else if (args.kind === "enhance") {
        const r = await infer(basePrompt, z.object({ script: z.string() }));
        result.script = r.script;
      } else if (args.kind === "publish" && part) {
        if (part.index === 0) {
          const r = await infer(basePrompt, z.object({
            title: z.string(), pinned: z.string(), coverText: z.string(),
          }));
          result.title = r.title;
          result.pinned = r.pinned;
          result.coverText = r.coverText;
        } else {
          const r = await infer(basePrompt, z.object({
            body: z.string(), tags: z.string(),
          }));
          result.body = r.body;
          result.tags = r.tags;
        }
      } else if (args.kind === "publish") {
        const r = await infer(basePrompt, z.object({
          title: z.string(), body: z.string(), tags: z.string(), pinned: z.string(), coverText: z.string(),
        }));
        result.title = r.title;
        result.body = r.body;
        result.tags = r.tags;
        result.pinned = r.pinned;
        result.coverText = r.coverText;
      } else if (args.kind === "camera") {
        // 只回景别+运镜，不再把整张分镜表抄回（镜数多时抄回必超时）。
        const r = await infer(basePrompt, z.object({
          shots: z.array(z.object({ shotSize: z.string(), camera: z.string() })),
        }));
        result.shots = r.shots.map((shot) => ({ ...blankShot(), ...shot }));
      } else if (args.kind === "expression") {
        const r = await infer(basePrompt, z.object({
          shots: z.array(z.object({ expression: z.string(), freezeMoment: z.string(), shotSize: z.string() })),
        }));
        result.shots = r.shots.map((shot) => ({ ...blankShot(), ...shot }));
      } else {
        const r = await infer(basePrompt, z.object({ shots: z.array(aiShot) }));
        result.shots = r.shots;
      }
      // 引擎字段服务端兜底校验：非法 id 清空；已定引擎时以已定为准；
      // 选题角度引擎去重（重复的改派未用引擎，保证同批不重复）。
      if (!solo) {
        result.soloPrimaryEngine = "";
        result.soloSecondaryEngine = "";
        for (const o of result.options) { o.soloEngine = ""; o.soloEngineSecondary = ""; }
      } else {
        const prim = soloEngineOf(args.soloEnginePrimary ?? "");
        if (prim && (args.kind === "script")) {
          result.soloPrimaryEngine = prim.id;
          const sec = soloEngineOf(args.soloEngineSecondary ?? "");
          result.soloSecondaryEngine = sec && sec.id !== prim.id ? sec.id : "";
        } else {
          if (!soloEngineOf(result.soloPrimaryEngine)) result.soloPrimaryEngine = "";
          if (!soloEngineOf(result.soloSecondaryEngine) || result.soloSecondaryEngine === result.soloPrimaryEngine) result.soloSecondaryEngine = "";
        }
        const used = new Set<string>();
        for (const o of result.options) {
          if (!soloEngineOf(o.soloEngine) || used.has(o.soloEngine)) {
            const fresh = SOLO_ENGINES.find((e) => !used.has(e.id)
              && !(args.avoidEngines ?? []).slice(0, 5).includes(e.id))
              ?? SOLO_ENGINES.find((e) => !used.has(e.id));
            o.soloEngine = fresh ? fresh.id : "";
          }
          if (o.soloEngine) used.add(o.soloEngine);
          if (!soloEngineOf(o.soloEngineSecondary) || o.soloEngineSecondary === o.soloEngine) o.soloEngineSecondary = "";
        }
      }
      // 资产名词过滤兜底（v1.8.0）：AI 漏出的方位词组/非名词在返回前
      // 确定性丢弃（海边→海滩等先规范化），客户端建卡前再过滤一遍。
      if (args.kind === "extract") {
        result.entities = filterAssetNounEntities(result.entities);
        if (part) {
          const cat = ["角色", "场景", "道具"][part.index];
          if (cat) result.entities = result.entities.filter((e) => e.category === cat);
        }
      }
      return result;
    },
  }),


  aiInspiration: defineAction({
    description: "AI 灵感生成（第2步说主题时用，此时第1步已选过萌宠）：先按用户选的内容方向联网搜索当前抖音热点（唱歌搜抖音热歌榜/热门BGM，吐槽/节日搜时事热点热梗，其他方向搜该类爆款选题，随机搜萌宠爆款+今日热点），再基于搜索结果生成恰好 3 张萌宠视频灵感卡（标题/一句话主题/钩子/为什么容易火/建议时长/制作难度/依据的热点或歌曲）；唱歌方向 3 张各对应一首搜到的当前热歌（歌名+歌手+为什么适合萌宠唱+对口型段落建议），吐槽方向对象任意（时事热点/事物/生活一切，不限定主人）；萌宠就是一个小小的人、完整人类生活与情感、独立自主、尽量不出现主人。formatProfile=solo-life 时按单人生活档想（15种结构引擎库、每张卡带 soloEngine 引擎标签且同批互不重复、avoidEngines 历史避重、不推双宠互动、禁止每张都套采购-回家-吃饭链）；petNames 是本项目已选定并命名的萌宠，传了就用它的名字，没传只用泛称；换一批避开已出过的标题。搜索失败时 searched=false 并在 searchNote 明说兜底，绝不编造榜单名次。AI生成实时输出（v1.9.0）：phase=search 只搜索先返回来源与 searchDigest，phase=cards 带回搜索结果生成、cardIndex 指定只生成那一张（3张并行逐张显示，assignedDirection/assignedEngine 预定方向引擎防撞），不传 phase 行为不变。",
    request: z.object({
      direction: z.string().max(40),
      avoid: z.array(z.string().max(120)).max(60),
      petNames: z.array(z.string().trim().min(1).max(60)).max(6).default([]),
      formatProfile: z.enum(["classic", "dialogue-drama", "solo-life"]).optional(),
      aspectRatio: z.enum(["9:16", "16:9"]).optional(),
      targetDuration: z.number().int().min(10).max(300).optional(),
      avoidEngines: z.array(z.string().max(40)).max(15).optional(),
      // 分段生成（v1.9.0 实时输出）：phase=search 只联网搜索先返回
      // 来源；phase=cards 带回搜索结果生成灵感卡，cardIndex 指定时
      // 只生成那一张（3 张并行、先到先显示）。不传 phase 行为不变。
      phase: z.enum(["search", "cards"]).optional(),
      searchDigest: z.string().max(10000).optional(),
      searched: z.boolean().optional(),
      searchNote: z.string().max(2000).optional(),
      sources: z.array(z.object({ title: z.string().max(200), url: z.string().max(2000) })).max(6).optional(),
      cardIndex: z.number().int().min(0).max(2).optional(),
      assignedDirection: z.string().max(40).optional(),
      assignedEngine: z.string().max(40).optional(),
    }),
    response: z.object({
      searchDigest: z.string(),
      ideas: z.array(z.object({
        title: z.string(), theme: z.string(), hook: z.string(), why: z.string(),
        duration: z.string(), difficulty: z.string(), direction: z.string(), basis: z.string(),
        soloEngine: z.string(), soloEngineSecondary: z.string(),
      })),
      searched: z.boolean(),
      searchNote: z.string(),
      sources: z.array(z.object({ title: z.string(), url: z.string() })),
    }),
    async handler(ctx, args) {
      const DIRECTION_NAMES = ["治愈日常Vlog", "第一次挑战", "剧情短剧", "唱歌对口型", "卡点跳舞", "开口说话吐槽", "做饭做家务", "旅行打卡", "打工日常", "双宠互动", "变装秀", "知识小课堂", "节日热点"];
      const picked = DIRECTION_NAMES.includes(args.direction) ? args.direction : "随机";
      const petNames = [...new Set(args.petNames.map((n) => n.trim()).filter(Boolean))].slice(0, 6);

      /* 先联网搜索再想（用户硬要求）：按方向搜当前抖音热点，
         搜索结果喂给模型，灵感必须落在搜到的热点/歌曲上。 */
      const QUERIES: Record<string, string[]> = {
        "唱歌对口型": ["抖音热歌榜 本周热门歌曲排行 歌名歌手", "QQ音乐 抖音排行榜 当前热歌", "抖音热门BGM 最近火的歌 本月"],
        "卡点跳舞": ["抖音热门BGM 卡点舞 最近火的歌", "抖音热歌榜 本周热门歌曲"],
        "开口说话吐槽": ["抖音今日热点 热梗 热搜", "最近网络热梗 吐槽 热点话题"],
        "节日热点": ["抖音今日热点 热搜话题", "最近节日 节气 网络热梗"],
        "随机": ["抖音 AI萌宠 爆款选题 最近", "抖音今日热点 热梗 热搜"],
      };
      const queries = QUERIES[picked] ?? [`抖音 AI萌宠 ${picked} 爆款`, `抖音 ${picked} 热门选题 最近`];
      const since = new Date(Date.now() - 45 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      let digest = "";
      let sources: { title: string; url: string }[] = [];
      let searched = false;
      if (args.phase === "cards") {
        // 第2段：搜索结果由客户端带回，不再重复联网搜索。
        digest = (args.searchDigest ?? "").slice(0, 9000);
        searched = Boolean(args.searched) && digest.length > 200;
        sources = (args.sources ?? []).slice(0, 6);
      } else try {
        const results = await Promise.all(queries.map((q) =>
          ctx.tool.web_search(q, { language_code: "zh", since, timeout_secs: 60 })
            .catch(() => null),
        ));
        const lines: string[] = [];
        const seenUrl = new Set<string>();
        for (const [qi, r] of results.entries()) {
          if (!r) continue;
          const searchItems = (r.content as { results?: Array<{ title?: string; snippet?: string; url?: string; published_at?: string }> } | null)?.results ?? [];
          for (const item of searchItems.slice(0, 8)) {
            const title = (item.title ?? "").trim();
            const snippet = (item.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, 420);
            if (!title && !snippet) continue;
            lines.push(`[搜索${qi + 1}「${queries[qi]}」] ${title}${item.published_at ? `（${item.published_at}）` : ""}：${snippet}`);
            const url = (item.url ?? "").trim();
            if (url && title && !seenUrl.has(url) && sources.length < 6) {
              seenUrl.add(url);
              sources.push({ title: title.slice(0, 80), url });
            }
          }
        }
        digest = lines.join("\n").slice(0, 9000);
        searched = digest.length > 200;
      } catch {
        searched = false;
      }
      const searchNote = args.phase === "cards" && args.searchNote
        ? args.searchNote
        : searched
          ? `已联网搜索：${queries.join("；")}。灵感按搜到的当前热点/歌曲想，每张卡的「依据」写明用了哪个热点或哪首歌。`
          : `这次联网搜索没拿到可用结果（搜的是：${queries.join("；")}），下面 3 张是按通用爆款形态想的兜底，未核实当前热点/榜单，卡片「依据」会如实标注；点「换一批」可重试搜索。`;
      if (args.phase === "search") {
        // 第1段只搜索：先把来源返回给界面显示，再并行生成 3 张卡。
        return { searchDigest: digest, ideas: [], searched, searchNote, sources };
      }
      const cardIndex = args.phase === "cards" ? args.cardIndex : undefined;
      const cardCount = cardIndex === undefined ? 3 : 1;
      const assignedDir = args.assignedDirection && DIRECTION_NAMES.includes(args.assignedDirection)
        ? args.assignedDirection : "";
      const cardNote = cardIndex === undefined ? "" : `\n分段要求（最高优先级）：灵感卡分3张并行生成，你只负责第${cardIndex + 1}张，只生成1张卡（ideas 填1项），不要生成3张。${assignedDir ? `这一张的方向定为「${assignedDir}」，direction 填「${assignedDir}」。` : ""}${args.formatProfile === "solo-life" && args.assignedEngine && soloEngineOf(args.assignedEngine) ? `这一张的结构引擎定为「${soloEngineOf(args.assignedEngine)!.name}」（id=${args.assignedEngine}），soloEngine 填这个 id，不要换引擎。` : ""}${["这一张主打情绪共鸣/陪伴感，钩子落在具体生活瞬间。", "这一张主打反差与笑点，钩子落在意外画面或一句话。", "这一张主打悬念与连载感，结尾留能追更的钩子。"][cardIndex]}${picked === "唱歌对口型" ? `唱歌方向选歌：第${cardIndex + 1}张用搜索结果里按出现顺序的第${cardIndex + 1}首不同的当前热歌（跳过前面已出现的歌），不要和另外两张撞歌。` : ""}`;

      const ideaSchema = z.object({
        ideas: z.array(z.object({
          title: z.string(), theme: z.string(), hook: z.string(), why: z.string(),
          duration: z.string(), difficulty: z.string(), direction: z.string(), basis: z.string(),
          soloEngine: z.string(), soloEngineSecondary: z.string(),
        })),
      });
      const drama = args.formatProfile === "dialogue-drama";
      const solo = args.formatProfile === "solo-life";
      const aspect = args.aspectRatio ?? (drama || solo ? "16:9" : "9:16");
      const target = args.targetDuration ?? (drama || solo ? 90 : 30);
      const result = await ctx.inference.complete(
        `${solo
          ? `你是一个抖音单人生活档策划，正在帮用户想下一条拍什么（${aspect}${aspect === "16:9" ? "横屏" : "竖屏"}、约${target}秒、明亮精致生活实拍、单主角碎碎念+画外音；生成视频无声无字幕、声音字幕后期手动配）。`
          : drama
            ? `你是一个抖音职业对白短剧策划，正在帮用户想下一条拍什么（${aspect}${aspect === "16:9" ? "横屏" : "竖屏"}、约${target}秒、真实地点、对白推进、伏笔回收；生成视频无声无字幕、声音字幕后期手动配）。`
            : "你是一个抖音 AI 萌宠短视频策划，正在帮用户想下一条拍什么（9:16 竖屏、萌宠自拍/三脚架/第三人称跟拍感、画面内无文字、生成视频无声无字幕、声音和字幕后期手动配）。"}
${PET_PERSONA}${solo ? `
${SOLO_GUIDE}
灵感按单人生活档想：没有固定结构，每张卡先选结构引擎——3张卡的主引擎必须互不重复，soloEngine 填主引擎 id、soloEngineSecondary 填至多1个副引擎 id（没有填空字符串），theme 按所选引擎说清这一集发生什么、靠什么推进，hook 落在该引擎开场方式的具体画面，duration 填「约${target}秒」，difficulty 写清场景/道具难点。禁止3张都套「采购→回家→吃饭→代价」链，「小欲望仪式」同批最多1张且只在主题真的贴合时用。${(args.avoidEngines ?? []).filter((id) => soloEngineOf(id)).length > 0 ? `其他单人生活档项目最近已用引擎（避重，越靠前越近、优先不用）：${(args.avoidEngines ?? []).filter((id) => soloEngineOf(id)).map((id) => soloEngineOf(id)!.name).join("、")}。` : ""}绝不推双宠互动、不要双主角闺蜜设定，direction 不要填「双宠互动」。` : ""}${drama ? `
${DRAMA_GUIDE}
灵感按对白短剧档想：每张卡是一个职业身份（外卖员/店员/司机/摊主等任意职业，不预设具体品牌）+对白冲突+伏笔回收的短剧，theme 说清职业、冲突和结尾回收点，hook 落在第一句台词或职业处境反差，duration 填「约${target}秒」，difficulty 写清场景/配角/道具难点。社会配角以画外音/电话/手部出现。` : ""}
爆款形态参考：AI 萌宠已从日常升级到剧情短剧（宫斗/职场逆袭/家庭情感、系列连载播放量最高），卡点跳舞、开口说话/唱歌对口型、做饭做家务日常、旅行自拍打卡、打工日常、双宠互动、英语启蒙小课堂也都跑出过爆款。萌宠就是一个小小的人，人类生活、职业、社交和情感里能拍的题材它都能拍。同质化警告：猫挤地铁、猫做饭、猫打工这类模板化套路已经很难拿流量——每个灵感必须带一个差异化钩子（具体场景、反差身份、出人意料的转折或情绪点），不要套模板、不要换个道具重演老梗。
${searched
  ? `联网搜索结果（刚刚搜的，灵感必须基于这里的真实热点/歌曲/爆款选题来想，不要凭记忆编当前热点）：
${digest}
 grounding 硬规则：歌名、歌手、热点词条、热梗只能用上面搜索结果里真实出现的；搜索结果里没写的榜单名次、播放量、热度数字一律不要编（不要写「热歌榜第X名」除非搜索结果原文写了）。每张卡 basis 写清依据：用了哪个热点/哪首歌/哪个爆款选题，来自哪条搜索结果的标题。`
  : "注意：这次联网搜索失败、没有搜索结果可用。不要假装知道当前热歌榜/热点，不要编造榜单名次和当前热梗；按通用爆款形态想，每张卡 basis 如实写「未联网核实，按通用爆款形态想的兜底」。" }
方向库（direction 字段只能填这些名字之一）：${DIRECTION_NAMES.join("、")}。
${assignedDir ? `这一张卡的方向已定为「${assignedDir}」，direction 填「${assignedDir}」。` : picked === "随机" ? "用户选了随机：3 张卡从方向库里混搭，3 张分属不同方向，每张 direction 填它所属的方向名。" : `用户选了方向「${picked}」：3 张卡全部属于这个方向，direction 都填「${picked}」，但角度、场景、情绪要彼此明显不同。`}
${picked === "唱歌对口型" ? "唱歌方向硬规则：3 张卡各对应一首不同的当前抖音热歌（从搜索结果里选真实出现的歌），theme 里写清《歌名》-歌手，why 写清为什么适合萌宠唱（旋律/歌词情绪/反差），hook 写对口型段落建议（唱副歌哪句、什么表情和身体律动、镜头怎么拍），basis 写这首歌在搜索结果里的出处。选歌优先级（硬规则）：先从标题/内容明确是当前榜单的搜索结果里选——热歌榜、抖音排行榜、本周/本月热门、当前热门声音这类来源列出的歌；「热歌600首」「热门歌曲大合集」这类泛收录合集不能证明歌曲在当前热歌榜上，只能在当前榜单来源里凑不够3首时兜底，且 basis 必须明说「当前榜单来源歌曲不足，此歌来自泛热歌合集兜底、未证明在当前热歌榜」。不要三张用同一首歌，不要用搜索结果里没有的歌冒充当前热歌。" : ""}
${picked === "开口说话吐槽" ? "吐槽方向硬规则：吐槽对象任意——时事热点、事物现象、生活里的一切都可以（天气、物价、堵车、手机、自己上班的日常、网络热梗……），不限定主人，也尽量不要出现主人；3 张卡吐槽对象要彼此不同，优先结合搜索结果里的当前热点/热梗，台词短、奶声奶气、笑点在反差，theme/hook 里点明吐槽谁、第一句台词是什么。" : ""}
${petNames.length > 0 ? `萌宠称呼（硬规则）：用户已在本项目选定萌宠：${petNames.join("、")}。标题、主题、钩子、为什么容易火里就用${petNames.length > 1 ? "这些名字" : `「${petNames[0]}」这个名字`}称呼它，不要改名、不要现编昵称，也禁止出现任何其他萌宠名字（不要假设宇宙库/之前项目里还有别的萌宠）。` : "萌宠称呼（硬规则）：用户还没选定萌宠（第1步跳过或没命名），标题、主题、钩子、为什么容易火里一律只用「小猫/小狗/小兔子/萌宠」这类泛称，禁止出现任何具体萌宠名字，也不要给萌宠现起昵称（团子、豆豆这类也不行）；双宠互动就写「两只小猫」「小猫和小狗」。" }
${args.avoid.length > 0 ? `这些灵感已经出过了，不要重复、也不要换个说法重演：${args.avoid.join("；")}。` : ""}
生成恰好 ${cardCount} 张灵感卡，每张填：title 标题（短、抓眼，像抖音标题）；soloEngine/soloEngineSecondary 结构引擎 id（只单人生活档填、其余填空字符串）；theme 一句话主题（可直接当制作输入，说清谁做什么、看点在哪，约20-40字；唱歌方向 theme 必须含《歌名》-歌手）；hook 开头钩子（前3秒画面或第一句话，从钩子类型库选一种写成具体画面：结果前置/矛盾反差/未完成动作/具体数字/视觉异常/直视镜头，禁止打招呼式铺垫，第一帧主体+冲突+视觉钩子、静音也能看懂）；theme 一句话说清承诺+兑现、陌生人能复述；why 为什么容易火（一句，说清情绪/反差/共鸣/连载性在哪）；duration 建议时长（如「约30秒」）；difficulty 制作难度（简单/中等/较难，后面跟一句原因，如「中等：要两个场景」）；direction 所属方向名；basis 依据的热点/歌曲/爆款选题及出处（一句）。
灵感要能真拍成萌宠短视频：萌宠就是一个小小的人，人会做什么、能做什么它就能做什么，按完整人类生活想，正常该是什么就是什么，以内容质量和看点为先；唱歌/说话方向要在 theme 或 hook 里点明唱什么/说什么。简体中文，只说核心不啰嗦。${cardNote}`,
        { schema: ideaSchema, timeout_secs: 180 },
      );
      // 灵感卡引擎服务端去重兜底：单人生活档同批主引擎互不重复，
      // 非法/重复的改派未用引擎（优先避开最近已用）；其他档清空。
      const usedEngines = new Set<string>();
      const dedupedIdeas = result.ideas.slice(0, cardCount).map((i) => {
        if (!solo) return { ...i, soloEngine: "", soloEngineSecondary: "" };
        let prim = (args.assignedEngine && soloEngineOf(args.assignedEngine)?.id) || soloEngineOf(i.soloEngine)?.id || "";
        if (!prim || usedEngines.has(prim)) {
          const fresh = SOLO_ENGINES.find((e) => !usedEngines.has(e.id)
            && !(args.avoidEngines ?? []).slice(0, 5).includes(e.id))
            ?? SOLO_ENGINES.find((e) => !usedEngines.has(e.id));
          prim = fresh ? fresh.id : "";
        }
        if (prim) usedEngines.add(prim);
        const sec = soloEngineOf(i.soloEngineSecondary)?.id ?? "";
        return { ...i, soloEngine: prim, soloEngineSecondary: sec && sec !== prim ? sec : "" };
      });
      return {
        searchDigest: digest,
        ideas: dedupedIdeas.map((i) => ({ ...i, direction: assignedDir || (DIRECTION_NAMES.includes(i.direction) ? i.direction : (picked === "随机" ? "治愈日常Vlog" : picked)) })),
        searched,
        searchNote,
        sources,
      };
    },
  }),
  matchReusableAssets: defineAction({
    description: "资产锁定前优先检查可复用旧资产：把本项目需要的资产与之前项目已锁定的资产（角色/场景/道具）做语义匹配，判断哪些是同一事物可复用，返回候选与理由；只提示不自动套用，由用户选择确认后才复制。",
    request: z.object({
      needed: z.array(z.object({
        id: z.string().max(80),
        kind: z.enum(["角色", "场景", "道具"]),
        name: z.string().min(1).max(120),
        context: z.string().max(600),
      })).min(1).max(30),
      candidates: z.array(z.object({
        key: z.string().max(120),
        kind: z.enum(["角色", "场景", "道具"]),
        name: z.string().min(1).max(120),
        projectTitle: z.string().max(200),
      })).min(1).max(120),
    }),
    response: z.object({
      matches: z.array(z.object({
        assetId: z.string(),
        candidateKey: z.string(),
        score: z.number(),
        reason: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const neededText = args.needed
        .map((n) => `- assetId=${n.id} [${n.kind}]「${n.name}」${n.context ? ` 上下文：${n.context}` : ""}`)
        .join("\n");
      const candText = args.candidates
        .map((c) => `- candidateKey=${c.key} [${c.kind}]「${c.name}」（来自项目《${c.projectTitle}》）`)
        .join("\n");
      const result = await ctx.inference.complete(
        `你在帮一个萌宠短视频流水线做「资产复用匹配」：用户长期创作同一个萌宠宇宙，同一角色/场景/道具在新项目里应该复用之前锁定的资产图，保持一致，而不是重新生成一个长得不一样的。

本项目需要定素材的资产：
${neededText}

之前项目已锁定的资产（可复用候选）：
${candText}

判断每项需要的资产与哪些候选是「同一事物」：同名、近义说法、同一地点/同一件道具的不同叫法都算（如「客厅」与「客厅沙发区」、「小黄鸭」与「黄色橡皮鸭」、「游泳馆浅水区」与「游泳馆浅水池边」可能是同一场景）。规则：
- 类型必须相同（角色对角色、场景对场景、道具对道具），类型不同绝不匹配。
- 保守判断：只是同类但明显是不同事物（如两只不同的猫、两个不同房间）不要匹配；拿不准就不要报，宁缺毋滥，用户还能在宇宙资产库手动挑。
- 结合上下文判断：上下文里出现的场景/用法与候选名字指向同一地点/物件时提高分数。
- score 0-100：同名或几乎确定同一事物 90-100，很可能是同一事物 75-89，有可能 60-74；低于 60 不要报。
- 每项需要的资产最多报 3 个候选，按分数从高到低。
- reason 一句中文说明为什么是同一事物（如「同名角色」「同一游泳馆浅水区，叫法略不同」）。
- assetId 与 candidateKey 必须原样抄上面给的值，不要编造。没有可复用的就返回空数组。`,
        {
          schema: z.object({
            matches: z.array(z.object({
              assetId: z.string(),
              candidateKey: z.string(),
              score: z.number(),
              reason: z.string(),
            })),
          }),
          timeout_secs: 90,
        },
      );
      const neededIds = new Set(args.needed.map((n) => n.id));
      const candKeys = new Set(args.candidates.map((c) => c.key));
      const kindOfNeeded = new Map(args.needed.map((n) => [n.id, n.kind]));
      const kindOfCand = new Map(args.candidates.map((c) => [c.key, c.kind]));
      return {
        matches: result.matches
          .filter((m) => neededIds.has(m.assetId) && candKeys.has(m.candidateKey)
            && kindOfNeeded.get(m.assetId) === kindOfCand.get(m.candidateKey)
            && m.score >= 60)
          .map((m) => ({ ...m, score: Math.min(100, Math.round(m.score)), reason: m.reason.slice(0, 120) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 90),
      };
    },
  }),

  exportLockedAssets: defineAction({
    description: "拉取某项目全部锁定资产图的素材清单（编号/中文名/类型/目标路径/manifest/dataReady 是否已备好图片数据），助手再用 exportMaterialData 逐张拉取图片 base64 后写入真实目录 ~/workspace/your_files/pet-factory/p<项目ID>/。复用自之前项目的资产带 reusedFrom（源项目/原编号/原名字/原路径）与 copyFrom，保存时按 copyFrom → fullPath 复制成独立副本（源文件在就直接复制核对，不在就用拉取的图片数据写入目标），源项目删除不影响本项目。分镜图由助手选定后直接存到该目录 keyframes/、不上传回工作台，manifest 里逐镜列分镜图目标路径与是否已保存（以 keyframes/ 目录自动检测为准）；keyframes 数组只含空间里确有图片的旧版分镜图与选定封面（cover/cover.png）；manifest 还列封面与每组回传视频 videos/groupXX.mp4。",
    request: z.object({ projectId: z.number().int().positive() }),
    response: z.object({
      projectId: z.number(),
      projectTitle: z.string(),
      shortId: z.string(),
      directory: z.string(),
      assets: z.array(materialEntryOut),
      keyframes: z.array(materialEntryOut),
      manifestJson: z.string(),
      manifestText: z.string(),
    }),
    async handler(ctx, args) {
      return buildMaterials(ctx, args.projectId);
    },
  }),

  // 素材落盘的真实通道：空间服务端的文件系统是沙箱，写同名路径到不了
  // 助手电脑（已实测假阳性）。原图本就在助手电脑的空间 blobs 目录里，
  // 正常保存由助手一条脚本直读 blobs 并行转 PNG 落盘（requestAssistantSave
  // mode=direct）；下面分片上传/拉取只是直存失败时的兜底通道。
  // 只有助手校验后 confirmSavedToDisk 回写，界面才显示已保存。
  uploadMaterialChunk: defineAction({
    description: "兜底通道：分片上传一张锁定素材图 base64（WebP/JPEG 原图优先、单片上限 900k 字符，供助手随后拉取转 PNG 落盘）；chunkIndex=0 重置该编号，isLast=true 表示传完。正常保存走 requestAssistantSave 直存通道，不需要先上传。",
    request: z.object({
      projectId: z.number().int().positive(),
      code: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/),
      relativePath: z.string().regex(/^(assets\/(characters|scenes|props)|keyframes|cover)\/[A-Za-z0-9][A-Za-z0-9._-]*\.png$/),
      chunkIndex: z.number().int().min(0).max(500),
      isLast: z.boolean(),
      mimeType: z.enum(["image/png", "image/webp", "image/jpeg"]).optional(),
      dataBase64: z.string().max(900_000),
    }),
    response: z.object({ ok: z.boolean(), totalChars: z.number(), complete: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, args.projectId));
      if (!project) throw new Error("项目不存在");
      const [current] = await db
        .select({ dataBase64: schema.materialExports.dataBase64 })
        .from(schema.materialExports)
        .where(and(
          eq(schema.materialExports.projectId, args.projectId),
          eq(schema.materialExports.code, args.code),
        ));
      const data = args.chunkIndex === 0 ? args.dataBase64 : (current?.dataBase64 ?? "") + args.dataBase64;
      if (data.length > 24_000_000) throw new Error("素材图片过大");
      const values = {
        projectId: args.projectId,
        code: args.code,
        relativePath: args.relativePath,
        mimeType: args.mimeType ?? "image/png",
        dataBase64: data,
        complete: args.isLast ? 1 : 0,
        updatedAt: new Date(),
      };
      await db
        .insert(schema.materialExports)
        .values(values)
        .onConflictDoUpdate({
          target: [schema.materialExports.projectId, schema.materialExports.code],
          set: values,
        });
      return { ok: true, totalChars: data.length, complete: args.isLast };
    },
  }),

  exportMaterialData: defineAction({
    description: "兜底通道：按编号拉取一张已备好素材图 base64（mimeType 可能是 WebP/JPEG，解码后转 PNG 写入 relativePath；length 上限 1200000，普通图一张一次拉完）。",
    request: z.object({
      projectId: z.number().int().positive(),
      code: z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/),
      offset: z.number().int().min(0).max(24_000_000).optional(),
      length: z.number().int().min(1).max(1_200_000).optional(),
    }),
    response: z.object({
      code: z.string(),
      relativePath: z.string(),
      fullPath: z.string(),
      mimeType: z.string(),
      totalChars: z.number(),
      offset: z.number(),
      dataBase64: z.string(),
      done: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.materialExports)
        .where(and(
          eq(schema.materialExports.projectId, args.projectId),
          eq(schema.materialExports.code, args.code),
        ));
      if (!row || row.complete !== 1) {
        throw new Error(`素材 ${args.code} 还没准备好：先在工作台点「准备并交给助手保存」`);
      }
      const offset = args.offset ?? 0;
      const length = args.length ?? 1_200_000;
      const slice = row.dataBase64.slice(offset, offset + length);
      return {
        code: row.code,
        relativePath: row.relativePath,
        fullPath: `~/workspace/your_files/pet-factory/p${args.projectId}/${row.relativePath}`,
        mimeType: row.mimeType,
        totalChars: row.dataBase64.length,
        offset,
        dataBase64: slice,
        done: offset + slice.length >= row.dataBase64.length,
      };
    },
  }),

  requestAssistantSave: defineAction({
    description: "把锁定素材交给助手落盘到真实目录 ~/workspace/your_files/pet-factory/p<项目ID>/。mode=direct（默认、快速通道）：助手一条脚本直接从空间 blobs 素材库（~/workspace/ts-spaces/<slug>/blobs/，原图 WebP/JPEG 就在助手电脑上）4 线程并行转 PNG 写入目标路径并校验，不经手机上传、不拉 base64；复用资产优先从源项目目录复制。mode=upload（兜底）：客户端已把图分片上传备好时，助手用 exportMaterialData 大分片拉取解码转 PNG 落盘。codes 限定只交这几张；已确认存入助手电脑的（快照编号/路径/imageId 全匹配）服务端自动滤掉不重复交，全部已存时 total=0 不启动任务。交给助手时快照这批，confirmSavedToDisk 按 savedPaths 逐张记已存。",
    request: z.object({
      projectId: z.number().int().positive(),
      which: z.enum(["assets", "keyframes", "all"]),
      codes: z.array(z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/)).max(60).optional(),
      mode: z.enum(["direct", "upload"]).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      spawned: z.boolean(),
      total: z.number(),
      directory: z.string(),
      detail: z.string(),
    }),
    async handler(ctx, args) {
      const materials = await buildMaterials(ctx, args.projectId);
      const allEntries = args.which === "assets" ? materials.assets
        : args.which === "keyframes" ? materials.keyframes
        : [...materials.assets, ...materials.keyframes];
      const wanted = args.codes && args.codes.length > 0
        ? allEntries.filter((e) => args.codes!.includes(e.code))
        : allEntries;
      if (wanted.length === 0) throw new Error("还没有锁定的图片可保存");
      const db = ctx.db<typeof schema>();
      const [statusRow] = await db.select().from(schema.saveStatus)
        .where(eq(schema.saveStatus.projectId, args.projectId));
      // 已存的不重复交：快照编号+imageId+路径主干全匹配才算已存，
      // 换图/改名后 imageId 或路径变了会自动重新进入待存。
      const savedSnaps = parseSnapshots(statusRow?.savedJson);
      const entries = wanted.filter((e) => !savedSnaps.some(
        (s) => s.code === e.code && s.imageId === e.imageId
          && pathKey(s.fullPath) === pathKey(e.fullPath),
      ));
      if (entries.length === 0) {
        return { ok: true, spawned: false, total: 0, directory: materials.directory, detail: "已全部存入助手电脑" };
      }
      const mode = args.mode ?? "direct";
      const setStatus = async (status: string, detail: string) => {
        // 快照这一批待确认的素材，与上一批未确认的合并（后台增量存
        // 可能与手动保存衔接，确认时两批都能对上）；已确认的
        // savedJson 不动，部分成功时待存数字只减确认的那几张。
        const pending = mergeSnapshots(
          parseSnapshots(statusRow?.pendingJson), entries.map(snapshotOf),
        );
        const values = {
          projectId: args.projectId, status, detail,
          pendingJson: JSON.stringify(pending),
          updatedAt: new Date(),
        };
        await db.insert(schema.saveStatus).values(values)
          .onConflictDoUpdate({ target: schema.saveStatus.projectId, set: values });
      };
      await setStatus("running", `助手落盘中（待存 ${entries.length} 张）`);
      const list = entries.map((e) =>
        `- ${e.code} [${e.kind}] ${e.name || "未命名"} → ${e.fullPath}${e.reusedFrom ? `（复用自 p${e.reusedFrom.projectId} ${e.reusedFrom.code}，复制源：${e.reusedFrom.sourcePath}）` : ""}`,
      ).join("\n");
      let message: string;
      if (mode === "direct") {
        // 快速通道：原图本就在助手电脑的空间 blobs 目录里（生成/上传时
        // 已落盘），一条脚本 4 线程并行转 PNG 写目标路径+校验，
        // 不走手机分片上传、也不把 base64 拉进助手上下文——旧通道
        // 10 张图要手机转 PNG 上传约 150 片、助手再逐片拉约 77 次。
        const scriptEntries = entries.map((e) => ({
          code: e.code, blobKey: e.blobKey, fullPath: e.fullPath,
          copyFrom: e.copyFrom,
        }));
        const script = [
          "import json,os,shutil,sqlite3,time",
          "from concurrent.futures import ThreadPoolExecutor",
          "from PIL import Image",
          `ENTRIES=json.loads(${JSON.stringify(JSON.stringify(scriptEntries))})`,
          `MANIFEST=json.loads(${JSON.stringify(JSON.stringify(materials.manifestJson))})`,
          `MANIFEST_TXT=json.loads(${JSON.stringify(JSON.stringify(materials.manifestText))})`,
          `DIR=os.path.expanduser(${JSON.stringify(materials.directory)})`,
          `BLOBS=os.path.expanduser(${JSON.stringify(`~/workspace/ts-spaces/${ctx.slug}/blobs`)})`,
          "t0=time.time()",
          "con=sqlite3.connect('file:'+os.path.join(BLOBS,'index.sqlite')+'?mode=ro',uri=True)",
          "objects=dict(con.execute('select key,object_id from blobs').fetchall())",
          "def save_png(src,dst):",
          "    os.makedirs(os.path.dirname(dst),exist_ok=True)",
          "    with Image.open(src) as im:",
          "        im=im.convert('RGBA' if im.mode in ('RGBA','LA') or 'transparency' in im.info else 'RGB')",
          "        im.save(dst,'PNG',compress_level=1)",
          "    with Image.open(dst) as v: v.verify()",
          "    if os.path.getsize(dst)<=0: raise IOError('empty file')",
          "def job(e):",
          "    dst=os.path.expanduser(e['fullPath'])",
          "    try:",
          "        src_copy=os.path.expanduser(e['copyFrom']) if e.get('copyFrom') else None",
          "        if src_copy and os.path.isfile(src_copy) and os.path.abspath(src_copy)!=os.path.abspath(dst):",
          "            os.makedirs(os.path.dirname(dst),exist_ok=True)",
          "            if src_copy.lower().endswith('.png'):",
          "                shutil.copyfile(src_copy,dst)",
          "                with Image.open(dst) as v: v.verify()",
          "            else: save_png(src_copy,dst)",
          "        else:",
          "            oid=objects.get(e['blobKey'])",
          "            if not oid: raise FileNotFoundError('blob not in index: '+e['blobKey'])",
          "            src=os.path.join(BLOBS,'objects',oid[:2],oid)",
          "            if not os.path.isfile(src): raise FileNotFoundError('blob file missing: '+src)",
          "            save_png(src,dst)",
          "        return {'code':e['code'],'path':e['fullPath'],'bytes':os.path.getsize(dst)}",
          "    except Exception as ex:",
          "        return {'code':e['code'],'error':str(ex)}",
          "with ThreadPoolExecutor(4) as ex: results=list(ex.map(job,ENTRIES))",
          "os.makedirs(DIR,exist_ok=True)",
          "open(os.path.join(DIR,'manifest.json'),'w',encoding='utf-8').write(MANIFEST)",
          "open(os.path.join(DIR,'素材清单.txt'),'w',encoding='utf-8').write(MANIFEST_TXT)",
          "saved=[r['path'] for r in results if 'path' in r]",
          "failed=[{'code':r['code'],'error':r['error']} for r in results if 'error' in r]",
          "print(json.dumps({'saved':saved,'failed':failed,'elapsed':round(time.time()-t0,2)},ensure_ascii=False))",
        ].join("\n");
        message = `把萌宠流水线项目《${materials.projectTitle}》（projectId=${args.projectId}）的锁定素材保存到助手电脑真实目录 ${materials.directory}，共 ${entries.length} 张：
${list}

原图就在你电脑的空间 blobs 素材库里，不用上传、不用拉 base64。立即用 exec 跑下面这条现成脚本（原样复制整段，含 heredoc）：

python3 - <<'PYEOF'
${script}
PYEOF

脚本会 4 线程并行把每张原图转 PNG 写入目标路径（复用资产先从源项目目录复制成独立副本，源不在再用空间里复制好的原图）、逐张校验、写 manifest.json 与素材清单.txt，最后打印一行 JSON：saved 是写好校验过的完整路径，failed 是失败编号与原因。
拿到输出后立刻调用 confirmSavedToDisk 回写 {projectId:${args.projectId}, ok:(failed 为空), savedPaths:saved, detail:"已保存并校验 N 张（脚本耗时 X 秒）"或写清哪张失败什么原因}，然后结束。不要逐张读图、不要改脚本、不要做其他任何事。`;
      } else {
        // 兜底通道：直存没成的那几张，客户端已把 WebP/JPEG 原图
        // 分片上传备好；大分片拉取（普通图一张一次），4 张并行。
        message = `把萌宠流水线项目《${materials.projectTitle}》（projectId=${args.projectId}）的锁定素材保存到助手电脑真实目录 ${materials.directory}，共 ${entries.length} 张：
${list}

这几张走兜底通道：客户端已把原图（WebP/JPEG）分片上传备好。步骤：
1. 并行拉取（同时最多 4 张）：用 artifact.invoke_action 调用空间 ${ctx.slug} 的 exportMaterialData，参数 {projectId:${args.projectId}, code:"<编号>", offset:0, length:1200000}；done=false 时 offset+=本次 dataBase64 长度 继续拉同一张，直到 done=true。
2. 每张把各片 dataBase64 按序拼接、base64 解码后用 PIL 打开转 PNG（compress_level=1）写入该素材完整路径（~ 展开为 home，父目录不存在先创建）；带复用复制源且源文件在的，先直接复制源文件（独立副本不是软链接）。逐张校验文件存在、大小>0、能打开。
3. 把 manifest.json 与 素材清单.txt 写到 ${materials.directory}，内容分别如下：
--- manifest.json ---
${materials.manifestJson}
--- 素材清单.txt ---
${materials.manifestText}
4. 调用 confirmSavedToDisk 回写 {projectId:${args.projectId}, ok:(全部成功), savedPaths:[真正写好校验过的完整路径], detail:"已保存并校验 N 张"或写清哪张失败什么原因}。不要谎报成功，不要生成分镜图、不要改项目内容。`;
      }
      const result = await ctx.agent.spawnTask(message, {
        expectsAction: "confirmSavedToDisk",
        dedupeKey: `pet-factory-save-p${args.projectId}-${mode}-${entries.map((e) => `${e.code}:${e.imageId}`).join(".")}`,
      });
      if (!result.ok) {
        await setStatus("prepared", `助手任务启动失败：${result.error}`);
        return { ok: true, spawned: false, total: entries.length, directory: materials.directory, detail: result.error };
      }
      return { ok: true, spawned: true, total: entries.length, directory: materials.directory, detail: "助手落盘中" };
    },
  }),

  confirmSavedToDisk: defineAction({
    description: "助手把素材写入真实目录并校验后回写保存结果（ok 与已保存路径 savedPaths），空间按 savedPaths 逐张把对应锁定资产记为已存入助手电脑（快照编号/路径/imageId/blobKey），界面待存张数据此递减；部分成功时 ok=false 但 savedPaths 里真正存好的仍逐张记已存，未确认的留在待确认批次里。partial=true 表示这只是中途进度回写（还有批次在落盘），状态保持 running。",
    request: z.object({
      projectId: z.number().int().positive(),
      ok: z.boolean(),
      savedPaths: z.array(z.string().max(400)).max(60),
      detail: z.string().max(2000),
      partial: z.boolean().optional(),
    }),
    response: z.object({ ok: z.boolean(), savedAssets: z.array(savedSnapshotOut) }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.saveStatus)
        .where(eq(schema.saveStatus.projectId, args.projectId));
      const confirmedKeys = new Set(args.savedPaths.map(pathKey));
      // 只认交给助手的那批快照（pendingJson）；没有 pending 记录时
      // （助手手动拉取落盘后回写）按当前锁定资产清单匹配路径。
      let batch = parseSnapshots(row?.pendingJson);
      if (batch.length === 0 && confirmedKeys.size > 0) {
        const materials = await buildMaterials(ctx, args.projectId).catch(() => null);
        batch = (materials?.assets ?? []).map(snapshotOf);
      }
      const confirmed = batch.filter(
        (s) => s.relativePath.startsWith("assets/") && confirmedKeys.has(pathKey(s.fullPath)),
      );
      const savedAssets = mergeSnapshots(parseSnapshots(row?.savedJson), confirmed);
      // 未确认的留在 pending 里（下一轮兜底/重试还能对上），
      // 不整批清掉；全部确认完 pending 自然为空。
      const stillPending = batch.filter((s) => !confirmedKeys.has(pathKey(s.fullPath)));
      const values = {
        projectId: args.projectId,
        status: args.partial ? "running" : args.ok ? "done" : "failed",
        detail: args.detail || (args.ok ? `已保存并校验 ${args.savedPaths.length} 张` : "保存失败"),
        savedJson: JSON.stringify(savedAssets),
        pendingJson: JSON.stringify(stillPending),
        updatedAt: new Date(),
      };
      await db.insert(schema.saveStatus).values(values)
        .onConflictDoUpdate({ target: schema.saveStatus.projectId, set: values });
      // 不 invalidateQueries（理由同 confirmProjectDeleted）：保存状态
      // 由界面轮询 getSaveStatus 局部更新，存完停留在原地，不整页刷新。
      return { ok: true, savedAssets };
    },
  }),

  getSaveStatus: defineAction({
    description: "查询某项目素材保存/删除到助手电脑的真实状态（idle/running/prepared/done/failed，或删除的 deleting/deleted/delete-failed，与说明），并返回逐张已确认存入助手电脑的锁定资产快照 savedAssets（编号/路径/imageId/blobKey），界面据此算待存张数。旧数据只有整批 done 记录时，按当前锁定图一次性迁移为逐张已存快照。",
    request: z.object({ projectId: z.number().int().positive() }),
    response: z.object({
      status: z.string(),
      detail: z.string(),
      updatedAt: z.string().nullable(),
      savedAssets: z.array(savedSnapshotOut),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.saveStatus)
        .where(eq(schema.saveStatus.projectId, args.projectId));
      let savedAssets = parseSnapshots(row?.savedJson);
      // 旧版只有整批 done（如「已保存并校验4张」）没有逐张记录：
      // 按现在锁定的图一次性快照为已存，之后换图才重新变待存。
      if (row && row.status === "done" && savedAssets.length === 0) {
        const materials = await buildMaterials(ctx, args.projectId).catch(() => null);
        if (materials && materials.assets.length > 0) {
          savedAssets = materials.assets.map(snapshotOf);
          await db.update(schema.saveStatus)
            .set({ savedJson: JSON.stringify(savedAssets) })
            .where(eq(schema.saveStatus.projectId, args.projectId));
        }
      }
      return {
        status: row?.status ?? "idle",
        detail: row?.detail ?? "",
        updatedAt: row ? row.updatedAt.toISOString() : null,
        savedAssets,
      };
    },
  }),

  requestKeyframeCheck: defineAction({
    description: "快速检测分镜图是否已保存：只查 ~/workspace/your_files/pet-factory/p<项目ID>/keyframes/Kxx-shotxx.png 等文件是否存在且大小>0，不读图不看内容。自动调用（进入分镜图步）只查未保存的镜、已确认存在的默认仍在，全部已保存时直接回上次结果不启动任务；手动「重新检测」force=true 才全量核对（含文件被删感知）。需要查时启动极简助手任务：一条命令批量 stat 待查文件后立刻 confirmKeyframeCheck 回写。响应 presentCodes 是上次检测结果，界面先秒显、后台更新。",
    request: z.object({
      projectId: z.number().int().positive(),
      force: z.boolean().optional(),
    }),
    response: z.object({
      ok: z.boolean(), spawned: z.boolean(), total: z.number(),
      status: z.string(), checkedAt: z.string().nullable(),
      presentCodes: z.array(z.string()), detail: z.string(),
    }),
    async handler(ctx, args) {
      const expected = await expectedKeyframes(ctx, args.projectId);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.keyframeChecks)
        .where(eq(schema.keyframeChecks.projectId, args.projectId));
      const valid = new Set(expected.shots.map((s) => s.code));
      const presentCodes = parsePresentCodes(row?.presentJson).filter((c) => valid.has(c));
      const checkedAt = row?.checkedAt ? row.checkedAt.toISOString() : null;
      const total = expected.shots.length;
      if (total === 0) {
        return { ok: true, spawned: false, total: 0, status: row?.status ?? "idle", checkedAt, presentCodes: [], detail: "还没有分镜" };
      }
      const presentSet = new Set(presentCodes);
      const missing = expected.shots.filter((s) => !presentSet.has(s.code));
      // 全部已保存：直接回上次结果，不启动助手任务——这是最常见也
      // 最该秒回的情况。文件被删由手动「重新检测」全量核对感知。
      if (!args.force && row?.checkedAt && missing.length === 0) {
        return { ok: true, spawned: false, total, status: "done", checkedAt, presentCodes, detail: `分镜图已保存 ${total}/${total} 镜` };
      }
      // 已有一轮在飞就不叠加（来回切步不刷任务；手动重新检测也等
      // 这一轮，20 秒还没回写才允许强制新开一轮，防两轮交叉回写）。
      if (row?.status === "checking" && Date.now() - row.updatedAt.getTime() < (args.force ? 20_000 : 90_000)) {
        return { ok: true, spawned: false, total, status: "checking", checkedAt, presentCodes, detail: "正在检测" };
      }
      // 自动检测只查未保存的镜（从未检测过则全查）；force 全量。
      const full = Boolean(args.force) || !row?.checkedAt;
      const toCheck = full ? expected.shots : missing;
      const base = full ? [] : presentCodes;
      const token = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
      const detail = full
        ? `正在全量检测 ${total} 镜…`
        : `后台检测未保存的 ${toCheck.length} 镜…`;
      const values = {
        projectId: args.projectId, status: "checking",
        presentJson: JSON.stringify(presentCodes),
        baseJson: JSON.stringify({ token, base }),
        detail, checkedAt: row?.checkedAt ?? null, updatedAt: new Date(),
      };
      await db.insert(schema.keyframeChecks).values(values)
        .onConflictDoUpdate({ target: schema.keyframeChecks.projectId, set: values });
      // 极简任务：一条命令批量 stat，拿到输出立刻回写。检测本身
      // 毫秒级，慢只慢在助手任务启动，所以提示词不给任何多余步骤：
      // 禁止读图、看内容、逐个推理、列目录、改任何文件。
      const stems = toCheck.map((s) => s.stem).join(" ");
      const cmd = `for p in ${stems}; do for e in png jpg jpeg webp; do f="$HOME/workspace/your_files/pet-factory/p${args.projectId}/keyframes/$p.$e"; [ -s "$f" ] && { echo "\${p%%-*}"; break; }; done; done; true`;
      const message = `只查文件是否存在，不要读图、不要看内容、不要逐个分析、不要改任何文件。立即用 exec 跑这一条命令（原样复制）：\n${cmd}\n输出每行一个镜号（如 K03），就是实际存在且大小>0的镜；没有输出就是一个都没有。拿到输出后立刻调用 confirmKeyframeCheck 回写 {projectId:${args.projectId}, presentCodes:[输出的镜号], detail:"", token:"${token}"}，然后结束。不要做其他任何事。`;
      const result = await ctx.agent.spawnTask(message, {
        expectsAction: "confirmKeyframeCheck",
        dedupeKey: `pet-factory-kfcheck-p${args.projectId}-${token}`,
      });
      if (!result.ok) {
        await db.update(schema.keyframeChecks)
          .set({ status: "failed", detail: `检测任务启动失败：${result.error}`, updatedAt: new Date() })
          .where(eq(schema.keyframeChecks.projectId, args.projectId));
        return { ok: true, spawned: false, total, status: "failed", checkedAt, presentCodes, detail: result.error };
      }
      return { ok: true, spawned: true, total, status: "checking", checkedAt, presentCodes, detail };
    },
  }),

  confirmKeyframeCheck: defineAction({
    description: "助手跑完一条 stat 命令后回写检测结果：presentCodes 是本轮查到的、实际存在且大小>0的镜号（如 K01、K02），token 原样带回本轮标识。自动检测（只查未保存的镜）时空间把结果与已确认存在的镜取并集；全量检测时整体替换，文件被删自动变回未保存。旧轮次的迟到回写会被忽略。",
    request: z.object({
      projectId: z.number().int().positive(),
      presentCodes: z.array(z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/)).max(200),
      detail: z.string().max(500),
      token: z.string().max(40).optional(),
    }),
    response: z.object({ ok: z.boolean(), presentCodes: z.array(z.string()) }),
    async handler(ctx, args) {
      const expected = await expectedKeyframes(ctx, args.projectId);
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.keyframeChecks)
        .where(eq(schema.keyframeChecks.projectId, args.projectId));
      const { token, base } = parseCheckBase(row?.baseJson);
      // 旧一轮任务迟到回写（token 对不上本轮）：忽略，保留现状，
      // 防它把新一轮已确认的镜覆盖掉。
      if (token && args.token !== token) {
        return { ok: true, presentCodes: parsePresentCodes(row?.presentJson) };
      }
      const valid = new Set(expected.shots.map((s) => s.code));
      const found = new Set([...base, ...args.presentCodes].filter((c) => valid.has(c)));
      const presentCodes = expected.shots.map((s) => s.code).filter((c) => found.has(c));
      const now = new Date();
      const values = {
        projectId: args.projectId, status: "done",
        presentJson: JSON.stringify(presentCodes),
        baseJson: "[]",
        detail: args.detail || `检测到 ${presentCodes.length}/${expected.shots.length} 镜已保存`,
        checkedAt: now, updatedAt: now,
      };
      await db.insert(schema.keyframeChecks).values(values)
        .onConflictDoUpdate({ target: schema.keyframeChecks.projectId, set: values });
      // 不 invalidateQueries（理由同 confirmProjectDeleted）：检测结果
      // 由界面轮询 getKeyframeCheck 局部更新计数与折叠。以前这里失效
      // 全部查询，整份 state 重拉像刷新重进，重进又发新检测，反复循环
      // 到用户连提示词都复制不了。
      return { ok: true, presentCodes };
    },
  }),

  getKeyframeCheck: defineAction({
    description: "查询某项目分镜图自动检测状态（idle/checking/done/failed）、检测到已保存的镜号集合 presentCodes 与上次检测时间；界面轮询它更新计数并折叠已保存的镜卡。",
    request: z.object({ projectId: z.number().int().positive() }),
    response: z.object({
      status: z.string(),
      presentCodes: z.array(z.string()),
      detail: z.string(),
      checkedAt: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.keyframeChecks)
        .where(eq(schema.keyframeChecks.projectId, args.projectId));
      return {
        status: row?.status ?? "idle",
        presentCodes: parsePresentCodes(row?.presentJson),
        detail: row?.detail ?? "",
        checkedAt: row?.checkedAt ? row.checkedAt.toISOString() : null,
      };
    },
  }),

} satisfies ActionsModule;
