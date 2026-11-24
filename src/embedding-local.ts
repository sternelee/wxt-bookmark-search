/**
 * 本地 (on-device) Embedding 适配 — 封装 ternlight-mini-cn (中英双语 WASM)
 *
 * 设计要点：
 * - 同步 CPU 推理 (WASM)，无网络调用
 * - 单例初始化，懒加载（首次调用时编译 wasm，之后缓存）
 * - 输出 384 维 L2-normalized Float32Array，词表 32000（中英）
 * - 角色标记：embedQuery / embedDocument（非对称双语检索）
 * - wasm 由 wxt.config.ts 构建钩子复制到 public/，运行时经
 *   chrome.runtime.getURL 获取（MV3 SW / offscreen / options 通用）
 *
 * 与 src/embedding.ts (远程 API) 通过 `embedBackend` 设置切换
 *
 * 为什么手动 instantiate：
 *   ternlight-mini-cn 只有 pkg-node / pkg-bundler 两个 target，没有旧包
 *   @ternlight/mini 的 pkg-web（`init(fetch(url))` 入口）。pkg-bundler 的
 *   tern_engine.js 用 `import * as wasm from "./tern_engine_bg.wasm"` 把 wasm
 *   当 ESM 资源，与本项目"fetch + getURL 运行时加载"的模型不兼容。
 *   因此把 wasm-bindgen glue (tern_engine_bg.js) vendor 到 src/lib/，这里
 *   手动 instantiate：fetch wasm bytes → 收集 glue 导出作为 imports →
 *   __wbg_set_wasm(instance.exports) → __wbindgen_start()。
 */

import {
  config_summary as _configSummary,
  embed_document as _embedDocument,
  embed_query as _embedQuery,
  __wbg_set_wasm,
} from "./lib/ternlight-glue";
import { LOCAL_VECTOR_DIM, LOCAL_SPACE_MODEL } from "./embedding-space";

/** Ternlight 引擎输出维度（hard-coded by ternlight-mini-cn） */
export const LOCAL_EMBEDDING_DIM = LOCAL_VECTOR_DIM;

/** 引擎信息（dimensions/format/vocab 等） */
export const LOCAL_MODEL_NAME = LOCAL_SPACE_MODEL;

const WASM_URL = "tern_engine_bg.wasm";

let initPromise: Promise<void> | null = null;
let initError: Error | null = null;

/** 解析扩展内 wasm 资源的绝对 URL（兼容测试环境回退到相对路径） */
function resolveWasmUrl(): string {
  try {
    const g = globalThis as unknown as {
      chrome?: { runtime?: { getURL?: (p: string) => string } };
    };
    if (typeof g.chrome?.runtime?.getURL === "function") {
      return g.chrome.runtime.getURL(WASM_URL);
    }
  } catch {
    /* fall through */
  }
  return WASM_URL;
}

/**
 * 收集 vendor glue 的全部导出作为 wasm imports。
 *
 * wasm-bindgen 的 `import * as wasm from "./tern_engine_bg.wasm"` 会由打包器
 * 把 glue 的 __wbg_* / __wbindgen_* 导出接到 wasm 的 imports 上。我们手动
 * instantiate，需要显式构造这个 imports 对象：module 名必须与 wasm 的
 * import 段一致（"./tern_engine_bg.js"），键为 glue 里所有函数导出。
 */
function buildWasmImports(): WebAssembly.Imports {
  // 用 import * 拿到 glue 的完整命名空间；wasm 的 import 段只需要函数导出。
  // 过滤出函数（排除 __wbg_set_wasm 等接收 Exports 的辅助函数），
  // 并断言为 WebAssembly.Imports 需要的 ImportValue 类型。
  const imports: Record<string, WebAssembly.ImportValue> = {};
  for (const [key, value] of Object.entries(glueNamespace)) {
    if (typeof value === "function") {
      imports[key] = value as WebAssembly.ImportValue;
    }
  }
  return { "./tern_engine_bg.js": imports };
}

