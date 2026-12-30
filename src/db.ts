/**
 * IndexedDB 数据库封装 - 使用 Dexie.js
 * 存储书签向量索引数据
 */
import Dexie, { Table } from "dexie";
import { isEmbedConfigured, isLLMConfigured } from "./service-config";
import { clearLearnedRemoteDimCache } from "./embedding-space";
import type {
  BookmarkRecord,
  IndexQueueRecord,
  Settings,
  CodeSymbol,
  CodeEdge,
  WikiDoc,
  CodeEmbedding,
} from "./types";

const SETTINGS_KEY = "settings";

/** 已移除的旧设置字段：读取/保存时清理，避免旧值（含旧凭据）残留 */
const REMOVED_SETTINGS_KEYS = [
  "embedBackend",
  "embedApiKey",
  "embedBaseURL",
  "llmApiKey",
  "llmBaseURL",
  "readerBackend",
  "cloudflareReaderUrl",
  "cloudflareReaderToken",
] as const;

/** 概念记录 */
export interface ConceptRecord {
  id: string; // hash of name
  name: string;
  definition: string;
  category: string;
  embedding?: number[];
  occurrences: { bookmarkId: string; context: string }[];
  relatedConcepts: string[];
  firstSeen: number;
  lastSeen: number;
  frequency: number;
}

/** 概念关系 */
export interface ConceptRelation {
  id?: number;
  sourceId: string;
  targetId: string;
  relationType: "extends" | "contradicts" | "related" | "implements" | "cites";
  strength: number;
  evidence: string[];
}

/** 每日简报 */
export interface DailyDigest {
  date: string; // YYYY-MM-DD
  generatedAt: number;
  stats: {
    pagesIndexed: number;
    readingTime: number;
    domains: string[];
  };
  headlineInsight: string;
  newConcepts: { name: string; definition: string; source: string; importance: string }[];
  connections: { description: string; sourceA: string; sourceB: string; relation: string }[];
  bookmarks: { title: string; url: string; quickSummary: string; contentType: string }[];
}
/** 通用 KV 记录（持久化大块数据，如序列化后的 Orama 索引） */
export interface KVRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

