/**
 * 书签索引器
 * 负责提取网页内容并生成向量索引
 */

import type { BookmarkRecord, Settings } from "./types";
import { normalizeEmbedContentMode } from "./types";
import {
  getSettings,
  upsertBookmarks,
  updateBookmark,
  getIndexedBookmarks,
  getIndexedBookmarkIds,
  getIndexStats,
  getIndexedUrls,
  getFailureList,
  db,
  saveSettings,
} from "./db";
import { getEmbedding, batchEmbedTexts, testApiKey } from "./embedding";
import { getLLMProvider } from "./ai-providers/llm-base";
import { isEmbedConfigured, resolveEmbedConfig } from "./service-config";
import {
  upsertSearchEngineBatch,
  removeFromSearchEngine,
  removeManyFromSearchEngine,
  flushSaveSearchEngine,
} from "./search-engine";
import { beginSync, endSync } from "./sync-control";
import type { OrphanRecord, ReconcileResult } from "./reconcile";
import { canSafelyReconcile, findOrphanRecords } from "./reconcile";

/** 索引任务状态 */
interface IndexJob {
  bookmarkId: string;
  url: string;
  title: string;
  retryCount: number;
}

/** 索引队列 */
const queue: IndexJob[] = [];
let isProcessing = false;
let isPaused = false; // 暂停标志
let totalToProcess = 0; // 总待处理数
let processedCount = 0; // 已处理数
let pausedProcessedCount = 0; // pause 时保存的已处理数
let queueGeneration = 0;
let activeProcessingGeneration = 0;
const MAX_RETRIES = 2;
const CONTENT_FETCH_CONCURRENCY = 3;

/** 自适应限流器 */
class RateLimiter {
  private currentDelay: number;
  private consecutiveSuccesses = 0;

  constructor(
    private readonly name: string,
    private readonly config: {
      minDelay: number;
      maxDelay: number;
      baseDelay: number;
      backoffMultiplier: number;
      recoveryMultiplier: number;
      successThreshold: number;
    },
  ) {
    this.currentDelay = config.baseDelay;
  }

  getDelay(): number {
    return Math.min(
      Math.max(this.currentDelay, this.config.minDelay),
      this.config.maxDelay,
    );
  }

  onSuccess(): void {
    this.consecutiveSuccesses++;
    if (this.consecutiveSuccesses >= this.config.successThreshold) {
      this.currentDelay = Math.max(
        this.config.minDelay,
        this.currentDelay * this.config.recoveryMultiplier,
      );
      this.consecutiveSuccesses = 0;
    }
  }

  onRateLimit(): void {
    this.currentDelay = Math.min(
      this.config.maxDelay,
      this.currentDelay * this.config.backoffMultiplier,
    );
    this.consecutiveSuccesses = 0;
    console.warn(
      `[indexer] [${this.name}] Rate limit, delay → ${this.currentDelay}ms`,
    );
  }
}

const RATE_LIMITER_DEFAULTS = {
  minDelay: 200,
  maxDelay: 10000,
  baseDelay: 500,
  backoffMultiplier: 2,
  recoveryMultiplier: 0.9,
  successThreshold: 5,
};

/** 各端点独立限流器，避免某端点 429 拖累其他请求 */
const embeddingLimiter = new RateLimiter("embedding", RATE_LIMITER_DEFAULTS);
/** 第三方 reader 共用限流参数：基础延迟高于默认，降低触发 429 的频率 */
const READER_LIMITER_OPTIONS = { ...RATE_LIMITER_DEFAULTS, minDelay: 500 };
const jinaLimiter = new RateLimiter("jina", READER_LIMITER_OPTIONS);
const githubLimiter = new RateLimiter("github", {
  ...RATE_LIMITER_DEFAULTS,
  maxDelay: 30000,
});

/** 进度信息 */
export interface IndexingProgress {
  total: number;
  processed: number;
  current?: string; // 当前正在处理的 URL
  status: "processing" | "complete" | "error" | "paused";
  error?: string;
}

/** 进度监听器 */
type ProgressListener = (progress: IndexingProgress) => void;
const progressListeners: ProgressListener[] = [];

/** 注册进度监听器 */
export function onProgress(listener: ProgressListener): () => void {
  progressListeners.push(listener);
  return () => {
    const index = progressListeners.indexOf(listener);
    if (index > -1) progressListeners.splice(index, 1);
  };
}

/** 通知进度监听器 */
function notifyProgress(progress: IndexingProgress): void {
  for (const listener of progressListeners) {
    listener(progress);
  }
  // 同时广播到其他页面 (如 Options)
  browser.runtime
    .sendMessage({ type: "INDEXING_PROGRESS", progress })
    .catch(() => {});
}

/**
 * 对 GitHub README 进行 XML/HTML 噪声裁剪，保留 Markdown 结构
 * 裁剪顺序: HTML注释 → SVG块 → details/summary块 → 带布局属性HTML标签(剥离保留内文)
 *            → 剩余HTML标签 → Badge图片链接 → 纯URL行
 */
