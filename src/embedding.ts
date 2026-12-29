/**
 * Embedding 统一入口 — 根据 `embedBackend` 路由到本地 (on-device) 或远程 (API) 实现
 *
 * - "local"  → ternlight-mini-cn (WASM, 384 维, 中英双语, 无网络)
 * - "remote" → OpenAI-compatible HTTP API（默认，向后兼容）
 *
 * 公共 API 与 0.x 完全一致，仅新增最后一个可选参数 `embedBackend`。
 * 旧调用方未传该参数时默认 "remote"，行为不变。
 */

import {
  LOCAL_VECTOR_DIM,
  DEFAULT_EMBED_MODEL,
  effectiveRemoteModel,
  getKnownRemoteVectorDim,
  remoteVectorDimKey,
  getCachedLearnedRemoteDim,
  rememberLearnedRemoteDim,
} from "./embedding-space";
import { normalizeBaseURL, resolveEmbedConfig } from "./service-config";
import { getSettings, saveSettings } from "./db";
import {
  localEmbed,
  localEmbedQuery,
  localBatchEmbed,
  testLocalEmbedding,
  LOCAL_EMBEDDING_DIM,
  LOCAL_MODEL_NAME,
} from "./embedding-local";

export const DEFAULT_BASE_URL = "https://api.openai.com/v1";
/** 默认远程 embedding 模型（唯一真相源在 embedding-space.ts） */
export const DEFAULT_MODEL = DEFAULT_EMBED_MODEL;
const MAX_INPUT_LENGTH = 8000;

/** 嵌入后端选择 */
export type EmbedBackend = "local" | "remote";

/** 缓存配置 */
const CACHE_CONFIG = {
  maxSize: 100, // 最大缓存条目数
  ttlMs: 30 * 60 * 1000, // 缓存过期时间 30 分钟
};

/** 缓存条目 */
interface CacheEntry {
  embedding: number[];
  timestamp: number;
}

/** LRU 缓存 */
class EmbeddingCache {
  private cache = new Map<string, CacheEntry>();
  private maxSize: number;
  private ttlMs: number;

  constructor(maxSize: number, ttlMs: number) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
  }

  /** 生成缓存 key，加入 backend/context/model 前缀避免混用 */
  private hash(
    text: string,
    context: "query" | "doc" = "doc",
    model: string = DEFAULT_MODEL,
    backend: EmbedBackend = "remote",
  ): string {
    return `${backend}:${model}:${context}:${text.trim().toLowerCase()}`;
  }

  get(
    text: string,
    context: "query" | "doc" = "doc",
    model: string = DEFAULT_MODEL,
    backend: EmbedBackend = "remote",
  ): number[] | null {
    const key = this.hash(text, context, model, backend);
    const entry = this.cache.get(key);

    if (!entry) return null;

    if (Date.now() - entry.timestamp > this.ttlMs) {
      this.cache.delete(key);
      return null;
    }

    this.cache.delete(key);
    this.cache.set(key, entry);

    return entry.embedding;
  }

  set(
    text: string,
    embedding: number[],
    context: "query" | "doc" = "doc",
    model: string = DEFAULT_MODEL,
    backend: EmbedBackend = "remote",
  ): void {
    const key = this.hash(text, context, model, backend);

    if (this.cache.has(key)) {
      this.cache.delete(key);
    }

    while (this.cache.size >= this.maxSize) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) {
        this.cache.delete(firstKey);
      }
    }

    this.cache.set(key, {
      embedding,
      timestamp: Date.now(),
    });
  }

  clear(): void {
    this.cache.clear();
  }

  stats(): { size: number; maxSize: number } {
    return {
      size: this.cache.size,
      maxSize: this.maxSize,
    };
  }

  has(
    text: string,
    context: "query" | "doc" = "doc",
    model: string = DEFAULT_MODEL,
    backend: EmbedBackend = "remote",
  ): boolean {
    const key = this.hash(text, context, model, backend);
    const entry = this.cache.get(key);
    if (!entry) return false;
    if (Date.now() - entry.timestamp > this.ttlMs) {
      this.cache.delete(key);
      return false;
    }
    return true;
  }
}