class BookmarkDB extends Dexie {
   bookmarks!: Table<BookmarkRecord, string>;
   indexQueue!: Table<IndexQueueRecord, string>;
   concepts!: Table<ConceptRecord, string>;
   conceptRelations!: Table<ConceptRelation, number>;
   dailyDigests!: Table<DailyDigest, string>;
  codeSymbols!: Table<CodeSymbol, string>;
  codeEdges!: Table<CodeEdge, string>;
  wikiDocs!: Table<WikiDoc, string>;
  codeEmbeddings!: Table<CodeEmbedding, string>;
  kvStore!: Table<KVRecord, string>;
  constructor() {
    super("FlowSearch");
    // v1: original schema (Dexie 3 installs stored IDB version as-is)
    this.version(1).stores({
      bookmarks: "id, url, status, indexedAt",
    });
    // v2: added vectorId index (Dexie 4 stores IDB version as version*10)
    this.version(2).stores({
      bookmarks: "id, url, status, indexedAt, vectorId",
    });
    // v3: remove unused vectorId index (EdgeVec removed; pure cosine similarity)
    this.version(3).stores({
      bookmarks: "id, url, status, indexedAt",
    });
    // v4: add indexQueue for persistent indexing queue
    this.version(4).stores({
      bookmarks: "id, url, status, indexedAt",
      indexQueue: "bookmarkId, url, enqueuedAt",
    });
    // v5: add aiProvider default to storage.local settings
    this.version(5)
      .stores({
        bookmarks: "id, url, status, indexedAt",
        indexQueue: "bookmarkId, url, enqueuedAt",
      })
      .upgrade(async () => {
        try {
          const result = await browser.storage.local.get(SETTINGS_KEY);
          const stored = result[SETTINGS_KEY] as
            | Record<string, unknown>
            | undefined;
          if (stored && stored.aiProvider === undefined) {
            await browser.storage.local.set({
              [SETTINGS_KEY]: { ...stored, aiProvider: "remote" },
            });
          }
        } catch (e) {
          console.warn("[db] v5 migration skipped:", e);
        }
      });
    // v6: migrate aiProvider "chrome" to "remote" (Chrome AI support removed)
    this.version(6)
      .stores({
        bookmarks: "id, url, status, indexedAt",
        indexQueue: "bookmarkId, url, enqueuedAt",
      })
      .upgrade(async () => {
        try {
          const result = await browser.storage.local.get(SETTINGS_KEY);
          const stored = result[SETTINGS_KEY] as
            | Record<string, unknown>
            | undefined;
          if (stored && stored.aiProvider === "chrome") {
            await browser.storage.local.set({
              [SETTINGS_KEY]: { ...stored, aiProvider: "remote" },
            });
            console.log("[db] v6 migration: aiProvider 'chrome' -> 'remote'");
          }
        } catch (e) {
          console.warn("[db] v6 migration skipped:", e);
        }
      });
    // v7: add concepts, conceptRelations, dailyDigests for knowledge base
    this.version(7).stores({
      bookmarks: "id, url, status, indexedAt, *tags, source",
      indexQueue: "bookmarkId, url, enqueuedAt",
      concepts: "id, name, category, frequency, lastSeen",
      conceptRelations: "++id, sourceId, targetId, relationType",
      dailyDigests: "date",
    });
    // v8: add code wiki tables (codeSymbols, codeEdges, wikiDocs, codeEmbeddings)
    this.version(8).stores({
      bookmarks: "id, url, status, indexedAt, *tags, source",
      indexQueue: "bookmarkId, url, enqueuedAt",
      concepts: "id, name, category, frequency, lastSeen",
      conceptRelations: "++id, sourceId, targetId, relationType",
      dailyDigests: "date",
      codeSymbols: "id, name, kind, filePath, repoUrl, branch",
      codeEdges: "id, from, to, kind, repoUrl",
      wikiDocs: "id, title, repoUrl, updatedAt, kind",
      codeEmbeddings: "id, repoUrl",
    });
    // v9: code wiki tables — add repoUrl index on edges for fast per-repo queries
    // (Dexie auto-migrates existing data; new field is optional on read)
    this.version(9).stores({
      bookmarks: "id, url, status, indexedAt, *tags, source",
      indexQueue: "bookmarkId, url, enqueuedAt",
      concepts: "id, name, category, frequency, lastSeen",
      conceptRelations: "++id, sourceId, targetId, relationType",
      dailyDigests: "date",
      codeSymbols: "id, name, kind, filePath, repoUrl, branch",
      codeEdges: "id, from, to, kind, repoUrl",
      wikiDocs: "id, title, repoUrl, updatedAt, kind",
      codeEmbeddings: "id, repoUrl",
    });
    // v10: add generic KV store for large payloads (Orama serialized indexes
    // moved off storage.local, whose 10MB quota forced a 900KB skip-guard)
    this.version(10).stores({
      bookmarks: "id, url, status, indexedAt, *tags, source",
      indexQueue: "bookmarkId, url, enqueuedAt",
      concepts: "id, name, category, frequency, lastSeen",
      conceptRelations: "++id, sourceId, targetId, relationType",
      dailyDigests: "date",
      codeSymbols: "id, name, kind, filePath, repoUrl, branch",
      codeEdges: "id, from, to, kind, repoUrl",
      wikiDocs: "id, title, repoUrl, updatedAt, kind",
      codeEmbeddings: "id, repoUrl",
      kvStore: "key",
    });
  }
}

export const db = new BookmarkDB();

/** 获取所有待索引的书签 */
export async function getPendingBookmarks(): Promise<BookmarkRecord[]> {
  return db.bookmarks.where("status").equals("pending").toArray();
}

/** 获取所有已索引的书签 */
export async function getIndexedBookmarks(): Promise<BookmarkRecord[]> {
  return db.bookmarks.where("status").equals("indexed").toArray();
}

/** 获取所有已索引的书签记录（用于重建搜索引擎） */
export async function getAllIndexedRecords(): Promise<BookmarkRecord[]> {
  return db.bookmarks.where("status").equals("indexed").toArray();
}

/** 根据 URL 查找记录 */
export async function getBookmarkByUrl(
  url: string,
): Promise<BookmarkRecord | undefined> {
  return db.bookmarks.where("url").equals(url).first();
}