// namespace import 用于构造 imports（上面的具名 import 用于日常调用）
import * as glueNamespace from "./lib/ternlight-glue";

/**
 * 懒加载并初始化 ternlight-mini-cn WASM 引擎（幂等，返回同一 Promise）。
 * 失败时缓存错误，避免重复下载/编译。
 */
export function ensureLocalEmbedding(): Promise<void> {
  if (initError) {
    return Promise.reject(initError);
  }
  if (!initPromise) {
    initPromise = (async () => {
      const response = await fetch(resolveWasmUrl());
      if (!response.ok) {
        throw new Error(
          `Failed to fetch local embedding wasm: ${response.status} ${response.statusText}`,
        );
      }
      const bytes = await response.arrayBuffer();
      const { instance } = await WebAssembly.instantiate(bytes, buildWasmImports());
      __wbg_set_wasm(instance.exports);
      // wasm-bindgen 的 start 段（externref table 初始化等）
      const start = (instance.exports as { __wbindgen_start?: () => void })
        .__wbindgen_start;
      if (typeof start === "function") start();
    })().then(
      () => undefined,
      (err: unknown) => {
        const e = err instanceof Error ? err : new Error(String(err));
        initError = e;
        initPromise = null;
        throw e;
      },
    );
  }
  return initPromise;
}

/** 引擎是否已就绪（init 完成且无错误） */
export function isLocalEmbeddingReady(): boolean {
  return initPromise !== null && initError === null;
}

/** 重置初始化状态（仅供测试 / 重建使用） */
export function resetLocalEmbedding(): void {
  initPromise = null;
  initError = null;
}

/** 引擎描述字符串（dimensions / format / vocab 等） */
export function getLocalEngineInfo(): string {
  return _configSummary();
}

/**
 * 单条 embedding 异步入口（确保 init 后调用，doc 角色）。
 * 返回普通 number[]，方便与远程 API 输出一致。
 */
export async function localEmbed(text: string): Promise<number[]> {
  await ensureLocalEmbedding();
  if (!text) return new Array(LOCAL_EMBEDDING_DIM).fill(0);
  return Array.from(_embedDocument(text));
}

/**
 * 查询向量（query 角色）。CN 模型用 [QRY]/[DOC] 非对称标记，
 * 查询必须走 embed_query 才能与文档向量正确对齐。
 */
export async function localEmbedQuery(text: string): Promise<number[]> {
  await ensureLocalEmbedding();
  if (!text) return new Array(LOCAL_EMBEDDING_DIM).fill(0);
  return Array.from(_embedQuery(text));
}

/**
 * 批量 embedding（串行执行，doc 角色）。
 * ternlight 是同步 CPU 推理，串行 32 条 ≈ 80ms，无需 worker pool。
 * 跳过空串以避免无意义计算。
 */
export async function localBatchEmbed(texts: string[]): Promise<number[][]> {
  await ensureLocalEmbedding();
  const out: number[][] = new Array(texts.length);
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    if (!t || t.length === 0) {
      out[i] = new Array(LOCAL_EMBEDDING_DIM).fill(0);
      continue;
    }
    out[i] = Array.from(_embedDocument(t));
  }
  return out;
}

/**
 * 单条 embedding 同步入口（不返回 Promise，doc 角色）。
 * 适用于 hot path（避免 await 开销）。调用方需自行捕获错误。
 */
export function localEmbedSync(text: string): number[] {
  return Array.from(_embedDocument(text));
}

/** 测试本地 embedding 是否可用 — 仅做一次 embed 试运行 */
export async function testLocalEmbedding(): Promise<true> {
  await ensureLocalEmbedding();
  const v = _embedDocument("test");
  if (!(v instanceof Float32Array) || v.length !== LOCAL_EMBEDDING_DIM) {
    throw new Error(
      `local embedding returned invalid output: ${v?.constructor?.name} len=${v?.length}`,
    );
  }
  return true;
}