export function sanitizeReadme(raw: string): string {
  return (
    raw
      // 1. HTML 注释（badge 配置、隐藏元数据，无语义）
      .replace(/<!--[\s\S]*?-->/g, " ")
      // 2. SVG 整块（图标/图表 XML 原始数据）
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      // 3. <details>/<summary> 块（折叠内容，结构混乱）
      .replace(/<details[\s\S]*?<\/details>/gi, " ")
      // 4. 带布局属性的 HTML 标签 → 剥离标签保留内文
      .replace(
        /<([a-zA-Z][a-zA-Z0-9]*)\s[^>]*(align|width|height|style|class)[^>]*>([\s\S]*?)<\/\1>/gi,
        "$3",
      )
      // 5. 所有剩余 HTML/XML 标签 → 保留内文
      .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
      // 6. Badge 图片链接 [![...](img)](url)（纯装饰，语义为零）
      .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, " ")
      // 7. 纯 URL 行（行内容仅为 URL，无描述上下文）
      .replace(/^https?:\/\/\S+$/gm, " ")
      // 合并多余空白行（最多保留两个连续换行）
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/**
 * 从 README 中提取结构化语义内容，用于 BGE-M3 向量化（最大利用 8192 token 窗口）
 * 流程: sanitizeReadme → 按H2/H3划分section → 语义分类 → 按配额填充 → 结构化文档
 * @param readme 原始 README 文本（Markdown 格式）
 * @returns 结构化纯文本，总长不超过 7500 字符
 */
export function extractReadmeSemanticContent(readme: string): string {
  const TOTAL_BUDGET = 7500;

  // 1. HTML/XML 净化，保留 Markdown 结构
  const sanitized = sanitizeReadme(readme);

  // 2. 提取仓库描述行（Title 从首行 H1 提取）
  const titleMatch = sanitized.match(/^#\s+(.+)$/m);
  const repoTitle = titleMatch ? titleMatch[1].trim() : "";

  // 3. 按 H2/H3 边界划分 section
  const sectionPattern = /^(#{2,3})\s+(.+)$/gm;
  const sections: Array<{ title: string; content: string; start: number }> = [];
  let lastMatch: RegExpExecArray | null = null;

  let m: RegExpExecArray | null;
  while ((m = sectionPattern.exec(sanitized)) !== null) {
    if (lastMatch !== null) {
      sections.push({
        title: lastMatch[2].trim(),
        content: sanitized
          .slice(lastMatch.index + lastMatch[0].length, m.index)
          .trim(),
        start: lastMatch.index,
      });
    }
    lastMatch = m;
  }
  if (lastMatch !== null) {
    sections.push({
      title: lastMatch[2].trim(),
      content: sanitized.slice(lastMatch.index + lastMatch[0].length).trim(),
      start: lastMatch.index,
    });
  }

  // 4. 平铺 README 兜底：无 H2/H3 时直接取 stripMarkdownToPlainText 前 7500 字符
  if (sections.length === 0) {
    const flat = stripMarkdownToPlainText(sanitized);
    return flat.slice(0, TOTAL_BUDGET);
  }

  // 5. 标题汇总
  const allTitles = sections.map((s) => s.title).join(", ");

  // 6. 提取 H1 下首段落（到第一个 H2/H3 之前）作为 Overview
  const firstSectionStart = sections[0].start;
  const preH2Text = sanitized.slice(0, firstSectionStart);
  const overviewRaw = preH2Text.replace(/^#\s+.+$/m, "").trim();
  const overview = stripMarkdownToPlainText(overviewRaw);

  // 7. 语义分类关键词
  const FEATURE_KW =
    /features?|功能|特性|highlights?|what'?s included|capabilities/i;
  const USECASE_KW =
    /use[- ]cases?|scenarios?|使用场景|应用场景|who uses|motivation/i;
  const QUICKSTART_KW =
    /quick[- ]?start|getting[- ]?started|快速开始|installation|install|安装|setup/i;

  // 8. 去除 fenced 代码块（避免命令行污染语义）
  function stripCodeBlocks(text: string): string {
    return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`]+`/g, " ");
  }

  let featuresText = "";
  let useCaseText = "";
  let quickStartText = "";
  const bodyLines: string[] = [];

  for (const sec of sections) {
    const plain = stripMarkdownToPlainText(sec.content);
    if (FEATURE_KW.test(sec.title)) {
      featuresText += (featuresText ? "\n" : "") + plain;
    } else if (USECASE_KW.test(sec.title)) {
      useCaseText += (useCaseText ? "\n" : "") + plain;
    } else if (QUICKSTART_KW.test(sec.title)) {
      // Quick Start: 额外去掉代码块，避免命令行污染语义
      const stripped = stripMarkdownToPlainText(stripCodeBlocks(sec.content));
      quickStartText += (quickStartText ? "\n" : "") + stripped;
    } else {
      // 兜底：取非空的高密度正文段落（字符数 > 30）
      if (plain.length > 30) {
        bodyLines.push(plain);
      }
    }
  }

  // 9. 按配额构建输出
  const QUOTA = {
    description: 200,
    titles: 400,
    overview: 1500,
    features: 1500,
    useCases: 1000,
    quickStart: 600,
  };

  const parts: string[] = [];
  let remaining = TOTAL_BUDGET;

  function addPart(label: string, text: string, quota: number): void {
    if (!text || remaining <= 0) return;
    const allowed = Math.min(quota, remaining);
    const slice = text.slice(0, allowed);
    if (slice.trim()) {
      parts.push(`${label}: ${slice.trim()}`);
      remaining -= slice.length + label.length + 2;
    }
  }

  addPart("Title", repoTitle, QUOTA.description);
  addPart("Sections", allTitles, QUOTA.titles);
  addPart("Overview", overview, QUOTA.overview);
  addPart("Features", featuresText, QUOTA.features);
  addPart("Use Cases", useCaseText, QUOTA.useCases);
  addPart("Quick Start", quickStartText, QUOTA.quickStart);

  // 兜底：高密度正文行
  if (remaining > 50 && bodyLines.length > 0) {
    const body = bodyLines.join(" ").slice(0, remaining);
    if (body.trim()) {
      parts.push(`Content: ${body.trim()}`);
    }
  }

  return parts.join("\n");
}

/**
 * 将 Markdown 转为纯文本，去掉格式符号、HTML 标签、链接语法、代码块等
 * 保留所有可读性内容，用于 embedding 前的文本净化
 */
export function stripMarkdownToPlainText(markdown: string): string {
  return (
    markdown
      // 去掉 HTML 标签（包括被截断的不完整标签）
      .replace(/<\/?[a-zA-Z][^>]*>?/gi, " ")
      // 去掉 fenced 代码块（含语言标识）
      .replace(/```[\s\S]*?```/g, " ")
      // 去掉行内代码
      .replace(/`([^`]+)`/g, "$1")
      // 图片标签完全去掉（必须在链接之前处理）
      .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
      // 链接 → 纯文本 [text](url) → text
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      // 标题符号 # ## ### 等
      .replace(/^#{1,6}\s+/gm, "")
      // 粗体 **text** __text__
      .replace(/(\*\*|__)(.*?)\1/g, "$2")
      // 斜体 *text* _text_
      .replace(/(\*|_)(.*?)\1/g, "$2")
      // 引用块 >
      .replace(/^>\s?/gm, "")
      // 无序列表符号
      .replace(/^[-*+]\s+/gm, "")
      // 有序列表符号
      .replace(/^\d+\.\s+/gm, "")
      // 水平分隔线
      .replace(/^[-=*]{3,}\s*$/gm, "")
      // 表格分隔符行 |---|---|
      .replace(/^\|[-| :\s]+\|/gm, "")
      // 表格竖线 → 空格
      .replace(/\|/g, " ")
      // 合并多余空白
      .replace(/\s+/g, " ")
      .trim()
  );
}

/**
 * 从 Markdown 提取标题和摘要
 * 先用 linkedom 去掉 HTML 标签，再提取有效文本行
 */
function extractFromMarkdown(
  markdown: string,
  fallbackTitle: string,
): { title: string; summary: string } {
  // 用正则去掉 HTML 标签（包括被截断的不完整标签）
  const plainText = markdown.replace(/<\/?[a-zA-Z][^>]*>?/gi, " ");

  const lines = plainText.split("\n");

  let title = fallbackTitle;
  let titleFound = false;
  let inCodeBlock = false;
  const contentLines: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();

    // 跟踪代码围栏状态
    if (/^[`~]{3}/.test(line)) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    const trimmed = line.trim();
    if (!trimmed) continue;

    // 提取第一个 H1 作为标题
    if (!titleFound && trimmed.startsWith("# ")) {
      title = trimmed.slice(2).trim();
      titleFound = true;
      continue;
    }

    // 跳过其他标题行
    if (/^#{1,6}\s/.test(trimmed)) continue;
    // 跳过表格分隔符行 (|---|---|)
    if (/^\|[-| :]+\|/.test(trimmed)) continue;

    // 清理 Markdown 格式符号（HTML 已由上一步正则去掉）
    const cleaned = trimmed
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // 图片完全去掉（必须在链接之前）
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // 链接 → 纯文本
      .replace(/[*_`~]{1,2}([^*_`~\n]+?)[*_`~]{1,2}/g, "$1") // 粗体/斜体/行内代码
      .replace(/^\s*[-*+]\s+/, "") // 无序列表
      .replace(/^\s*\d+\.\s+/, "") // 有序列表
      .replace(/^>\s*/, "") // 引用块
      .trim();

    if (cleaned.length > 10) {
      contentLines.push(cleaned);
      if (contentLines.length >= 10) break;
    }
  }

  const summary = contentLines.join(" ").slice(0, 1000);
  return { title, summary };
}

/**
 * 把任意 reject 值转成可读消息（非 Error 的结构化对象不再变成 [object Object]）
 */
function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null && "message" in e) {
    return String((e as { message: unknown }).message);
  }
  return String(e);
}

/**
 * 剥离 Markdown 开头的 YAML frontmatter（部分 reader / 本地 WASM 转换会输出 `---\ntitle: ...\n---`）。
 * 返回正文与 frontmatter 中的 title（如有）。
 */
function stripYamlFrontmatter(
  markdown: string,
): { body: string; title?: string } {
  const match = markdown.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { body: markdown };

  const titleMatch = match[1].match(/^title:\s*(.+)$/m);
  const title = titleMatch
    ? titleMatch[1].trim().replace(/^["']|["']$/g, "")
    : undefined;
  return { body: markdown.slice(match[0].length), title };
}

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { convertHtmlToMarkdown } from "./html-to-markdown";
import {
  fetchAllStarredRepos,
  fetchAllStarredReposComplete,
  fetchRepoReadme,
} from "./github";

/** enrichment 任务 — 后台慢慢丰富化 GitHub README */
interface EnrichmentJob {
  bookmarkId: string;
  url: string;
  owner: string;
  repo: string;
  token: string;
}

const ENRICHMENT_QUEUE_KEY = "enrichment_queue";
const ENRICHMENT_QUEUE_VERSION = 1;
const enrichmentQueue: EnrichmentJob[] = [];
let isEnriching = false;

/** 持久化 enrichment 队列到 storage（带版本号和去重） */
async function persistEnrichmentQueue(): Promise<void> {
  try {
    // 按 URL 去重后再持久化
    const seen = new Set<string>();
    const deduped = enrichmentQueue.filter((job) => {
      if (seen.has(job.url)) return false;
      seen.add(job.url);
      return true;
    });
    await browser.storage.local.set({
      [ENRICHMENT_QUEUE_KEY]: {
        version: ENRICHMENT_QUEUE_VERSION,
        jobs: deduped,
      },
    });
  } catch (err) {
    console.warn("[indexer] Failed to persist enrichment queue:", err);
  }
}

function isQueueRunStale(runGeneration: number): boolean {
  return runGeneration !== queueGeneration;
}

function finishQueueRun(runGeneration: number): void {
  if (activeProcessingGeneration === runGeneration) {
    isProcessing = false;
  }
}

/** 重置索引器运行态，避免清库后旧批次继续写回。 */
export async function resetIndexerState(): Promise<void> {
  queueGeneration++;
  activeProcessingGeneration = queueGeneration;
  queue.length = 0;
  enrichmentQueue.length = 0;
  isProcessing = false;
  isPaused = false;
  totalToProcess = 0;
  processedCount = 0;
  pausedProcessedCount = 0;
  await Promise.all([
    db.indexQueue.clear(),
    browser.storage.local.remove(ENRICHMENT_QUEUE_KEY),
  ]);
}

async function persistQueueJobs(jobs: IndexJob[]): Promise<void> {
  if (jobs.length === 0) return;

  try {
    const enqueuedAt = Date.now();
    await db.indexQueue.bulkPut(
      jobs.map((job) => ({
        bookmarkId: job.bookmarkId,
        url: job.url,
        title: job.title,
        retryCount: job.retryCount,
        enqueuedAt,
      })),
    );
  } catch (err) {
    console.warn("[indexer] Failed to persist queue batch:", err);
  }
}

async function enqueueIndexJobs(
  jobs: IndexJob[],
  options: { front?: boolean } = {},
): Promise<void> {
  if (jobs.length === 0) return;

  if (options.front) {
    queue.unshift(...jobs);
  } else {
    queue.push(...jobs);
  }

  await persistQueueJobs(jobs);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];

  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, items.length) },
      () => worker(),
    ),
  );

  return results;
}

/** 从 storage 恢复 enrichment 队列 */
async function restoreEnrichmentQueue(): Promise<void> {
  try {
    const data = await browser.storage.local.get(ENRICHMENT_QUEUE_KEY);
    const stored = data[ENRICHMENT_QUEUE_KEY] as any;
    if (!stored) return;

    let jobs: EnrichmentJob[];
    if (Array.isArray(stored)) {
      // 旧格式兼容
      jobs = stored as EnrichmentJob[];
    } else if (
      stored &&
      stored.version === ENRICHMENT_QUEUE_VERSION &&
      Array.isArray(stored.jobs)
    ) {
      jobs = stored.jobs as EnrichmentJob[];
    } else {
      console.warn("[indexer] Unknown enrichment queue format, discarding");
      return;
    }

    enrichmentQueue.length = 0;
    enrichmentQueue.push(...jobs);
    console.log(
      `[indexer] Restored ${jobs.length} enrichment jobs from storage`,
    );
  } catch (err) {
    console.warn("[indexer] Failed to restore enrichment queue:", err);
  }
}

/** 后台串行处理 enrichment 队列（低优先级） */
async function processEnrichmentQueue(): Promise<void> {
  if (isEnriching || enrichmentQueue.length === 0) return;
  isEnriching = true;

  const settings = await getSettings();
  const embedCfg = resolveEmbedConfig(settings);
    if (embedCfg.backend !== "local" && !embedCfg.apiKey) {
    isEnriching = false;
    return;
  }

  while (enrichmentQueue.length > 0) {
    const job = enrichmentQueue.shift()!;
    await persistEnrichmentQueue(); // 持久化队列状态

    try {
      const readme = await fetchRepoReadme(job.token, job.owner, job.repo);
      if (readme && readme.length > 10) {
        // 语义内容提取（用于 embedding，充分利用 BGE-M3 的 8192 token 窗口）
        const semanticContent = extractReadmeSemanticContent(readme);
        const plainText = stripMarkdownToPlainText(readme);
        let summary = plainText.slice(0, 800); // 展示用摘要（关键词搜索 + UI）
        let tags: string[] = [];
        let llmEnhanced = false;

        // LLM 增强（仅影响 summary + tags，不影响 embedding）
        if (settings.enableLLMEnrichment && plainText.length > 100) {
          try {
            const provider = getLLMProvider();
            if (provider) {
              const llmResult = await provider.generateDeepContent(
                plainText.slice(0, 4000),
              );
              summary = llmResult.summary; // UI 展示摘要来自 LLM
              tags = llmResult.tags;
              llmEnhanced = true;
            }
          } catch (llmError) {
            console.warn(
              `[indexer] LLM enrichment failed for ${job.owner}/${job.repo}:`,
              llmError,
            );
            // 降级：使用原始摘要
          }
        }

        // embedding 始终使用 semanticContent（与 LLM 开关无关）
        // 不通过 buildEmbeddingText，避免 "Summary:" 标签重复嵌套已结构化的内容。
        // README 是仓库唯一的语义载体（description 往往只有一行），因此两种模式
        // 都给足预算：summary 模式保持原有的 8000 字符（不因新增选项而回退），
        // fulltext 模式用统一上限。两者取大，避免任何情况下比改动前更差。
        const readmeBudget = Math.max(
          8000,
          normalizeEmbedContentMode(settings.embedContentMode) === "fulltext"
            ? EMBED_FULLTEXT_MAX_CHARS
            : 0,
        );
        const textToEmbed = semanticContent.slice(0, readmeBudget);
        const { embedding } = await getEmbedding(
          textToEmbed,
          embedCfg.apiKey,
          undefined,
          embedCfg.model,
          embedCfg.baseURL,
          "doc",
          embedCfg.backend,
        );
        await updateBookmark(job.bookmarkId, {
          summary,
          tags,
          embedding,
          needsEnrichment: false,
          indexedAt: Date.now(),
          llmEnhanced,
          error: undefined,
          failureStage: undefined,
        });
        console.log(`[indexer] Enriched: ${job.owner}/${job.repo}`);
      }
    } catch (err) {
      console.warn(
        `[indexer] Enrichment failed for ${job.owner}/${job.repo}:`,
        err,
      );
      // 记录失败原因，供用户在选项页二次验证或删除；needsEnrichment 保持 true 以便重试
      await updateBookmark(job.bookmarkId, {
        error: `README 提取失败: ${err instanceof Error ? err.message : String(err)}`,
        failureStage: "enrich",
      }).catch(() => {});
    }
    // 低优先级：慢速处理，避免抢占主队列
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  isEnriching = false;
}

/**
 * 同步 GitHub Stars 到索引队列
 * 快速路径：用 description+language 立即 embed，后台异步丰富 README
 */
export async function syncGithubStars(): Promise<{
  total: number;
  queued: number;
  stopped?: boolean;
}> {
  const settings = await getSettings();
  const embedCfg = resolveEmbedConfig(settings);
  if (!settings.githubToken) {
    throw new Error("GitHub Token not configured");
  }
  if (embedCfg.backend !== "local" && !embedCfg.apiKey) {
    throw new Error("API Key not configured");
  }

  console.log("[FlowSearch] Starting fast-path sync for GitHub Stars...");
  let totalCount = 0;
  let totalQueued = 0;

  // 用户点「停止」后 signal.aborted 变 true：当前页不再写入，翻页回调返回 true 结束分页
  const signal = beginSync("github");
  try {
    await fetchAllStarredRepos(
      settings.githubToken,
      async (pageRepos) => {
        if (signal.aborted) return;
        totalCount += pageRepos.length;

        // 快速路径：用 description + language 立即批量 embed
        const texts = pageRepos.map(
          (r) =>
            `${r.full_name}\n${r.description || ""} (Main language: ${r.language || "Unknown"})`,
        );

        // 批量 embed 失败时保持空数组：记录写入 pending 状态，交给主队列处理
        let embeddings: number[][] = [];
        try {
          embeddings = await batchEmbedTexts(
            texts,
            embedCfg.apiKey,
            embedCfg.model,
            embedCfg.baseURL,
            embedCfg.backend,
            signal,
          );
        } catch (err) {
          // 停止导致的中止不算失败：整页丢弃，交给翻页回调收尾
          if (signal.aborted) return;
          console.warn(
            "[FlowSearch] Batch embed failed, falling back to title-only:",
            err,
          );
        }

        const records: BookmarkRecord[] = pageRepos.map(
          (repo, i) =>
            ({
              id: `gh-${repo.id}`,
              url: repo.html_url,
              title: repo.full_name,
              summary: `${repo.description || ""} (Main language: ${repo.language || "Unknown"})`,
              embedding: embeddings[i],
              status: embeddings[i] ? "indexed" : "pending",
              indexedAt: embeddings[i] ? Date.now() : undefined,
              needsEnrichment: !!embeddings[i],
              source: "github",
            }) as BookmarkRecord,
        );

        await upsertBookmarks(records);
        totalQueued += records.length;

        try {
          await upsertSearchEngineBatch(records);
          await flushSaveSearchEngine();
        } catch (e) {
          console.warn("[indexer] Search engine sync failed:", e);
        }

        // 把成功快速索引的 repos 加入 enrichment 队列（后台慢慢补 README）
        for (const repo of pageRepos) {
          const match = repo.html_url.match(/github\.com\/([^/]+)\/([^/]+)/);
          if (match) {
            enrichmentQueue.push({
              bookmarkId: `gh-${repo.id}`,
              url: repo.html_url,
              owner: match[1],
              repo: match[2],
              token: settings.githubToken!,
            });
          }
        }
        await persistEnrichmentQueue(); // 持久化队列

        // 未能 embed 的 fallback 到主队列
        const failedJobs = records
          .filter((r) => r.status === "pending")
          .map((r) => ({
            bookmarkId: r.id,
            url: r.url,
            title: r.title,
            retryCount: 0,
          }));
        if (failedJobs.length > 0) {
          await enqueueIndexJobs(failedJobs);
          processQueue();
        }

        console.log(
          `[FlowSearch] Fast-path: ${records.filter((r) => r.status === "indexed").length}/${records.length} embedded instantly`,
        );
      },
      undefined,
      async (pageRepos) => {
        // 用户已请求停止
        if (signal.aborted) return true;
        // 增量同步：如果当前页所有 URL 都已索引，则停止
        const urls = pageRepos.map((r) => r.html_url);
        const indexedUrls = await getIndexedUrls(urls);
        return urls.every((u) => indexedUrls.has(u));
      },
    );
  } finally {
    endSync("github", signal);
  }

  if (signal.aborted) {
    console.log("[FlowSearch] GitHub Stars 同步已被用户停止");
    return { total: totalCount, queued: totalQueued, stopped: true };
  }

  // 更新同步时间
  await saveSettings({ lastGithubSync: Date.now() });

  // 后台启动 enrichment（不 await）
  processEnrichmentQueue().catch(() => {});

  return { total: totalCount, queued: totalQueued };
}

/**
 * 反向对账：清理源端已取消、本地仍残留的 GitHub Star 记录。
 *
 * 与 syncGithubStars 的关键区别是**不做 early-exit**：增量同步一旦发现
 * "当前页全部已索引"就停止翻页，那样永远拿不到完整 star 列表，也就无法
 * 判断谁被取消了。对账必须完整遍历，因此这里显式不传 shouldStopPagination。
 *
 * 安全策略见 reconcile.ts：源端为空或孤儿比例超过阈值时拒绝删除，
 * 避免上游 API 抖动把正常记录误判为孤儿。
 */
export async function reconcileGithubStars(options?: {
  /** 仅预览不删除 */
  dryRun?: boolean;
}): Promise<ReconcileResult & { total: number }> {
  const settings = await getSettings();
  if (!settings.githubToken) {
    throw new Error("GitHub Token not configured");
  }

  const signal = beginSync("github");
  let sourceUrls: string[] = [];
  let truncatedReason: string | undefined;
  try {
    // 完整拉取：不使用 early-exit 钩子，并检查完整性标志。
    // 列表被截断时，截断点之后的仓库会被误判为孤儿，必须拒绝删除。
    const fetched = await fetchAllStarredReposComplete(settings.githubToken, {
      signal,
    });
    sourceUrls = fetched.repos.map((r) => r.html_url);
    truncatedReason = fetched.truncatedReason;
  } finally {
    endSync("github", signal);
  }

  if (signal.aborted) {
    return {
      total: sourceUrls.length,
      kept: 0,
      removed: [],
      skippedReason: "对账已被用户停止",
    };
  }

  if (truncatedReason) {
    const reason = `star 列表未完整拉取（${truncatedReason}），已跳过删除以免误删`;
    console.warn(`[FlowSearch] GitHub reconcile skipped: ${reason}`);
    return {
      total: sourceUrls.length,
      kept: 0,
      removed: [],
      skippedReason: reason,
    };
  }

  const localRecords = await db.bookmarks
    .filter((r) => r.id.startsWith("gh-"))
    .toArray();
  const locals: OrphanRecord[] = localRecords.map((r) => ({
    id: r.id,
    url: r.url,
    title: r.title,
  }));

  const orphans = findOrphanRecords(locals, sourceUrls);
  const safety = canSafelyReconcile(
    locals.length,
    sourceUrls.length,
    orphans.length,
  );

  if (!safety.ok) {
    console.warn(`[FlowSearch] GitHub reconcile skipped: ${safety.reason}`);
    return {
      total: sourceUrls.length,
      kept: locals.length - orphans.length,
      removed: [],
      skippedReason: safety.reason,
    };
  }

  if (options?.dryRun || orphans.length === 0) {
    return {
      total: sourceUrls.length,
      kept: locals.length - orphans.length,
      removed: orphans,
    };
  }

  // 真正删除：DB + 搜索引擎 + 队列残留，三者必须同步，
  // 否则下次 processQueue 会从过期任务把记录重建回来
  const removedIds = orphans.map((o) => o.id);
  await db.transaction("rw", db.bookmarks, db.indexQueue, async () => {
    await db.bookmarks.bulkDelete(removedIds);
    await db.indexQueue.bulkDelete(removedIds).catch(() => {});
  });
  await removeManyFromSearchEngine(removedIds).catch(() => {});
  await flushSaveSearchEngine();

  // 清理 enrichment 队列中指向已删记录的残留任务
  const removedSet = new Set(removedIds);
  const before = enrichmentQueue.length;
  for (let i = enrichmentQueue.length - 1; i >= 0; i--) {
    if (removedSet.has(enrichmentQueue[i].bookmarkId)) {
      enrichmentQueue.splice(i, 1);
    }
  }
  if (enrichmentQueue.length !== before) {
    await persistEnrichmentQueue();
  }

  console.log(
    `[FlowSearch] GitHub reconcile: removed ${orphans.length} orphaned stars ` +
      `(${locals.length} local, ${sourceUrls.length} on GitHub)`,
  );

  return {
    total: sourceUrls.length,
    kept: locals.length - orphans.length,
    removed: orphans,
  };
}

/** 提取 URL 域名（去掉 www. 前缀） */
function getUrlDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isPrivateIpv4Host(hostname: string): boolean {
  const parts = hostname.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) {
    return false;
  }

  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    a === 192 && b === 168 ||
    a === 169 && b === 254 ||
    a === 172 && b >= 16 && b <= 31
  );
}

function isPrivateReaderHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "0.0.0.0" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized.endsWith(".local") ||
    normalized.endsWith(".internal") ||
    isPrivateIpv4Host(normalized)
  );
}

/**
 * 校验第三方 reader 可安全访问的公网 URL：仅允许 http/https、拒绝内网/私网地址。
 * 返回脱敏后的 URL（去除内嵌凭证、查询参数、hash），不可用返回 null。
 */
function sanitizeReaderUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (isPrivateReaderHost(parsed.hostname)) {
      return null;
    }

    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function getSafeJinaReaderUrl(url: string): string | null {
  const safe = sanitizeReaderUrl(url);
  return safe ? `https://r.jina.ai/${encodeURIComponent(safe)}` : null;
}

/**
 * 全文向量纳入的正文上限（字符）。
 * 远程 BGE-M3 有 8192 token 窗口，但一条记录动辄上万字，截断后仍能覆盖
 * 开头的主体论述；本地后端只有 128 token，会被模型自身再截一次。
 */
export const EMBED_FULLTEXT_MAX_CHARS = 4000;

/** 构造用于 embedding 的结构化文档文本 */
function buildEmbeddingText(
  title: string,
  summary: string,
  tags: string[],
  url: string,
  body?: string,
): string {
  const parts: string[] = [];
  if (title) parts.push(`Title: ${title}`);
  if (summary) parts.push(`Summary: ${summary}`);
  if (tags.length > 0) parts.push(`Tags: ${tags.join(", ")}`);
  const domain = getUrlDomain(url);
  if (domain) parts.push(`Source: ${domain}`);
  if (body && body.trim()) {
    parts.push(`Content: ${body.trim().slice(0, EMBED_FULLTEXT_MAX_CHARS)}`);
  }
  return parts.length > 0 ? parts.join("\n") : title;
}

/** 第三方 reader（Jina）提取的结果 */
interface ReaderExtraction {
  markdown: string;
  title?: string;
  summary?: string;
}

/** reader 调用结果：content 为 null 时通过 error 携带具体失败原因 */
interface ReaderOutcome {
  content: ReaderExtraction | null;
  error?: string;
}

/**
 * 通过 Jina Reader 提取页面 markdown
 */
async function fetchWithJinaReader(
  url: string,
): Promise<ReaderOutcome> {
  const readerUrl = getSafeJinaReaderUrl(url);
  if (!readerUrl) {
    console.warn(
      `[indexer] Jina Reader: Skipping private or unsupported URL: ${url}`,
    );
    return { content: null, error: "URL 不支持第三方提取" };
  }

  console.log(`[indexer] Jina Reader: Requesting ${url}`);
  try {
    const jinaResponse = await fetch(readerUrl, {
      headers: { Accept: "text/markdown" },
      signal: AbortSignal.timeout(8000),
    });

    if (jinaResponse.status === 429) {
      jinaLimiter.onRateLimit();
      return { content: null, error: "Jina Reader HTTP 429（限流）" };
    }
    if (!jinaResponse.ok) {
      console.warn(
        `[indexer] Jina Reader: HTTP ${jinaResponse.status} for ${url}`,
      );
      return {
        content: null,
        error: `Jina Reader HTTP ${jinaResponse.status}`,
      };
    }

    jinaLimiter.onSuccess();
    const markdown = await jinaResponse.text();
    if (markdown.trim().length === 0) {
      return { content: null, error: "Jina Reader 返回内容为空" };
    }
    const { title, summary } = extractFromMarkdown(markdown, "");
    console.log(`[indexer] Jina Reader: success for ${url}`);
    return { content: { markdown, title, summary } };
  } catch (e) {
    console.warn(`[indexer] Jina Reader: failed for ${url}:`, e);
    return {
      content: null,
      error: `Jina Reader 请求失败: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * 通过本地 WASM 转换器（@xberg-io/html-to-markdown-wasm）提取页面 markdown。
 * 完全在设备端运行，无第三方请求；复用策略 2 已抓取的原始 HTML，不重复请求。
 * 适用场景：Readability 失效的非文章页（文档站/参考页/仪表盘），
 * Rust 核心引擎 + preprocessing 去样板，对畸形 HTML 鲁棒。
 */
async function extractWithLocalWasm(
  htmlPromise: Promise<string | null>,
): Promise<ReaderOutcome> {
  const html = await htmlPromise;
  if (html === null) {
    return { content: null, error: "本地请求页面失败" };
  }

  try {
    const { markdown, title: metaTitle, description } =
      await convertHtmlToMarkdown(html);
    // 转换器总会输出 YAML frontmatter（title/description），需先剥离：
    // 否则空正文页面会因为 frontmatter 非空而绕过空结果守卫。
    const { body, title: frontTitle } = stripYamlFrontmatter(markdown);
    if (!body.trim()) {
      return { content: null, error: "WASM 转换结果为空" };
    }
    const { title, summary } = extractFromMarkdown(
      body,
      frontTitle || metaTitle || "",
    );
    console.log(`[indexer] wasm reader: success (${body.length} chars)`);
    return {
      content: {
        markdown: body,
        title,
        summary: summary || description || "",
      },
    };
  } catch (e) {
    console.warn(`[indexer] wasm reader: conversion failed:`, e);
    return {
      content: null,
      error: `WASM 转换失败: ${errorMessage(e)}`,
    };
  }
}

/**
 * 核心内容提取策略器
 */
export async function fetchPageContent(
  url: string,
  settings: Settings,
): Promise<{
  content: { markdown: string; title?: string; summary?: string } | null;
  /** 所选第三方 reader 的失败原因（content 非空时也可能存在，仅用于诊断） */
  readerError?: string;
}> {
  try {
    console.log(`[FlowSearch] fetchPageContent starting for: ${url}`);

    // --- 策略 0: GitHub 专用 API 提取 ---
    const isGithub = url.includes("github.com");
    if (isGithub && settings.githubToken) {
      const match = url.match(/github\.com\/([^/]+)\/([^/]+)/);
      if (match) {
        const owner = match[1];
        const repo = match[2].replace(/\/$/, "");
        try {
          const readme = await fetchRepoReadme(
            settings.githubToken,
            owner,
            repo,
          );
          if (readme && readme.length > 10) {
            const plainText = stripMarkdownToPlainText(readme);
            return {
              content: {
                markdown: readme,
                title: `${owner}/${repo}`,
                summary: plainText.slice(0, 500),
              },
            };
          }
        } catch (ghError) {
          console.error(
            `[FlowSearch] Strategy 0: GitHub API README request failed:`,
            ghError,
          );
        }
      }
    }

    // 策略 1: 检查活跃标签页 (利用已登录的权限)
    const tabs = await browser.tabs.query({ url });
    for (const tab of tabs) {
      if (tab.id) {
        try {
          const result = await browser.tabs.sendMessage(tab.id, {
            type: "EXTRACT_CONTENT",
          });
          if (result && result.success) {
            console.log(`[indexer] Strategy 1: Active tab success: ${url}`);
            return {
              content: {
                markdown: result.markdown,
                title: result.title,
                summary: result.excerpt,
              },
            };
          }
        } catch (e) {
          console.debug(`[indexer] Tab extraction failed for ${url}`);
        }
      }
    }

    // 策略 2、3 并行执行：本地 Fetch + 用户选择的 reader（Jina / 本地 WASM）
    // 原始 HTML 只抓一次，由 Readability 路径与本地 WASM 转换路径共享
    const htmlPromise = (async (): Promise<string | null> => {
      try {
        console.log(`[indexer] Strategy 2: Attempting local fetch for ${url}`);
        const response = await fetch(url, {
          signal: AbortSignal.timeout(5000),
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          },
        });
        return response.ok ? await response.text() : null;
      } catch (e) {
        console.debug(`[indexer] Strategy 2: Local fetch failed:`, e);
        return null;
      }
    })();

    const localPromise = (async () => {
      try {
        const html = await htmlPromise;
        if (html === null) return null;

        const { document } = parseHTML(html);

        const metaDescription =
          document
            .querySelector('meta[name="description"]')
            ?.getAttribute("content") ||
          document
            .querySelector('meta[property="og:description"]')
            ?.getAttribute("content");

        const reader = new Readability(document as unknown as Document);
        const article = reader.parse();

        if (article && article.content) {
          const turndown = new TurndownService({
            headingStyle: "atx",
            codeBlockStyle: "fenced",
          });
          const { document: contentDoc } = parseHTML(article.content);
          const markdown = `# ${article.title}\n\n${turndown.turndown(contentDoc.body as unknown as HTMLElement)}`;

          const content = {
            markdown,
            title: article.title ?? undefined,
            summary: article.excerpt || metaDescription || "",
          };

          const textLen = article.textContent?.length ?? 0;
          const isHighQuality = textLen > 150;
          console.log(
            `[indexer] Strategy 2: Local extraction ${isHighQuality ? "high quality" : "short"} (${textLen} chars)`,
          );
          return { content, isHighQuality };
        }
      } catch (e) {
        console.debug(`[indexer] Strategy 2: Local extraction failed:`, e);
      }
      return null;
    })();

    // 仅调用设置中选择的 reader 后端，各后端互不兜底
    // （本地+该后端均失败时，页面大概率已无法访问，回退另一服务无意义）
    // wasm 后端是 CPU 密集型本机转换，不提前启动：等本地结果确定不足时才执行，
    // 避免 Readability 已高质量时白跑一次 4.5MB wasm 初始化 + 转换。
    const remoteReaderPromise =
      settings.readerBackend === "jina" ? fetchWithJinaReader(url) : null;

    // 先等本地结果；高质量则直接返回
    const localResult = await localPromise;
    if (localResult && localResult.isHighQuality) {
      return { content: localResult.content };
    }

    // 本地不足或失败时，使用所选的 reader（wasm 后端亦为本地，复用已抓取的 HTML，此处才启动）
    const readerPromise =
      remoteReaderPromise ?? extractWithLocalWasm(htmlPromise);
    const readerOutcome = await readerPromise;
    if (readerOutcome.content) {
      return { content: readerOutcome.content };
    }

    // 最终兜底：回退到本地 best-effort
    if (localResult) {
      console.log(`[indexer] Using local best-effort result as final fallback`);
      return {
        content: localResult.content,
        readerError: readerOutcome.error,
      };
    }

    return { content: null, readerError: readerOutcome.error };
  } catch (error) {
    console.warn(`[indexer] fetchPageContent failed for ${url}:`, error);
    return { content: null };
  }
}

