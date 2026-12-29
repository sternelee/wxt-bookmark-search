/**
 * Embedding 向量空间标识 — 判断存量向量是否与当前后端匹配
 *
 * local (on-device, ternlight-mini-cn) 与 remote (HTTP API) 是两个**互不兼容**的
 * 向量空间：维度不同、语义空间也不同。任何持久化的向量（Orama 索引、Dexie
 * 记录）都必须与产生它的空间绑定，否则查询向量会与文档向量做无意义的余弦
 * 相似度 —— 搜索「还能用」，但结果静默变差。
 *
 * 判定规则：
 * - 本地后端的向量一定是 384 维
 * - 远程模型的维度由模型决定：内建模型查 `MODEL_VECTOR_DIMS`，
 *   自定义模型使用 `settings.embedModelDims` 中探测到的维度；
 *   从未探测过的未知模型才回落到 1024
 */
import type { Settings } from "./types";
import { normalizeEmbedContentMode } from "./types";
import { normalizeBaseURL, resolveEmbedConfig } from "./service-config";

/** 本地 on-device 引擎维度（由 ternlight-mini-cn 硬编码） */
export const LOCAL_VECTOR_DIM = 384;

/**
 * 远程模型的已知维度表。
 *
 * 之前这里是单个常量 `REMOTE_VECTOR_DIM = 1024`，但默认模型是
 * text-embedding-3-small（1536 维）—— Orama schema 按 1024 建，
 * 而 API 返回 1536 维向量，`partitionByVectorDimensions` 会把每一条
 * 记录都当异维丢弃，向量搜索静默失效（关键词搜索仍工作，所以不易察觉）。
 *
 * 维度必须由模型决定。空模型按 DEFAULT_EMBED_MODEL 处理；表里没有的模型
 * 优先使用已探测并持久化的实际维度（settings.embedModelDims），
 * 从未探测过时才回落到 DEFAULT_REMOTE_VECTOR_DIM（1024）。
 */
/** 默认远程 embedding 模型名（embedding.ts 的 DEFAULT_MODEL 从这里 re-export） */
export const DEFAULT_EMBED_MODEL = "text-embedding-3-small";

const MODEL_VECTOR_DIMS: Record<string, number> = {
  // OpenAI
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
  "text-embedding-ada-002": 1536,
  // BAAI BGE（维度取自各模型 config.json 的 hidden_size）
  "BAAI/bge-m3": 1024,
  "BAAI/bge-large-zh-v1.5": 1024,
  "BAAI/bge-large-en-v1.5": 1024,
  "BAAI/bge-base-zh-v1.5": 768,
  "BAAI/bge-base-en-v1.5": 768,
  "BAAI/bge-small-zh-v1.5": 512,
  "BAAI/bge-small-en-v1.5": 384,
};

/** 未知模型的后备维度（沿用历史值，保持既有索引可加载） */
export const DEFAULT_REMOTE_VECTOR_DIM = 1024;

/** 远程 API 默认索引维度（未知模型的后备值） */
export const REMOTE_VECTOR_DIM = DEFAULT_REMOTE_VECTOR_DIM;

/** 解析远程维度时可用的上下文（自定义模型需要 baseURL + 已探测维度） */
export interface RemoteDimContext {
  baseURL?: string;
  learnedDims?: Record<string, number>;
}

/** 规范化远程模型名（空模型等价于默认模型） */
export function effectiveRemoteModel(model: string | undefined): string {
  return (model || "").trim() || DEFAULT_EMBED_MODEL;
}

/** 自定义模型已探测维度的存储 key（baseURL 规范化后与模型名组合） */
export function remoteVectorDimKey(
  baseURL: string,
  model: string | undefined,
): string {
  return `${normalizeBaseURL(baseURL)}|${effectiveRemoteModel(model)}`;
}

/** 进程内缓存已探测维度，避免每次嵌入都读取 browser.storage */
const learnedRemoteDimCache = new Map<string, number>();

/** 读取进程内缓存的自定义模型维度 */
export function getCachedLearnedRemoteDim(
  baseURL: string,
  model: string | undefined,
): number | undefined {
  return learnedRemoteDimCache.get(remoteVectorDimKey(baseURL, model));
}

/** 记录已持久化的自定义模型维度 */
export function rememberLearnedRemoteDim(
  baseURL: string,
  model: string | undefined,
  dim: number,
): void {
  learnedRemoteDimCache.set(remoteVectorDimKey(baseURL, model), dim);
}

/** 清空进程内维度缓存（重置设置时调用，避免残留） */
export function clearLearnedRemoteDimCache(): void {
  learnedRemoteDimCache.clear();
}

/** 按模型名查找内建维度表；未收录返回 undefined（支持大小写 / 服务商前缀） */
export function getKnownRemoteVectorDim(
  model: string | undefined,
): number | undefined {
  const name = effectiveRemoteModel(model);
  const exact = MODEL_VECTOR_DIMS[name];
  if (exact) return exact;
  const tail = name.split("/").pop()?.toLowerCase();
  if (tail) {
    for (const [key, dim] of Object.entries(MODEL_VECTOR_DIMS)) {
      if (key.split("/").pop()?.toLowerCase() === tail) return dim;
    }
  }
  return undefined;
}

/**
 * 解析远程模型对应的向量维度。
 *
 * 顺序：内建维度表 → 已探测并持久化的自定义模型维度 → 后备值 1024。
 * 模型名可能带服务商前缀（如 `BAAI/bge-m3`）或大小写差异，因此先精确匹配，
 * 再按最后一段路径名做大小写无关的模糊匹配。
 */