/** 批量查询 URL 是否已索引 (返回已索引的 URL Set) */
export async function getIndexedUrls(urls: string[]): Promise<Set<string>> {
  const indexedUrls = new Set<string>();

  // 批量查询，每次最多 100 个避免性能问题
  const BATCH_SIZE = 100;
  for (let i = 0; i < urls.length; i += BATCH_SIZE) {
    const batch = urls.slice(i, i + BATCH_SIZE);
    const records = await db.bookmarks
      .where("url")
      .anyOf(batch)
      .filter((r) => r.status === "indexed")
      .toArray();

    for (const r of records) {
      indexedUrls.add(r.url);
    }
  }

  return indexedUrls;
}

/** 批量查询书签 ID 是否已索引 (返回已索引的 ID Set) */
export async function getIndexedBookmarkIds(ids: string[]): Promise<Set<string>> {
  const indexedIds = new Set<string>();

  const BATCH_SIZE = 200;
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    const records = await db.bookmarks.bulkGet(batch);
    for (const record of records) {
      if (record?.status === "indexed") {
        indexedIds.add(record.id);
      }
    }
  }

  return indexedIds;
}

/** 批量插入或更新书签记录 */
export async function upsertBookmarks(
  records: BookmarkRecord[],
): Promise<void> {
  await db.bookmarks.bulkPut(records);
}

/** 更新单条记录 */
export async function updateBookmark(
  id: string,
  updates: Partial<BookmarkRecord>,
): Promise<void> {
  await db.bookmarks.update(id, updates);
}

/** 删除书签记录 */
export async function deleteBookmark(id: string): Promise<void> {
  await db.bookmarks.delete(id);
}

/** 获取索引统计 */
export async function getIndexStats(): Promise<{
  total: number;
  indexed: number;
  pending: number;
  failed: number;
}> {
  const [total, indexed, pending, failed] = await Promise.all([
    db.bookmarks.count(),
    db.bookmarks.where("status").equals("indexed").count(),
    db.bookmarks.where("status").equals("pending").count(),
    db.bookmarks.where("status").equals("failed").count(),
  ]);
  return { total, indexed, pending, failed };
}

/** 清空数据库 */
export async function clearAll(): Promise<void> {
  await db.transaction("rw", db.bookmarks, db.indexQueue, async () => {
    await db.bookmarks.clear();
    await db.indexQueue.clear();
  });
}

/** 判断错误是否来自存储配额不足 */
export function isStorageQuotaError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : "";
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    /quota|storage.*full|exceeds?.*limit/i.test(message)
  );
}

/** 写入通用 KV 存储（IndexedDB 结构化克隆，适合大数据块，无 storage.local 配额限制） */
export async function kvSet(key: string, value: unknown): Promise<void> {
  try {
    await db.kvStore.put({ key, value, updatedAt: Date.now() });
  } catch (error) {
    if (isStorageQuotaError(error)) {
      console.error(
        `[db] IndexedDB quota exceeded while writing "${key}" — ` +
          "reduce bookmark count / disable fulltext embedding, or free disk space",
      );
    }
    throw error;
  }
}

/** 读取通用 KV 存储 */
export async function kvGet<T>(key: string): Promise<T | undefined> {
  const record = await db.kvStore.get(key);
  return record?.value as T | undefined;
}

/** 删除通用 KV 存储项（不存在的 key 静默成功） */
export async function kvDelete(key: string): Promise<void> {
  await db.kvStore.delete(key);
}

/** 获取所有失败的书签 */
export async function getFailedBookmarks(): Promise<BookmarkRecord[]> {
  return db.bookmarks.where("status").equals("failed").toArray();
}

/**
 * 获取失败/降级链接列表（供用户二次验证与删除）
 * 包含：索引失败（status=failed）、内容提取失败或 README 丰富化失败（error 已记录）
 */
export async function getFailureList(): Promise<BookmarkRecord[]> {
  return db.bookmarks
    .filter((r) => r.status === "failed" || r.error !== undefined)
    .toArray();
}
/** 获取可进行链接检查的书签（已索引，按上次检查时间升序，未检查的优先） */
export async function getUncheckedBookmarks(
  limit?: number,
): Promise<BookmarkRecord[]> {
  const indexed = await db.bookmarks
    .where("status")
    .equals("indexed")
    .toArray();
  const sorted = indexed.sort((a, b) => {
    const aChecked = a.linkCheckedAt ?? 0;
    const bChecked = b.linkCheckedAt ?? 0;
    return aChecked - bChecked;
  });
  return limit ? sorted.slice(0, limit) : sorted;
}