const embeddingCache = new EmbeddingCache(
  CACHE_CONFIG.maxSize,
  CACHE_CONFIG.ttlMs,
);

export interface EmbeddingResponse {
  object: string;
  data: Array<{
    object: string;
    embedding: number[];
    index: number;
  }>;
  model: string;
  usage: {
    prompt_tokens: number;
    total_tokens: number;
  };
}

export interface EmbeddingError {
  error?: { message?: string; type?: string; code?: number };
  message?: string;
}

/**
 * 解析 embedding 模型名称（本地后端始终返回本地模型标签）
 */
function resolveModel(model: string | undefined, backend: EmbedBackend): string {
  if (backend === "local") return LOCAL_MODEL_NAME;
  return model || DEFAULT_MODEL;
}

/**
 * 单条 embedding — 根据 backend 分派
 *
 * 返回 shape 保持 { embedding, tokens, cached } 不变
 */
export async function getEmbedding(
  text: string,
  apiKey: string,
  signal?: AbortSignal,
  model: string = DEFAULT_MODEL,
  baseURL: string = DEFAULT_BASE_URL,
  context: "query" | "doc" = "doc",
  backend: EmbedBackend = "remote",
): Promise<{ embedding: number[]; tokens: number; cached: boolean }> {
  const effectiveModel = resolveModel(model, backend);

  // 缓存查询
  const cached = embeddingCache.get(text, context, effectiveModel, backend);
  if (cached) {
    return { embedding: cached, tokens: 0, cached: true };
  }

  let embedding: number[];
  let tokens = 0;

  if (backend === "local") {
    // 本地后端：忽略 apiKey / baseURL / model；忽略 signal（同步 CPU 调用）
    // 不加零填充 —— Orama schema 维度由 getEmbeddingDim() 决定（local=384）
    // ternlight-mini-cn 是非对称双语模型：查询走 embed_query（[QRY] 标记），
    // 文档走 embed_document（[DOC] 标记），混用会显著拉低检索相似度。
    embedding =
      context === "query" ? await localEmbedQuery(text) : await localEmbed(text);
  } else {
    // 远程后端
    const truncatedText = text.slice(0, MAX_INPUT_LENGTH);
    const endpoint = `${normalizeBaseURL(baseURL)}/embeddings`;

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        input: truncatedText,
      }),
      signal,
    });

    if (!response.ok) {
      const error = (await response.json().catch(() => ({}))) as EmbeddingError;
      throw new Error(
        error.error?.message || error.message || `API error: ${response.status}`,
      );
    }

    const data = (await response.json()) as EmbeddingResponse;
    embedding = data.data[0].embedding;
    tokens = data.usage.total_tokens;

    await observeRemoteDim(model, baseURL, embedding.length);
  }

  embeddingCache.set(text, embedding, context, effectiveModel, backend);

  return { embedding, tokens, cached: false };
}

/**
 * 自定义模型维度学习：把 API 实际返回的维度写入 settings.embedModelDims。
 *
 * 内建维度表（MODEL_VECTOR_DIMS）未收录的模型不能一律假定 1024：
 * 首次观察后记住真实维度，后续 getEmbeddingDim / 空间指纹 / 维度校验都复用，
 * 避免“schema 1024 + 向量 768”导致向量被 Orama 静默丢弃。
 *
 * 写操作串行化，并用进程内缓存避免每次嵌入都读 storage。
 */
const PROBE_TIMEOUT_MS = 5000;
const PROBE_FAILURE_TTL_MS = 60_000;

export type RemoteDimChangeHandler = () => Promise<void> | void;

let remoteDimChangeHandler: RemoteDimChangeHandler | null = null;

/** 注册自定义模型维度变化回调（由 background 注入，触发运行期空间重建） */
export function registerRemoteDimChangeHandler(
  handler: RemoteDimChangeHandler,
): void {
  remoteDimChangeHandler = handler;
}

interface LearnDimResult {
  /** 维度是否发生了变化（新增或修正） */
  changed: boolean;
  /** 是否已成功持久化（或确认无需写入） */
  persisted: boolean;
}