export function getRemoteVectorDim(
  model: string | undefined,
  context: RemoteDimContext = {},
): number {
  // 空模型必须返回默认模型的维度：getEmbedding(model = DEFAULT_MODEL) 会把
  // undefined 解析成默认模型，Orama schema 也按同一结果建。若这里回落 1024，
  // 校验用 1536、schema 用 1024，向量会被逐条丢弃（旧 bug 的翻版）。
  const known = getKnownRemoteVectorDim(model);
  if (known !== undefined) return known;

  if (context.baseURL) {
    const key = remoteVectorDimKey(context.baseURL, model);
    const learned = context.learnedDims?.[key] ?? learnedRemoteDimCache.get(key);
    if (typeof learned === "number" && Number.isInteger(learned) && learned > 0) {
      return learned;
    }
  }

  return DEFAULT_REMOTE_VECTOR_DIM;
}

/** 本地引擎在向量空间指纹中的模型标签（与 embedding-local 的 LOCAL_MODEL_NAME 一致） */
export const LOCAL_SPACE_MODEL = "ternlight-mini-cn";

/**
 * Orama 向量搜索的相似度阈值。Orama 默认 DEFAULT_SIMILARITY=0.8，对两个
 * 后端都过高：本地 ternlight-mini-cn 的相关对实测约 0.3-0.86，远程 BGE-M3 也
 * 常见 0.5-0.75 —— 默认阈值会把相关结果全部过滤掉（表现为向量/混合搜索
 * 返回空）。0.3 只剪除近似正交的内容，其余交给打分排序 + limit。
 */
export const VECTOR_SIMILARITY_THRESHOLD = 0.3;

/**
 * 后端对应的向量维度（供只有 backend 信息、拿不到 Settings 的调用方使用）。
 *
 * 远程后端必须传 model 才能得到正确维度；不传时回落到后备值，
 * 仅适用于"还不知道模型"的早期调用。新代码请优先用 getEmbeddingDim(settings)。
 */
export function getDimForBackend(
  backend: "local" | "remote",
  model?: string,
  context: RemoteDimContext = {},
): number {
  return backend === "local"
    ? LOCAL_VECTOR_DIM
    : getRemoteVectorDim(model, context);
}

/** 当前设置对应的向量维度（Orama schema 使用） */
export function getEmbeddingDim(settings: Settings): number {
  const cfg = resolveEmbedConfig(settings);
  return getDimForBackend(cfg.backend, cfg.model, {
    baseURL: cfg.baseURL,
    learnedDims: settings.embedModelDims,
  });
}

/**
 * 当前设置对应的向量空间指纹（后端 + 服务地址 + 模型 + 维度 + 向量内容范围）。
 *
 * 包含 baseURL 是因为不同服务对同名模型可能返回完全不同的向量空间，
 * 这也是切换服务商时必须重建向量的原因。
 *
 * 包含 embedContentMode 是因为同一模型下，"摘要向量"和"全文向量"描述的
 * 是不同文本，混在一起会让相似度失去可比性 —— 必须整体重建而非增量补。
 */
export function embeddingSpaceId(settings: Settings): string {
  const cfg = resolveEmbedConfig(settings);
  const mode = normalizeEmbedContentMode(settings.embedContentMode);
  if (cfg.backend === "local") {
    return `local:${LOCAL_SPACE_MODEL}:${LOCAL_VECTOR_DIM}:${mode}`;
  }
  const dim = getRemoteVectorDim(cfg.model, {
    baseURL: cfg.baseURL,
    learnedDims: settings.embedModelDims,
  });
  return `remote:${cfg.baseURL}:${cfg.model || "default"}:${dim}:${mode}`;
}

/**
 * 把旧版指纹（不含向量内容范围后缀）归一化为当前格式。
 *
 * 指纹加入 embedContentMode 之前，存量值是 `remote:<url>:<model>:<dim>`。
 * 若直接与新版 `...:summary` 比较，所有老用户升级后都会被判定为"空间已变"
 * 而触发一次毫无必要的全量重建（远程后端还要为此付钱）。旧版行为等价于
 * summary，因此补上该后缀即可让升级成为无操作。
 */
export function normalizeLegacySpaceFingerprint(
  fingerprint: string | undefined,
): string | undefined {
  if (!fingerprint) return fingerprint;
  if (/:summary$|:fulltext$/.test(fingerprint)) return fingerprint;
  return `${fingerprint}:summary`;
}

/**
 * 判断指纹是否属于旧的本地引擎（@ternlight/mini）。
 *
 * 新旧本地模型都是 384 维，单靠 isVectorInSpace 的维度判定无法区分。
 * 旧模型是英文专用的（中文向量全部塌缩），升级到 ternlight-mini-cn 后
 * 必须重建。此函数让守卫能识别"维度相同但模型已换"的存量。
 */
export function isLegacyLocalSpace(fingerprint: string | undefined): boolean {
  if (!fingerprint) return false;
  return fingerprint.includes("local:ternlight/mini:");
}

/**
 * 判断一条已持久化向量是否属于当前向量空间。
 *
 * 远程后端此前只判断"不是 384 维"（即不是本地向量），这在维度硬编码为
 * 1024 时尚可，但模型维度实际由模型决定（1536 / 1024 / 768 / 512 …）。
 * 过松的判定会让 1536 维向量被当作合法，而 Orama schema 按 1024 建立，
 * 写入时被静默丢弃。现在按当前模型的确切维度校验。
 */
export function isVectorInSpace(
  vector: number[] | undefined,
  settings: Settings,
): boolean {
  if (!vector || vector.length === 0) return false;
  return vector.length === getEmbeddingDim(settings);
}