/** 获取所有已索引书签的 URL 统计（用于重复检测） */
export async function getAllIndexedUrls(): Promise<
  { url: string; ids: string[] }[]
> {
  const indexed = await db.bookmarks
    .where("status")
    .equals("indexed")
    .toArray();
  const urlMap = new Map<string, string[]>();
  for (const r of indexed) {
    const ids = urlMap.get(r.url);
    if (ids) {
      ids.push(r.id);
    } else {
      urlMap.set(r.url, [r.id]);
    }
  }
  const groups: { url: string; ids: string[] }[] = [];
  for (const [url, ids] of urlMap) {
    if (ids.length >= 2) {
      groups.push({ url, ids });
    }
  }
  return groups;
}

/** 批量更新链接健康状态 */
export async function updateLinkStatus(
  updates: { id: string; linkStatus: number; linkCheckedAt: number }[],
): Promise<void> {
  await db.transaction("rw", db.bookmarks, async () => {
    for (const { id, linkStatus, linkCheckedAt } of updates) {
      await db.bookmarks.update(id, { linkStatus, linkCheckedAt });
    }
  });
}

/** 获取死链书签（linkStatus >= 400 或 0/超时） */
export async function getDeadLinks(): Promise<BookmarkRecord[]> {
  const indexed = await db.bookmarks
    .where("status")
    .equals("indexed")
    .toArray();
  return indexed.filter((r) => {
    if (r.linkStatus === undefined) return false;
    return r.linkStatus >= 400 || r.linkStatus === 0;
  });
}

/** 获取链接健康统计 */
export async function getLinkHealthStats(): Promise<{
  total: number;
  alive: number;
  dead: number;
  unchecked: number;
  lastCheckAt?: number;
}> {
  const indexed = await getIndexedBookmarks();
  let alive = 0;
  let dead = 0;
  let unchecked = 0;
  let lastCheckAt: number | undefined;

  for (const r of indexed) {
    if (r.linkStatus === undefined) {
      unchecked++;
    } else if (r.linkStatus >= 200 && r.linkStatus < 400) {
      alive++;
    } else {
      dead++;
    }
    if (r.linkCheckedAt && (!lastCheckAt || r.linkCheckedAt > lastCheckAt)) {
      lastCheckAt = r.linkCheckedAt;
    }
  }

  return {
    total: indexed.length,
    alive,
    dead,
    unchecked,
    lastCheckAt,
  };
}

// === 设置管理 ===

const defaultSettings: Settings = {
  openaiApiKey: undefined,
  baseURL: "https://api.openai.com/v1",
  searchMode: "hybrid",
  searchEngine: "orama",
  jevApiKey: undefined,
  jevBaseURL: undefined,
  vectorWeight: 0.4,
  selectedFolderIds: [],
  githubToken: undefined,
  githubSyncEnabled: false,
  twitterSyncEnabled: false,
  enableLLMEnrichment: true, // 默认启用 LLM 增强
  embeddingModel: "text-embedding-3-small", // 默认 embedding 模型
  llmModel: "gpt-4o-mini", // 默认 LLM 模型
  embedContentMode: "summary", // 默认只用标题+摘要+标签；可切 fulltext 纳入正文
  gistSyncEnabled: false,
  gistId: undefined,
  gistDeviceId: undefined,
  lastGistSync: undefined,

  cloudSyncVectorEnabled: true,
  cloudSyncBookmarksEnabled: false,
  historySyncEnabled: false,
  historyDays: 30,
  language: "en",
  aiProvider: "remote",
  githubReadmeVersion: 0,
  linkCheckEnabled: false,
  linkCheckInterval: 24,
  linkCheckConcurrency: 5,
  linkCheckTimeoutMs: 8000,
  categoryRules: "",
  categoryFolderMap: {},
  searchResultLimit: 20,
  ragTopK: 8,
  autoIndexEnabled: true, // 新增/修改书签自动入队索引
  excludedDomains: [],
  githubSyncInterval: 24,
  twitterSyncInterval: 24,
  historySyncInterval: 24,
  digestEnabled: true,
  digestHour: 9,
  digestNotifyEnabled: true,
  cloudSyncProvider: null,
  cloudSyncToken: undefined,
  cloudSyncEnabled: false,
  cloudSyncInterval: 24,
  lastCloudSync: undefined,
  cloudSyncDeviceId: undefined,
  cloudSyncFileId: undefined,
};