/**
 * 计算下一个延迟
 */
function calculateDelay(): number {
  return embeddingLimiter.getDelay();
}

/**
 * 请求成功，逐渐加速
 */
function onSuccess(): void {
  embeddingLimiter.onSuccess();
}

/**
 * 遇到限流错误，指数退避
 */
function onRateLimit(): void {
  embeddingLimiter.onRateLimit();
}

/**
 * 检查是否是限流错误
 */
function isRateLimitError(error: string): boolean {
  return (
    error.includes("429") ||
    error.includes("rate limit") ||
    error.includes("too many requests") ||
    error.includes("quota")
  );
}

/**
 * 处理索引队列 — 批量优化版本
 */
const BATCH_SIZE = 10; // 每批处理 10 个书签

async function processQueue(): Promise<void> {
  if (isProcessing || queue.length === 0) return;

  const runGeneration = queueGeneration;
  activeProcessingGeneration = runGeneration;
  isProcessing = true;
  // 从暂停恢复时保留累计进度
  if (pausedProcessedCount > 0) {
    totalToProcess = queue.length;
    processedCount = pausedProcessedCount;
    pausedProcessedCount = 0;
  } else {
    totalToProcess = queue.length;
    processedCount = 0;
  }

  const settings = await getSettings();
  const embedCfg = resolveEmbedConfig(settings);

  if (embedCfg.backend !== "local" && !embedCfg.apiKey) {
    console.warn("[indexer] No API key, skipping queue processing");
    finishQueueRun(runGeneration);
    notifyProgress({
      total: 0,
      processed: 0,
      status: "error",
      error: "No API key configured",
    });
    return;
  }

  console.log(
    `[indexer] Processing ${totalToProcess} items with batch size ${BATCH_SIZE}`,
  );
  notifyProgress({ total: totalToProcess, processed: 0, status: "processing" });

  while (queue.length > 0) {
    if (isQueueRunStale(runGeneration)) {
      finishQueueRun(runGeneration);
      return;
    }
    if (isPaused) {
      finishQueueRun(runGeneration);
      notifyProgress({
        total: totalToProcess,
        processed: processedCount,
        status: "paused",
      });
      return;
    }

    // 1. 取出一批任务
    const batch = queue.splice(0, BATCH_SIZE);

    // 从持久化队列中删除
    try {
      await db.indexQueue.bulkDelete(batch.map((j) => j.bookmarkId));
    } catch (err) {
      console.warn("[indexer] Failed to remove queued items from DB:", err);
    }

    notifyProgress({
      total: totalToProcess,
      processed: processedCount,
      current: batch[0]?.url,
      status: "processing",
    });

    // 2. 并发提取内容（IO 密集型）
    const contents = await mapWithConcurrency(
      batch,
      CONTENT_FETCH_CONCURRENCY,
      async (job) => {
        try {
          // 每个 job 重新读取设置：用户在索引运行中切换 reader 后端
          // （如 Jina 限流后切到本地 WASM）能立即生效，无需重启 SW
          const jobSettings = await getSettings();
          const { content, readerError } = await fetchPageContent(
            job.url,
            jobSettings,
          );
          let text: string;
          let summary = content?.summary || "";
          let tags: string[] = [];
          let quickSummary = "";
          let keyPoints: string[] = [];
          let readingTime = 0;
          let technologies: string[] = [];
          let knowledgeEntry: import("./ai-providers/types").KnowledgeEntry | null = null;

          // 正文是否进向量由设置决定：fulltext 模式把提取到的正文并入向量文本，
          // summary 模式保持原行为（标题+摘要+标签+域名）。正文同时供 LLM 使用，
          // 因此这里不改变 content 本身，只决定是否把它拼进 embedding 输入。
          const embedBody =
            normalizeEmbedContentMode(jobSettings.embedContentMode) === "fulltext"
              ? content?.markdown
              : undefined;
          /** 统一构造向量文本：正文纳入与否只由 embedBody 决定 */
          const buildText = (
            title: string,
            sum: string,
            tagList: string[],
            url: string,
          ) => buildEmbeddingText(title, sum, tagList, url, embedBody);

          // LLM 增强（如果启用且有足够内容）
          if (
            jobSettings.enableLLMEnrichment &&
            content?.markdown &&
            content.markdown.length > 100
          ) {
            try {
              const provider = getLLMProvider();
              if (provider) {
                // 并行执行基础摘要和知识提取
                const [llmResult, knowledge] = await Promise.all([
                  provider.generateDeepContent(
                    content.markdown.slice(0, 8000),
                    undefined,
                    job.url,
                  ),
                  // 仅对较长内容进行知识提取
                  content.markdown.length > 300
                    ? provider.extractKnowledge(
                        content.markdown.slice(0, 10000),
                        undefined,
                        job.url,
                      ).catch((e) => {
                        console.warn(`[indexer] Knowledge extraction failed for ${job.url}:`, e);
                        return null;
                      })
                    : Promise.resolve(null),
                ]);

                summary = llmResult.summary;
                tags = llmResult.tags;
                quickSummary = llmResult.quickSummary || "";
                keyPoints = llmResult.keyPoints || [];
                readingTime = llmResult.readingTime || 0;
                technologies = llmResult.technologies || [];
                knowledgeEntry = knowledge;

                text = buildText(
                  content.title || job.title,
                  summary,
                  tags,
                  job.url,
                );
              } else {
                // 无可用 provider，降级到原始摘要
                text = content
                  ? buildText(
                      content.title || job.title,
                      summary || "",
                      [],
                      job.url,
                    )
                  : buildText(job.title, "", [], job.url);
              }
            } catch (llmError) {
              console.warn(
                `[indexer] LLM enhancement failed for ${job.url}:`,
                llmError,
              );
              // 降级：使用原始摘要
              text = content
                ? buildText(
                    content.title || job.title,
                    summary || "",
                    [],
                    job.url,
                  )
                : buildText(job.title, "", [], job.url);
            }
          } else {
            text = content
              ? buildText(
                  content.title || job.title,
                  summary || "",
                  [],
                  job.url,
                )
              : buildText(job.title, "", [], job.url);
          }

          return {
            job,
            content,
            readerError,
            text,
            summary,
            tags,
            quickSummary,
            keyPoints,
            readingTime,
            technologies,
            knowledgeEntry,
            llmEnhanced: tags.length > 0,
          };

        } catch (error) {
          console.warn(
            `[indexer] Failed to fetch content for ${job.url}:`,
            error,
          );
          return {
            job,
            content: null,
            readerError: undefined,
            text: job.title,
            summary: "",
            tags: [],
            quickSummary: "",
            keyPoints: [],
            readingTime: 0,
            technologies: [],
            knowledgeEntry: null,
            llmEnhanced: false,
          };
        }
      },
    );
    if (isQueueRunStale(runGeneration)) {
      finishQueueRun(runGeneration);
      return;
    }

    // 3. 批量嵌入（单次 API 调用）
    const texts = contents.map((c) => c.text);
    let embeddings: number[][];

    try {
      embeddings = await batchEmbedTexts(
        texts,
        embedCfg.apiKey,
        embedCfg.model,
        embedCfg.baseURL,
        embedCfg.backend,
      );
      onSuccess(); // 成功则加速
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      console.warn("[indexer] Batch embed failed:", errorMessage);

      if (isRateLimitError(errorMessage)) {
        onRateLimit();
        // 失败的任务重新入队
        const retryJobs: IndexJob[] = [];
        for (const { job } of contents) {
          if (job.retryCount < MAX_RETRIES) {
            retryJobs.push({ ...job, retryCount: job.retryCount + 1 });
          } else {
            await updateBookmark(job.bookmarkId, {
              status: "failed",
              error: errorMessage,
              failureStage: "embed",
            });
          }
        }
        await enqueueIndexJobs(retryJobs, { front: true });

        const delay = calculateDelay();
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      if (isQueueRunStale(runGeneration)) {
        finishQueueRun(runGeneration);
        return;
      }

      // 非限流错误，标记失败
      const retryJobs: IndexJob[] = [];
      for (const { job } of contents) {
        if (job.retryCount < MAX_RETRIES) {
          retryJobs.push({ ...job, retryCount: job.retryCount + 1 });
        } else {
          await updateBookmark(job.bookmarkId, {
            status: "failed",
            error: errorMessage,
            failureStage: "embed",
          });
        }
      }
      await enqueueIndexJobs(retryJobs);

      processedCount += batch.length;
      continue;
    }

    const existingRecords = await db.bookmarks.bulkGet(
      batch.map((item) => item.bookmarkId),
    );
    const existingById = new Map<string, BookmarkRecord>();
    for (const record of existingRecords) {
      if (record) {
        existingById.set(record.id, record);
      }
    }

    // 4. 批量写入 DB
    const records: BookmarkRecord[] = contents.map(
      ({ job, content, readerError, summary, tags, quickSummary, keyPoints, readingTime, technologies, llmEnhanced }, i) => {
        const existing = existingById.get(job.bookmarkId);
        const hasEmbedding = !!embeddings[i];
        return {
          ...existing,
          id: job.bookmarkId,
          url: job.url,
          title: content?.title || existing?.title || job.title,
          summary: summary || existing?.summary || "",
          tags: tags.length > 0 ? tags : existing?.tags || [],
          embedding: embeddings[i],
          status: hasEmbedding ? ("indexed" as const) : ("pending" as const),
          indexedAt: hasEmbedding ? Date.now() : existing?.indexedAt,
          // 内容提取失败（所有策略均未取到正文）：仍保留标题索引，但记录失败供用户验证
          error: content
            ? undefined
            : `内容提取失败${readerError ? `（${readerError}）` : ""}，已降级为标题索引`,
          failureStage: content ? undefined : ("extract" as const),
          llmEnhanced: llmEnhanced || existing?.llmEnhanced || false,
          source: existing?.source || "bookmark",
          quickSummary: quickSummary || existing?.quickSummary,
          keyPoints: keyPoints.length > 0 ? keyPoints : existing?.keyPoints,
          readingTime: readingTime || existing?.readingTime,
          technologies: technologies.length > 0 ? technologies : existing?.technologies,
        };
      },
    );

    // 分离出嵌入失败的记录（保留 LLM 结果，仅重试 embedding）
    const indexedRecords = records.filter((r) => r.status === "indexed");
    const failedRecords = records.filter((r) => r.status === "pending");

    if (failedRecords.length > 0) {
      const retryJobs: IndexJob[] = failedRecords.map((r) => ({
        bookmarkId: r.id,
        url: r.url,
        title: r.title,
        retryCount: 0,
      }));
      await enqueueIndexJobs(retryJobs, { front: true });
      console.warn(`[indexer] ${failedRecords.length} items re-queued for embedding retry`);
    }

    try {
      await upsertBookmarks(records);
      console.log(`[indexer] Batch indexed: ${indexedRecords.length} items${failedRecords.length > 0 ? `, ${failedRecords.length} re-queued` : ""}`);

      try {
        if (indexedRecords.length > 0) {
          await upsertSearchEngineBatch(indexedRecords);
          await flushSaveSearchEngine();
        }
      } catch (e) {
        console.warn("[indexer] Search engine sync failed:", e);
      }

      // 存储提取的知识概念
      try {
        const { upsertConcepts } = await import("./db");
        for (const { job, knowledgeEntry } of contents) {
          if (knowledgeEntry && knowledgeEntry.concepts.length > 0) {
            await upsertConcepts(
              knowledgeEntry.concepts.map((c) => ({
                name: c.name,
                definition: c.definition,
                category: c.category,
                relatedConcepts: c.relatedConcepts,
                bookmarkId: job.bookmarkId,
                context: knowledgeEntry.quickSummary || knowledgeEntry.summary.slice(0, 100),
              })),
            );
          }
        }
        console.log(`[indexer] Concepts stored for batch`);
      } catch (e) {
        console.warn("[indexer] Concept storage failed:", e);
      }

      processedCount += batch.length;

      notifyProgress({
        total: totalToProcess,
        processed: processedCount,
        status: "processing",
      });
    } catch (error) {
      console.error("[indexer] Failed to upsert batch:", error);
      // 写入失败，重新入队
      const retryJobs: IndexJob[] = [];
      for (const { job } of contents) {
        if (job.retryCount < MAX_RETRIES) {
          retryJobs.push({ ...job, retryCount: job.retryCount + 1 });
        } else {
          await updateBookmark(job.bookmarkId, {
            status: "failed",
            error: "Database write failed",
            failureStage: "write",
          });
        }
      }
      await enqueueIndexJobs(retryJobs);
    }

    // DB 写入失败，batch 计为已处理（终端状态）

    // 限流延迟
    const delay = calculateDelay();
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  finishQueueRun(runGeneration);

  if (isPaused) return;

  console.log("[indexer] Queue processing complete");
  notifyProgress({
    total: totalToProcess,
    processed: processedCount,
    status: "complete",
  });
  browser.runtime.sendMessage({ type: "INDEXING_COMPLETE" }).catch(() => {});
}

/** 判断 URL 是否命中用户配置的排除域名（支持子域匹配） */
function isUrlExcluded(url: string, excludedDomains: string[]): boolean {
  if (excludedDomains.length === 0) return false;
  let hostname: string;
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return excludedDomains.some((raw) => {
    const domain = raw.trim().toLowerCase().replace(/^\./, "");
    if (!domain) return false;
    return hostname === domain || hostname.endsWith(`.${domain}`);
  });
}

/** 读取用户配置的排除域名列表 */
async function loadExcludedDomains(): Promise<string[]> {
  const settings = await getSettings();
  return (settings.excludedDomains ?? []).filter((d) => d.trim().length > 0);
}

/**
 * 添加书签到索引队列 (增量索引)
 * 检查是否已索引，避免重复处理
 */
export async function enqueueBookmark(bookmark: {
  id: string;
  url: string;
  title: string;
}): Promise<boolean> {
  // 检查是否已在队列中
  const existsInQueue = queue.some((j) => j.bookmarkId === bookmark.id);
  if (existsInQueue) return false;

  // 用户配置的排除域名：跳过索引
  if (isUrlExcluded(bookmark.url, await loadExcludedDomains())) {
    console.log(`[indexer] Skip excluded domain: ${bookmark.url}`);
    return false;
  }

  // 检查该书签 ID 是否已索引。相同 URL 的其他书签不应阻止当前书签入队。
  const indexedIds = await getIndexedBookmarkIds([bookmark.id]);
  if (indexedIds.has(bookmark.id)) {
    console.log(`[indexer] Skip already indexed bookmark: ${bookmark.id}`);
    return false;
  }

  await enqueueIndexJobs([{
    bookmarkId: bookmark.id,
    url: bookmark.url,
    title: bookmark.title,
    retryCount: 0,
  }]);

  // 触发队列处理
  processQueue();
  return true;
}

/** 将现有记录直接重新入队，用于 embedding 配置变更后的重建。 */
export async function enqueueBookmarksForReindex(
  bookmarks: Array<{ id: string; url: string; title: string }>,
): Promise<number> {
  if (bookmarks.length === 0) return 0;

  await enqueueIndexJobs(
    bookmarks.map((bookmark) => ({
      bookmarkId: bookmark.id,
      url: bookmark.url,
      title: bookmark.title,
      retryCount: 0,
    })),
  );

  processQueue();
  return bookmarks.length;
}

/**
 * 批量添加书签到队列 (增量索引)
 * 自动过滤已索引的书签
 */
export async function enqueueBookmarks(
  bookmarks: Array<{ id: string; url: string; title: string }>,
): Promise<number> {
  if (bookmarks.length === 0) return 0;

  // 用户配置的排除域名：跳过索引（返回的 queued 数不含被排除项）
  const excludedDomains = await loadExcludedDomains();
  const candidates =
    excludedDomains.length > 0
      ? bookmarks.filter((b) => !isUrlExcluded(b.url, excludedDomains))
      : bookmarks;
  if (candidates.length === 0) return 0;

  // 批量查询已索引的书签 ID，同 URL 的不同书签仍需单独索引。
  const ids = candidates.map((b) => b.id);
  const indexedIds = await getIndexedBookmarkIds(ids);

  // 过滤出未索引的书签
  const toIndex = candidates.filter((b) => !indexedIds.has(b.id));

  // 过滤已在队列中的
  const queuedIds = new Set(queue.map((j) => j.bookmarkId));
  const newBookmarks = toIndex.filter((b) => !queuedIds.has(b.id));

  await enqueueIndexJobs(
    newBookmarks.map((bookmark) => ({
      bookmarkId: bookmark.id,
      url: bookmark.url,
      title: bookmark.title,
      retryCount: 0,
    })),
  );

  console.log(
    `[indexer] ${candidates.length} total (${bookmarks.length - candidates.length} excluded), ${indexedIds.size} indexed, ${newBookmarks.length} to queue`,
  );

  // 触发队列处理
  if (newBookmarks.length > 0) {
    processQueue();
  }

  return newBookmarks.length;
}

/**
 * 获取索引状态
 */
export function getIndexingStatus(): {
  queueLength: number;
  isProcessing: boolean;
  isPaused: boolean;
  progress: IndexingProgress | null;
} {
  return {
    queueLength: queue.length,
    isProcessing,
    isPaused,
    progress: isProcessing
      ? {
          total: totalToProcess,
          processed: processedCount,
          status: isPaused ? "paused" : "processing",
        }
      : null,
  };
}

/** 暂停索引 */
export function pauseIndexing(): void {
  if (isProcessing) {
    isPaused = true;
    pausedProcessedCount = processedCount;
    console.log("[indexer] Pause requested");
  }
}

/** 恢复索引 */
export function resumeIndexing(): void {
  if (isPaused) {
    isPaused = false;
    console.log("[indexer] Resuming indexing");
    processQueue();
  }
}

/**
 * 获取所有书签文件夹（树形结构）
 */
export async function getBookmarkFolders(): Promise<
  Array<{ id: string; title: string; path: string; children?: any[] }>
> {
  const allBookmarks = await browser.bookmarks.getTree();
  const folders: Array<{
    id: string;
    title: string;
    path: string;
    children?: any[];
  }> = [];

  type BookmarkNode = {
    id: string;
    title?: string;
    url?: string;
    children?: BookmarkNode[];
  };

  function buildTree(
    nodes: BookmarkNode[],
    parentPath: string = "",
  ): Array<{ id: string; title: string; path: string; children?: any[] }> {
    const result: Array<{
      id: string;
      title: string;
      path: string;
      children?: any[];
    }> = [];

    for (const node of nodes) {
      // 如果是文件夹（有 children 且没有 url）
      if (node.children && !node.url) {
        const title = node.title || "根目录";
        const currentPath = parentPath ? `${parentPath}/${title}` : title;

        const folderItem: {
          id: string;
          title: string;
          path: string;
          children?: any[];
        } = {
          id: node.id,
          title: title,
          path: currentPath,
        };

        // 递归处理子文件夹
        const childFolders = buildTree(node.children, currentPath);
        if (childFolders.length > 0) {
          folderItem.children = childFolders;
        }

        result.push(folderItem);
      }
    }

    return result;
  }

  // 从根节点开始构建树
  folders.push(...buildTree(allBookmarks));

  console.log(
    `[indexer] Built folder tree with ${folders.length} root folders`,
  );
  return folders;
}

/**
 * 索引指定文件夹的书签
 */
export async function indexFolders(
  folderIds: string[],
): Promise<{ total: number; skipped: number; queued: number }> {
  const allBookmarks = await browser.bookmarks.getTree();
  const flatBookmarks: Array<{ id: string; url: string; title: string }> = [];

  // 如果没有选中任何文件夹，直接返回（交由 indexAllBookmarks 处理或提示）
  if (folderIds.length === 0) {
    return { total: 0, skipped: 0, queued: 0 };
  }

  type BookmarkNode = {
    id: string;
    title?: string;
    url?: string;
    children?: BookmarkNode[];
  };

  /**
   * 递归遍历：如果当前节点在 folderIds 中，则收集其下所有书签
   * 如果当前节点不在，但其祖先在，也收集（由 collect 参数控制）
   */
  function traverse(nodes: BookmarkNode[], collect: boolean = false) {
    for (const node of nodes) {
      // 当前节点被选中，或者父辈已被选中
      const isSelected = folderIds.includes(node.id);
      const shouldCollect = collect || isSelected;

      if (node.url && shouldCollect) {
        flatBookmarks.push({
          id: node.id,
          url: node.url,
          title: node.title || "",
        });
      }

      if (node.children) {
        // 递归处理子节点，如果当前节点已选中，子节点全部 collect=true
        traverse(node.children, shouldCollect);
      }
    }
  }

  traverse(allBookmarks);

  console.log(
    `[indexer] Selective Indexing: Found ${flatBookmarks.length} bookmarks in ${folderIds.length} target folders`,
  );

  // 执行增量索引：过滤掉已存在且状态为 indexed 的
  const queued = await enqueueBookmarks(flatBookmarks);

  return {
    total: flatBookmarks.length,
    skipped: flatBookmarks.length - queued,
    queued,
  };
}

/**
 * 增量索引：只索引新增或未索引的书签
 */
export async function indexAllBookmarks(): Promise<{
  total: number;
  skipped: number;
  queued: number;
}> {
  const allBookmarks = await browser.bookmarks.getTree();
  const flatBookmarks: Array<{ id: string; url: string; title: string }> = [];

  type BookmarkNode = {
    id: string;
    title?: string;
    url?: string;
    children?: BookmarkNode[];
  };

  function traverse(nodes: BookmarkNode[]) {
    for (const node of nodes) {
      if (node.url) {
        flatBookmarks.push({
          id: node.id,
          url: node.url,
          title: node.title || "",
        });
      }
      if (node.children) {
        traverse(node.children);
      }
    }
  }

  traverse(allBookmarks);

  console.log(`[indexer] Found ${flatBookmarks.length} bookmarks total`);

  // 增量索引：自动过滤已索引的书签
  const queued = await enqueueBookmarks(flatBookmarks);

  return {
    total: flatBookmarks.length,
    skipped: flatBookmarks.length - queued,
    queued,
  };
}

/**
 * 重新索引失败的书签（含内容提取失败的降级记录）
 */
export async function retryFailed(): Promise<number> {
  const failedRecords = await getFailureList();
  console.log(`[indexer] Retrying ${failedRecords.length} failed bookmarks`);

  if (failedRecords.length === 0) return 0;

  // 将失败状态重置为 pending，然后加入队列
  const toRetry = failedRecords.map((r) => ({
    id: r.id,
    url: r.url,
    title: r.title,
  }));

  // 批量更新状态为 pending 并清除错误标记
  await db.bookmarks
    .filter((r) => r.status === "failed" || r.error !== undefined)
    .modify({ status: "pending", error: undefined, failureStage: undefined });

  await enqueueIndexJobs(
    toRetry.map((bookmark) => ({
      bookmarkId: bookmark.id,
      url: bookmark.url,
      title: bookmark.title,
      retryCount: 0,
    })),
  );

  processQueue();
  return toRetry.length;
}
/**
 * 二次验证单条失败/降级链接
 * - enrich 失败：重新排入 README 丰富化队列
 * - 其他失败：重置为 pending 并重新入队完整提取 + 索引
 * 返回 false 表示记录不存在或缺少重试条件（如未配置 GitHub Token）
 */
export async function retryFailedBookmark(bookmarkId: string): Promise<boolean> {
  const record = await db.bookmarks.get(bookmarkId);
  if (!record) return false;

  if (record.failureStage === "enrich") {
    const settings = await getSettings();
    if (!settings.githubToken) return false;
    const match = record.url.match(/github\.com\/([^/]+)\/([^/?#]+)/);
    if (!match) return false;
    if (!enrichmentQueue.some((j) => j.bookmarkId === bookmarkId)) {
      enrichmentQueue.push({
        bookmarkId,
        url: record.url,
        owner: match[1],
        repo: match[2].replace(/\/$/, ""),
        token: settings.githubToken,
      });
      await persistEnrichmentQueue();
    }
    processEnrichmentQueue().catch(() => {});
    return true;
  }

  await updateBookmark(bookmarkId, {
    status: "pending",
    error: undefined,
    failureStage: undefined,
  });
  await enqueueIndexJobs([
    {
      bookmarkId,
      url: record.url,
      title: record.title,
      retryCount: 0,
    },
  ]);
  processQueue();
  return true;
}

/**
 * 初始化：监听书签变更
 */
export async function initIndexer(): Promise<void> {
  // === 恢复索引队列 ===
  try {
    const persistedQueue = await db.indexQueue.toArray();
    if (persistedQueue.length > 0) {
      // 获取已索引的书签 ID，跳过真正已经完成的相同书签。
      const idsToCheck = persistedQueue.map((i) => i.bookmarkId);
      const indexedIds = await getIndexedBookmarkIds(idsToCheck);

      let restored = 0;
      const staleIds: string[] = [];
      for (const item of persistedQueue) {
        if (indexedIds.has(item.bookmarkId)) {
          // 已索引，不需要重新入队
          staleIds.push(item.bookmarkId);
        } else if (!queue.some((j) => j.bookmarkId === item.bookmarkId)) {
          queue.push({
            bookmarkId: item.bookmarkId,
            url: item.url,
            title: item.title,
            retryCount: item.retryCount,
          });
          restored++;
        }
      }

      // 清理 DB 中的过期队列条目
      if (staleIds.length > 0) {
        try {
          await db.indexQueue.bulkDelete(staleIds);
        } catch {
          // 静默失败
        }
      }

      if (restored > 0) {
        console.log(
          `[indexer] Restored ${restored} items from persistent queue (skipped ${staleIds.length} already indexed)`,
        );
        processQueue();
      } else if (staleIds.length > 0) {
        console.log(
          `[indexer] Skipped ${staleIds.length} stale queue items (already indexed)`,
        );
      }
    }
  } catch (err) {
    console.warn("[indexer] Failed to restore persistent queue:", err);
  }

  // 新增书签（可由 settings.autoIndexEnabled 关闭自动入队）
  browser.bookmarks.onCreated.addListener((_id, bookmark) => {
    if (!bookmark.url) return;
    getSettings()
      .then((settings) => {
        if (settings.autoIndexEnabled === false) return;
        enqueueBookmark({
          id: bookmark.id,
          url: bookmark.url as string,
          title: bookmark.title || "",
        });
      })
      .catch(() => {});
  });

  // 书签更新
  browser.bookmarks.onChanged.addListener((id, changeInfo) => {
    if (!changeInfo.url) return;
    getSettings()
      .then((settings) => {
        if (settings.autoIndexEnabled === false) return;
        enqueueBookmark({
          id,
          url: changeInfo.url as string,
          title: changeInfo.title || "",
        });
      })
      .catch(() => {});
  });

  // 书签删除
  browser.bookmarks.onRemoved.addListener(async (id) => {
    const { deleteBookmark } = await import("./db");
    await deleteBookmark(id);
    // 清理持久化索引队列中的残留任务，否则 processQueue 会从过期任务
    // 为已删除的书签重建 DB 记录（“删了又重新出现”的复活路径之一）
    await db.indexQueue.delete(id).catch(() => {});
    await removeFromSearchEngine(id).catch(() => {});
    await flushSaveSearchEngine();
  });

  // === 恢复 enrichment 队列 ===
  const settings = await getSettings();
  if (settings.githubToken && isEmbedConfigured(settings)) {
    // 1. 先从 storage 恢复队列
    await restoreEnrichmentQueue();

    // === README 向量版本检查：存量重建 ===
    const CURRENT_README_VERSION = 1;
    // 仅在 githubToken 存在时才做重建（无 token 无法拉 README，保留旧版本号等待下次启动）
    if (
      settings.githubToken &&
      (settings.githubReadmeVersion ?? 0) < CURRENT_README_VERSION
    ) {
      const githubRecords = await db.bookmarks
        .filter((r) => r.source === "github" && r.status === "indexed")
        .toArray();

      let versionAdded = 0;
      for (const record of githubRecords) {
        if (enrichmentQueue.some((j) => j.bookmarkId === record.id)) continue;
        const match = record.url.match(/github\.com\/([^/]+)\/([^/?#]+)/);
        if (match) {
          enrichmentQueue.push({
            bookmarkId: record.id,
            url: record.url,
            owner: match[1],
            repo: match[2].replace(/\/$/, ""),
            token: settings.githubToken,
          });
          versionAdded++;
        }
      }

      if (versionAdded > 0) {
        await persistEnrichmentQueue();
        console.log(
          `[indexer] Queued ${versionAdded} GitHub repos for README re-indexing (v${CURRENT_README_VERSION})`,
        );
      }

      // 仅在 token 存在时推进版本（无 token 时保留旧值，等待下次启动时重试）
      await saveSettings({ githubReadmeVersion: CURRENT_README_VERSION });
    }
    // === 版本检查结束 ===

    // 2. 从 DB 中恢复需要 enrichment 的记录（避免重复）
    try {
      const needsEnrich = await db.bookmarks
        .filter((r) => r.needsEnrichment === true)
        .toArray();

      let addedCount = 0;
      for (const record of needsEnrich) {
        // 检查是否已存在
        if (enrichmentQueue.some((j) => j.bookmarkId === record.id)) continue;

        const match = record.url.match(/github\.com\/([^/]+)\/([^/]+)/);
        if (match) {
          enrichmentQueue.push({
            bookmarkId: record.id,
            url: record.url,
            owner: match[1],
            repo: match[2],
            token: settings.githubToken!,
          });
          addedCount++;
        }
      }

      if (addedCount > 0) {
        await persistEnrichmentQueue();
        console.log(`[indexer] Added ${addedCount} enrichment jobs from DB`);
      }

      if (enrichmentQueue.length > 0) {
        console.log(
          `[indexer] Total ${enrichmentQueue.length} enrichment jobs ready`,
        );
        processEnrichmentQueue().catch(() => {});
      }
    } catch (err) {
      console.warn(
        "[indexer] Failed to restore enrichment queue from DB:",
        err,
      );
    }
  }

  console.log("[indexer] Initialized");
}

/**
 * 同步 Twitter/X 书签
 */
export async function syncTwitterBookmarks(): Promise<{
  total: number;
  queued: number;
  stopped?: boolean;
  error?: string;
}> {
  const settings = await getSettings();
  const embedCfgForTwitter = resolveEmbedConfig(settings);
  if (embedCfgForTwitter.backend !== "local" && !embedCfgForTwitter.apiKey) {
    throw new Error("API Key 未配置");
  }

  // 动态导入 Twitter 相关模块
  const { extractTwitterCookies } = await import("./twitter-cookies");
  const { fetchTwitterBookmarks, convertToBookmarkRecord } =
    await import("./twitter");

  // 1. 尝试自动提取 cookies
  let cookies = await extractTwitterCookies();

  // 2. 如果失败，使用手动输入的 cookies
  if (!cookies && settings.twitterCookies) {
    cookies = {
      ct0: settings.twitterCookies.ct0,
      authToken: settings.twitterCookies.authToken,
    };
  }

  if (!cookies) {
    throw new Error(
      "无法获取 Twitter cookies。请确保已在浏览器中登录 Twitter，或在设置中手动输入 cookies。",
    );
  }

  // 3. 同步书签
  let totalCount = 0;
  let cursor: string | undefined;
  const maxPages = 100;

  // 用户点「停止」后 signal.aborted 变 true，循环在页边界收尾
  const signal = beginSync("twitter");
  try {
    for (let page = 0; page < maxPages; page++) {
      if (signal.aborted) break;

      const {
        bookmarks,
        cursor: nextCursor,
        hasMore,
      } = await fetchTwitterBookmarks({
        csrfToken: cookies.ct0,
        authToken: cookies.authToken,
        cursor,
      });

      if (bookmarks.length === 0) break;

      // 增量同步：检查是否已索引
      for (const bookmark of bookmarks) {
        const existing = await db.bookmarks.get(`tw-${bookmark.tweetId}`);
        if (existing?.status === "indexed") {
          console.log("[FlowSearch] 已到达已索引的书签，停止同步");
          await saveSettings({ lastTwitterSync: Date.now() });
          return { total: totalCount, queued: totalCount };
        }
      }

      // 快速路径：批量嵌入
      const texts = bookmarks.map((b) => {
        let text = `@${b.authorHandle || "unknown"}: ${b.text}`;
        if (b.quotedTweetText) {
          text += `\n\n引用: ${b.quotedTweetText}`;
        }
        return text;
      });

      // 尝试批量嵌入，失败时降级到单个嵌入
      let embeddings: (number[] | undefined)[] = new Array(texts.length);
      let batchFailed = false;
      const tweetEmbedCfg = resolveEmbedConfig(settings);

      try {
        embeddings = await batchEmbedTexts(
          texts,
          tweetEmbedCfg.apiKey,
          tweetEmbedCfg.model,
          tweetEmbedCfg.baseURL,
          tweetEmbedCfg.backend,
          signal,
        );
      } catch (batchError) {
        // 停止导致的中止不算失败：不再降级重试，直接交给页边界收尾
        if (signal.aborted) break;
        console.warn(
          "[FlowSearch] Twitter batch embed failed, fallback to individual:",
          batchError,
        );
        batchFailed = true;

        // 降级策略：逐个嵌入（有缓存保护）
        for (let i = 0; i < texts.length; i++) {
          if (signal.aborted) break;
          try {
            const { embedding } = await getEmbedding(
              texts[i],
              tweetEmbedCfg.apiKey,
              signal,
              tweetEmbedCfg.model,
              tweetEmbedCfg.baseURL,
              "doc",
              tweetEmbedCfg.backend,
            );
            embeddings[i] = embedding;
          } catch (err) {
            console.warn(
              `[FlowSearch] Failed to embed tweet ${bookmarks[i].tweetId}:`,
              err,
            );
            embeddings[i] = undefined;
          }
        }
        if (signal.aborted) break;
      }

      const records: BookmarkRecord[] = bookmarks.map((bookmark, i) => {
        const record = convertToBookmarkRecord(bookmark, embeddings[i]);
        // 如果嵌入失败，标记为 pending 以便后续重试
        if (!embeddings[i]) {
          record.status = "pending";
        }
        return record;
      });

      await upsertBookmarks(records);
      totalCount += bookmarks.length;

      try {
        await upsertSearchEngineBatch(records);
        await flushSaveSearchEngine();
      } catch (e) {
        console.warn("[indexer] Search engine sync failed:", e);
      }

      // LLM 增强（如果启用）
      if (settings.enableLLMEnrichment) {
        const provider = getLLMProvider();
        if (provider) {
          for (let i = 0; i < bookmarks.length; i++) {
            if (signal.aborted) break;
            if (!embeddings[i]) continue; // 跳过嵌入失败的
            const bookmark = bookmarks[i];
            const text = texts[i];
            try {
              const llmResult = await provider.generateDeepContent(
                text.slice(0, 4000),
              );
              // 推文的"正文"就是推文文本本身。注意 texts[i] 已形如
              // "@handle: 推文内容"，而 title 也是 @handle —— 直接塞进去会重复
              // 作者名，因此这里只取推文正文部分（含引用推文）。
              const tweetBody = bookmark.quotedTweetText
                ? `${bookmark.text}\n\n引用: ${bookmark.quotedTweetText}`
                : bookmark.text;
              const newText = buildEmbeddingText(
                `@${bookmark.authorHandle || "unknown"}`,
                llmResult.summary,
                llmResult.tags,
                `https://x.com/${bookmark.authorHandle || "i"}/status/${bookmark.tweetId}`,
                normalizeEmbedContentMode(settings.embedContentMode) === "fulltext"
                  ? tweetBody
                  : undefined,
              );
              const { embedding } = await getEmbedding(
                newText,
                tweetEmbedCfg.apiKey,
                signal,
                tweetEmbedCfg.model,
                tweetEmbedCfg.baseURL,
                "doc",
                tweetEmbedCfg.backend,
              );
              await updateBookmark(`tw-${bookmark.tweetId}`, {
                summary: llmResult.summary,
                tags: llmResult.tags,
                embedding,
                llmEnhanced: true,
              });
            } catch (llmError) {
              // 停止导致的中止不算失败：静默收尾
              if (signal.aborted) break;
              console.warn(
                `[indexer] LLM enhancement failed for tweet ${bookmark.tweetId}:`,
                llmError,
              );
            }
          }
        }
      }

      const successCount = records.filter((r) => r.status === "indexed").length;
      console.log(
        `[FlowSearch] Twitter page ${page + 1}: ${successCount}/${bookmarks.length} indexed ${batchFailed ? "(fallback mode)" : ""}`,
      );

      if (!hasMore) break;

      // 速率限制：600ms 延迟
      await new Promise((resolve) => setTimeout(resolve, 600));
      cursor = nextCursor;
    }
  } catch (error: any) {
    console.error("[FlowSearch] Twitter 同步失败:", error);
    if (error.message?.includes("401") || error.message?.includes("403")) {
      return {
        total: 0,
        queued: 0,
        error:
          "Cookie 已过期。请在浏览器中重新登录 Twitter，或手动输入新的 cookies。",
      };
    }
    throw error;
  } finally {
    endSync("twitter", signal);
  }

  if (signal.aborted) {
    console.log("[FlowSearch] Twitter 书签同步已被用户停止");
    return { total: totalCount, queued: totalCount, stopped: true };
  }

  await saveSettings({ lastTwitterSync: Date.now() });
  return { total: totalCount, queued: totalCount };
}