let dimWriteQueue: Promise<void> = Promise.resolve();

async function learnRemoteVectorDim(
  model: string,
  baseURL: string,
  dim: number,
): Promise<LearnDimResult> {
  const effectiveModel = effectiveRemoteModel(model);
  const key = remoteVectorDimKey(baseURL, effectiveModel);

  // 进程内缓存命中：无需再读 storage，也没有变化需要通知
  if (getCachedLearnedRemoteDim(baseURL, effectiveModel) === dim) {
    return Promise.resolve({ changed: false, persisted: true });
  }

  const runPromise = dimWriteQueue.then(async (): Promise<LearnDimResult> => {
    const settings = await getSettings();
    const existing = settings.embedModelDims?.[key];
    if (existing === dim) {
      rememberLearnedRemoteDim(baseURL, effectiveModel, dim);
      return { changed: false, persisted: true };
    }
    await saveSettings({
      embedModelDims: { ...(settings.embedModelDims ?? {}), [key]: dim },
    });
    rememberLearnedRemoteDim(baseURL, effectiveModel, dim);
    console.log(
      `[embedding] Learned dimension ${dim} for custom model "${effectiveModel}"` +
        (existing ? ` (was ${existing})` : ""),
    );
    return { changed: true, persisted: true };
  });

  // 队列本身永不 reject，避免一次失败卡死后续写
  dimWriteQueue = runPromise.then(
    () => undefined,
    () => undefined,
  );

  let result: LearnDimResult;
  try {
    result = await runPromise;
  } catch (error) {
    console.warn("[embedding] Failed to persist learned model dimension:", error);
    return { changed: false, persisted: false };
  }

  if (result.changed && remoteDimChangeHandler) {
    try {
      await remoteDimChangeHandler();
    } catch (error) {
      console.warn("[embedding] Remote dim change handler failed:", error);
    }
  }

  return result;
}

/**
 * 观察并校验远程 embedding 响应维度。
 * - 内建模型：必须与已知维度一致，否则直接报错（配置/模型名有误）
 * - 自定义模型：接受实际维度并持久化，不抛错
 */
async function observeRemoteDim(
  model: string,
  baseURL: string,
  actualDim: number,
): Promise<void> {
  const effectiveModel = effectiveRemoteModel(model);
  const known = getKnownRemoteVectorDim(effectiveModel);
  if (known !== undefined) {
    if (actualDim !== known) {
      throw new Error(
        `Embedding 维度不匹配：模型 ${effectiveModel} 返回 ${actualDim} 维，` +
          `但内建表记录为 ${known} 维。请在设置中确认模型名是否正确。`,
      );
    }
    return;
  }
  await learnRemoteVectorDim(effectiveModel, baseURL, actualDim);
}

/**
 * 探测当前远程配置的 embedding 维度（仅针对内建表未收录且尚未学习的模型）。
 *
 * 在向量空间守卫 / 搜索引擎初始化之前调用：schema 维度、指纹和校验都依赖
 * 它。local 后端、缺 API Key、内建模型或已学习过的模型直接返回；
 * 探测失败仅告警并进入冷却期，后续真实嵌入响应仍会触发学习。
 */
let dimProbePromise: Promise<void> | null = null;
let dimProbeFailure: { key: string; at: number } | null = null;

export function ensureRemoteVectorDim(): Promise<void> {
  if (!dimProbePromise) {
    dimProbePromise = probeUnknownRemoteDim().finally(() => {
      dimProbePromise = null;
    });
  }
  return dimProbePromise;
}