/** 确保旧凭据清理只落盘一次（进程内标记，写回幂等） */
let legacySettingsPersisted = false;

/** 获取设置 */
export async function getSettings(): Promise<Settings> {
  const result = await browser.storage.local.get(SETTINGS_KEY);
  const settings = { ...defaultSettings, ...(result[SETTINGS_KEY] as Settings) };
  // 读取时迁移：清理已移除的旧设置字段（本地 embedding / per-service 覆盖 / reader 配置）。
  // 检测到旧字段时立即写回，确保旧值（含旧凭据）从 storage 中真正清除
  const stale = settings as Record<string, unknown>;
  const hasStaleFields = REMOVED_SETTINGS_KEYS.some((key) => key in stale);
  if (hasStaleFields) {
    for (const key of REMOVED_SETTINGS_KEYS) delete stale[key];
    if (!legacySettingsPersisted) {
      legacySettingsPersisted = true;
      browser.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {});
    }
  }
  return settings;
}

/** 保存设置 */
export async function saveSettings(settings: Partial<Settings>): Promise<void> {
  const current = await getSettings();
  const next = { ...current, ...settings } as Settings & Record<string, unknown>;
  // 清理已移除的旧字段，防止旧同步 blob / 旧版本设置重新写入
  for (const key of REMOVED_SETTINGS_KEYS) delete next[key];
  await browser.storage.local.set({ [SETTINGS_KEY]: next });
}

/** 恢复全部设置为默认值（不清除索引数据） */
export async function resetSettings(): Promise<void> {
  clearLearnedRemoteDimCache();
  await browser.storage.local.set({
    [SETTINGS_KEY]: { ...defaultSettings },
  });
}

/** 检查 AI 能力是否可用（共享 API Key 配置）。 */
export async function hasApiKey(): Promise<boolean> {
  const settings = await getSettings();
  return isEmbedConfigured(settings) || isLLMConfigured(settings);
}

// === 知识库管理 ===

