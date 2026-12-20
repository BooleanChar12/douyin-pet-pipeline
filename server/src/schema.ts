import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Legacy canvas table kept so old data is not destroyed; the wizard UI no
// longer reads or writes it.
export const canvasState = sqliteTable("canvas_state", {
  id: integer("id").primaryKey(),
  json: text("json").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const images = sqliteTable("images", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind", { enum: ["reference", "generated", "video"] }).notNull(),
  blobKey: text("blob_key").notNull(),
  filename: text("filename").notNull(),
  mimeType: text("mime_type"),
  width: integer("width"),
  height: integer("height"),
  refType: text("ref_type"),
  note: text("note"),
  description: text("description"),
  prompt: text("prompt"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const storyboard = sqliteTable("storyboard", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  imageId: integer("image_id").notNull(),
  sortOrder: integer("sort_order").notNull(),
  sourceLabel: text("source_label").notNull(),
  promptSnapshot: text("prompt_snapshot"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  title: text("title").notNull(),
  template: text("template").notNull(),
  status: text("status").notNull().default("筹备中"),
  dataJson: text("data_json").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const templates = sqliteTable("templates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  dataJson: text("data_json").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const characters = sqliteTable("characters", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  dataJson: text("data_json").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Locked material bytes prepared for the assistant to pull (per asset,
// base64, chunked upload from the client). The space server cannot write
// to the assistant's real disk — its filesystem is a sandbox — so the
// assistant pulls these via exportMaterialData and writes the real files.
export const materialExports = sqliteTable("material_exports", {
  projectId: integer("project_id").notNull(),
  code: text("code").notNull(),
  relativePath: text("relative_path").notNull(),
  mimeType: text("mime_type").notNull().default("image/png"),
  dataBase64: text("data_base64").notNull().default(""),
  complete: integer("complete").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Real save-to-assistant-disk status, written back by the assistant task
// only after it has written and verified the files on the real disk.
export const saveStatus = sqliteTable("save_status", {
  projectId: integer("project_id").primaryKey(),
  status: text("status").notNull().default("idle"),
  detail: text("detail").notNull().default(""),
  // Per-asset snapshots confirmed saved to the assistant's disk
  // ([{code, relativePath, fullPath, imageId, blobKey}]): the asset-step
  // button counts locked assets NOT in here (or whose image/path changed
  // since) as 待存. pendingJson snapshots the batch currently handed to
  // the assistant so confirmSavedToDisk marks exactly what was sent.
  savedJson: text("saved_json").notNull().default("[]"),
  pendingJson: text("pending_json").notNull().default("[]"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 分镜图自动检测结果：进入分镜图步（及视频/发布步）时助手核对
// ~/workspace/your_files/pet-factory/p<项目ID>/keyframes/ 下每镜
// Kxx-shotxx.png 是否真实存在，presentJson 是检测到有图的镜号集合。
// 这是分镜图保存状态的唯一真相，取代旧的手动「标记已保存」。
export const keyframeChecks = sqliteTable("keyframe_checks", {
  projectId: integer("project_id").primaryKey(),
  status: text("status").notNull().default("idle"),
  presentJson: text("present_json").notNull().default("[]"),
  // 本轮检测的合并基底 {token, base}：自动检测只查未保存的镜，
  // base 是已确认存在的镜号，confirm 时与新查到的取并集；手动
  // 重新检测（全量）base 为空、结果整体替换（文件被删能感知）。
  // token 防旧一轮任务迟到回写覆盖新一轮结果。
  baseJson: text("base_json").notNull().default("[]"),
  detail: text("detail").notNull().default(""),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  apiBaseUrl: text("api_base_url").notNull().default(""),
  apiKey: text("api_key").notNull().default(""),
  apiModel: text("api_model").notNull().default(""),
  apiEnabled: integer("api_enabled").notNull().default(0),
});