async function probeUnknownRemoteDim(): Promise<void> {
  let failureKey: string | null = null;
  try {
    const settings = await getSettings();
    const cfg = resolveEmbedConfig(settings);
    if (cfg.backend !== "remote" || !cfg.apiKey) return;
    const model = effectiveRemoteModel(cfg.model);
    if (getKnownRemoteVectorDim(model) !== undefined) return;
    const key = remoteVectorDimKey(cfg.baseURL, model);
    if (settings.embedModelDims?.[key]) {
      rememberLearnedRemoteDim(cfg.baseURL, model, settings.embedModelDims[key]);
      return;
    }

    failureKey = `${cfg.baseURL}|${model}|${cfg.apiKey}`;
    if (
      dimProbeFailure &&
      dimProbeFailure.key === failureKey &&
      Date.now() - dimProbeFailure.at < PROBE_FAILURE_TTL_MS
    ) {
      return;
    }

    const response = await fetch(`${cfg.baseURL}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, input: "test" }),
      signal: AbortSignal.timeout?.(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      const error = (await response.json().catch(() => ({}))) as EmbeddingError;
      throw new Error(
        error.error?.message ||
          error.message ||
          `probe API error: ${response.status}`,
      );
    }
    const data = (await response.json()) as EmbeddingResponse;
    const dim = data.data?.[0]?.embedding?.length;
    if (typeof dim !== "number" || !Number.isInteger(dim) || dim <= 0) {
      throw new Error("probe response did not contain a valid embedding vector");
    }
    const result = await learnRemoteVectorDim(model, cfg.baseURL, dim);
    if (!result.persisted) {
      throw new Error("observed dimension could not be persisted");
    }
    dimProbeFailure = null;
    console.log(
      `[embedding] Probed dimension ${dim} for custom model "${model}" (${cfg.baseURL})`,
    );
  } catch (error) {
    if (failureKey) {
      dimProbeFailure = { key: failureKey, at: Date.now() };
    }
    console.warn(
      "[embedding] Failed to probe custom model dimension; will learn on first embedding:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** 单次 API 请求最大批量条数（仅远程后端使用） */
const MAX_BATCH_CHUNK = 32;

/**
 * 批量 embedding — 根据 backend 分派
 *
 * 传入 signal 时支持中途取消（远程后端会在分块边界与 HTTP 请求上生效）：
 * 取消会抛出 AbortError，调用方应结合 signal.aborted 判断是「用户停止」而非真实失败。
 */
export async function batchEmbedTexts(
  texts: string[],
  apiKey: string,
  model: string = DEFAULT_MODEL,
  baseURL: string = DEFAULT_BASE_URL,
  backend: EmbedBackend = "remote",
  signal?: AbortSignal,
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const effectiveModel = resolveModel(model, backend);
  const results: number[][] = new Array(texts.length);
  const uncachedIndices: number[] = [];
  const uncachedTexts: string[] = [];

  // 1. 检查缓存
  texts.forEach((text, i) => {
    const cached = embeddingCache.get(text, "doc", effectiveModel, backend);
    if (cached) {
      results[i] = cached;
    } else {
      uncachedIndices.push(i);
      uncachedTexts.push(text);
    }
  });

  if (uncachedTexts.length === 0) return results;

  if (signal?.aborted) {
    throw new DOMException("Embedding aborted", "AbortError");
  }

  console.log(
    `[embedding] Cache hit: ${texts.length - uncachedTexts.length}/${texts.length} (backend=${backend})`,
  );

  // 2. 本地后端：串行推理（维度 = LOCAL_VECTOR_DIM）
  if (backend === "local") {
    const vectors = await localBatchEmbed(uncachedTexts);
    vectors.forEach((vec, i) => {
      const globalIdx = uncachedIndices[i];
      results[globalIdx] = vec;
      embeddingCache.set(uncachedTexts[i], vec, "doc", effectiveModel, backend);
    });
    return results;
  }

  // 3. 远程后端：分批 HTTP 请求
  const truncated = uncachedTexts.map((t) => t.slice(0, MAX_INPUT_LENGTH));
  const endpoint = `${normalizeBaseURL(baseURL)}/embeddings`;

  for (
    let chunkStart = 0;
    chunkStart < truncated.length;
    chunkStart += MAX_BATCH_CHUNK
  ) {
    // 分块边界检查取消：已完成的分块已写入缓存，下次重跑可直接命中
    if (signal?.aborted) {
      throw new DOMException("Embedding aborted", "AbortError");
    }

    const chunkTexts = truncated.slice(
      chunkStart,
      chunkStart + MAX_BATCH_CHUNK,
    );
    const chunkOriginals = uncachedTexts.slice(
      chunkStart,
      chunkStart + MAX_BATCH_CHUNK,
    );
    const chunkIndices = uncachedIndices.slice(
      chunkStart,
      chunkStart + MAX_BATCH_CHUNK,
    );

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        input: chunkTexts,
      }),
      signal,
    });

    if (!response.ok) {
      const error = (await response.json().catch(() => ({}))) as EmbeddingError;
      throw new Error(
        error.error?.message ||
          error.message ||
          `API error: ${response.status}`,
      );
    }

    const data = (await response.json()) as EmbeddingResponse;
    const embeddings = data.data
      .sort((a, b) => a.index - b.index)
      .map((d) => d.embedding);

    if (embeddings.length > 0) {
      const dim = embeddings[0].length;
      if (embeddings.some((e) => e.length !== dim)) {
        throw new Error(
          `Embedding 批量响应维度不一致：模型 ${effectiveRemoteModel(model)} 同批返回了 ${dim} 维和 ` +
            `${embeddings.find((e) => e.length !== dim)?.length} 维向量`,
        );
      }
      await observeRemoteDim(model, baseURL, dim);
    }

    embeddings.forEach((embedding, i) => {
      const globalIdx = chunkIndices[i];
      results[globalIdx] = embedding;
      embeddingCache.set(chunkOriginals[i], embedding, "doc", effectiveModel, backend);
    });
  }

  return results;
}

/**
 * BGE-M3 等指令型 embedding 模型需要查询前缀才能正确对齐 query-doc 向量空间。
 * 本地后端 (ternlight-mini-cn) 用 embed_query/embed_document 角色标记对齐，
 * 不需要文本前缀。
 */
function getQueryInstructionPrefix(model: string, backend: EmbedBackend): string {
  if (backend === "local") return "";
  const lower = model.toLowerCase();
  if (
    lower.includes("bge") ||
    lower.includes("gte") ||
    lower.includes("e5") ||
    lower.includes("m3")
  ) {
    return "Represent this sentence for searching relevant passages: ";
  }
  return "";
}

/** 生成查询向量 (优先使用缓存，使用 query 上下文) */
export async function getQueryEmbedding(
  query: string,
  apiKey: string,
  signal?: AbortSignal,
  model: string = DEFAULT_MODEL,
  baseURL: string = DEFAULT_BASE_URL,
  backend: EmbedBackend = "remote",
): Promise<number[]> {
  const effectiveModel = resolveModel(model, backend);
  const instruction = getQueryInstructionPrefix(effectiveModel, backend);
  const { embedding } = await getEmbedding(
    instruction + query,
    apiKey,
    signal,
    model,
    baseURL,
    "query",
    backend,
  );
  return embedding;
}

/**
 * 测试 API Key / 本地引擎可用性
 *
 * - local: 直接调用本地引擎一次，确认输出维度正确
 * - remote: 发送一次测试 embedding 请求
 */
export async function testApiKey(
  apiKey: string,
  model: string = DEFAULT_MODEL,
  baseURL: string = DEFAULT_BASE_URL,
  backend: EmbedBackend = "remote",
): Promise<true> {
  if (backend === "local") {
    return testLocalEmbedding();
  }
  await getEmbedding("test", apiKey, undefined, model, baseURL, "doc", backend);
  return true;
}

/** 清空向量缓存（local + remote 共享同一缓存实例，键含 backend 前缀互不干扰） */
export function clearEmbeddingCache(): void {
  embeddingCache.clear();
}

/** 获取缓存统计 */
export function getCacheStats(): { size: number; maxSize: number } {
  return embeddingCache.stats();
}

/** 检查查询向量是否已缓存 */
export function hasCachedQuery(
  query: string,
  model: string = DEFAULT_MODEL,
  backend: EmbedBackend = "remote",
): boolean {
  const effectiveModel = resolveModel(model, backend);
  return embeddingCache.has(query, "query", effectiveModel, backend);
}

/** 重新导出本地模型元数据 / 向量维度（供 UI 展示与索引维度推导） */
export { LOCAL_EMBEDDING_DIM, LOCAL_MODEL_NAME, LOCAL_VECTOR_DIM };