/** 生成概念ID (SubtleCrypto, collision-free) */
async function conceptId(name: string): Promise<string> {
  const data = new TextEncoder().encode(name.toLowerCase().trim());
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

/** 保存概念（增量更新，批量事务） */
export async function upsertConcepts(
  concepts: Array<{
    name: string;
    definition: string;
    category: string;
    relatedConcepts: string[];
    bookmarkId: string;
    context: string;
  }>,
): Promise<void> {
  const MAX_OCCURRENCES = 50;
  const now = Date.now();

  // 生成所有 ID（并行）
  const ids = await Promise.all(concepts.map((c) => conceptId(c.name)));

  // 批量读取已有概念
  const existingMap = new Map<string, ConceptRecord>();
  const existing = await db.concepts.bulkGet(ids);
  for (const rec of existing) {
    if (rec) existingMap.set(rec.id, rec);
  }

  const toPut: ConceptRecord[] = [];

  for (let i = 0; i < concepts.length; i++) {
    const c = concepts[i];
    const id = ids[i];
    const prev = existingMap.get(id);

    if (prev) {
      const occurrences = [...prev.occurrences, { bookmarkId: c.bookmarkId, context: c.context }];
      const relatedSet = new Set([...prev.relatedConcepts, ...c.relatedConcepts]);
      toPut.push({
        ...prev,
        occurrences: occurrences.slice(-MAX_OCCURRENCES),
        lastSeen: now,
        frequency: occurrences.length,
        relatedConcepts: [...relatedSet].slice(0, 20),
      });
    } else {
      toPut.push({
        id,
        name: c.name,
        definition: c.definition,
        category: c.category,
        occurrences: [{ bookmarkId: c.bookmarkId, context: c.context }],
        relatedConcepts: c.relatedConcepts.slice(0, 20),
        firstSeen: now,
        lastSeen: now,
        frequency: 1,
      });
    }
  }

  if (toPut.length > 0) {
    await db.concepts.bulkPut(toPut);
  }
}

/** 按频率获取热门概念 */
export async function getTopConcepts(limit = 50): Promise<ConceptRecord[]> {
  return db.concepts.orderBy("frequency").reverse().limit(limit).toArray();
}

/** 搜索概念 */
export async function searchConcepts(query: string): Promise<ConceptRecord[]> {
  const lower = query.toLowerCase();
  return db.concepts
    .filter((c) => c.name.toLowerCase().includes(lower) || c.definition.toLowerCase().includes(lower))
    .toArray();
}

/** 保存概念关系 */
export async function saveConceptRelations(
  relations: Omit<ConceptRelation, "id">[],
): Promise<void> {
  await db.conceptRelations.bulkAdd(relations as ConceptRelation[]);
}

/** 获取概念的关系 */
export async function getConceptRelations(conceptId: string): Promise<ConceptRelation[]> {
  return db.conceptRelations
    .where("sourceId").equals(conceptId)
    .or("targetId").equals(conceptId)
    .toArray();
}

/** 保存每日简报 */
export async function saveDailyDigest(digest: DailyDigest): Promise<void> {
  await db.dailyDigests.put(digest);
}

/** 获取每日简报 */
export async function getDailyDigest(date: string): Promise<DailyDigest | undefined> {
  return db.dailyDigests.get(date);
}

/** 获取最近N天的简报 */
export async function getRecentDigests(days = 7): Promise<DailyDigest[]> {
  const dates: string[] = [];
  const now = new Date();
  for (let i = 0; i < days; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    dates.push(d.toISOString().split("T")[0]);
  }
  return db.dailyDigests.bulkGet(dates).then((r) => r.filter(Boolean) as DailyDigest[]);
}

// === Code Wiki 数据库操作 ===

/** 批量保存代码符号 */
export async function upsertCodeSymbols(symbols: CodeSymbol[]): Promise<void> {
  if (symbols.length === 0) return;
  await db.codeSymbols.bulkPut(symbols);
}

/** 获取仓库的所有代码符号 */
export async function getCodeSymbolsByRepo(repoUrl: string): Promise<CodeSymbol[]> {
  return db.codeSymbols.where("repoUrl").equals(repoUrl).toArray();
}

/** 获取单个代码符号 */
export async function getCodeSymbol(id: string): Promise<CodeSymbol | undefined> {
  return db.codeSymbols.get(id);
}

/** 批量保存代码边 */
export async function upsertCodeEdges(edges: CodeEdge[]): Promise<void> {
  if (edges.length === 0) return;
  await db.codeEdges.bulkPut(edges);
}

/** 获取仓库的所有代码边 */
export async function getCodeEdgesByRepo(repoUrl: string): Promise<CodeEdge[]> {
  return db.codeEdges.where("repoUrl").equals(repoUrl).toArray();
}

/** 批量保存 Wiki 文档 */
export async function upsertWikiDocs(docs: WikiDoc[]): Promise<void> {
  if (docs.length === 0) return;
  await db.wikiDocs.bulkPut(docs);
}

/** 获取仓库的所有 Wiki 文档 */
export async function getWikiDocsByRepo(repoUrl: string): Promise<WikiDoc[]> {
  return db.wikiDocs.where("repoUrl").equals(repoUrl).toArray();
}

/** 获取单个 Wiki 文档 */
export async function getWikiDoc(id: string): Promise<WikiDoc | undefined> {
  return db.wikiDocs.get(id);
}

/** 批量保存代码嵌入 */
export async function upsertCodeEmbeddings(embeddings: CodeEmbedding[]): Promise<void> {
  if (embeddings.length === 0) return;
  await db.codeEmbeddings.bulkPut(embeddings);
}

/** 获取仓库的所有代码嵌入 */
export async function getCodeEmbeddingsByRepo(repoUrl: string): Promise<CodeEmbedding[]> {
  return db.codeEmbeddings.where("repoUrl").equals(repoUrl).toArray();
}

/** 获取单个代码嵌入 */
export async function getCodeEmbedding(id: string): Promise<CodeEmbedding | undefined> {
  return db.codeEmbeddings.get(id);
}

/** 清空仓库的代码 wiki 数据 */
export async function clearCodeWikiByRepo(repoUrl: string): Promise<void> {
  await db.codeSymbols.where("repoUrl").equals(repoUrl).delete();
  await db.codeEdges.where("repoUrl").equals(repoUrl).delete();
  await db.wikiDocs.where("repoUrl").equals(repoUrl).delete();
  await db.codeEmbeddings.where("repoUrl").equals(repoUrl).delete();
}
