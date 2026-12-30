/**
 * 本地 HTML → Markdown 提取 — 封装 webxtract-blood（纯 WASM 文章提取器）
 *
 * 设计要点：
 * - 纯 WASM 可读性打分（无 ML 权重、无网络请求），输出 metadata / 正文纯文本 /
 *   Markdown / 清洗后 HTML；本适配只取 Markdown + title/description
 * - 完全在设备端运行，无第三方请求
 * - wasm 由 wxt.config.ts 构建钩子复制到 public/，包的 browser 入口通过
 *   import.meta.url 相对 worker 定位 webxtract.wasm 并 fetch
 *   （MV3 SW / offscreen / options 通用）
 * - 超大页面先按 8 MiB 字节上限截断到标签边界，避免触发库的 10 MB 输入上限
 *
 * 页面内容提取唯一的本地转换器：fetch HTML 后交给 webxtract-blood 输出正文
 */

import { extract } from "webxtract-blood";

/** 本地转换结果：markdown 正文 + 页面 metadata */
export interface LocalMarkdownConversion {
  markdown: string;
  title?: string;
  description?: string;
}

/**
 * 转换输入上限（8 MiB）。库的硬上限为 10 MB；与既有行为保持一致，
 * 按字节计的 CJK 页面在 ~70 万字符就会触顶，而本后端的目标场景正是长非文章页。
 */
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

/**
 * 超出上限时按字节截断到标签边界。
 *
 * 优先回退到末尾附近的最后一个 '>'（或 '<' 之前），避免把标签从中间切断；
 * 若末尾附近没有任何标签（说明截断点落在一个超长文本节点里），直接保留
 * 部分文本即可 —— HTML 解析器会正常恢复，回退到很远的旧标签反而会丢正文。
 */
function truncateToByteLimit(html: string): string {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(html);
  if (bytes.byteLength <= MAX_INPUT_BYTES) return html;

  const rough = new TextDecoder().decode(bytes.slice(0, MAX_INPUT_BYTES));
  const boundaryWindow = 4096;
  const lastTag = rough.lastIndexOf(">");
  if (lastTag >= 0 && lastTag >= rough.length - boundaryWindow) {
    return rough.slice(0, lastTag + 1);
  }
  const lastOpen = rough.lastIndexOf("<");
  if (lastOpen >= 0 && lastOpen >= rough.length - boundaryWindow) {
    return rough.slice(0, lastOpen);
  }
  return rough;
}

/**
 * 将页面 HTML 提取为 Markdown（内部懒加载 wasm）。
 *
 * 配置：
 * - formats: ["markdown", "text"]：需要正文 Markdown；同时取纯文本，在
 *   Markdown 为空但可读正文仍在时兜底
 * - frontmatter: false（元数据直接由 title / description 字段返回，不拼进正文）
 * - url：用于相对链接 / 图片解析与元数据提取
 * - 超大页面先截断到 8 MiB 标签边界
 */
export async function convertHtmlToMarkdown(
  html: string,
  url?: string,
): Promise<LocalMarkdownConversion> {
  const input = truncateToByteLimit(html);
  const result = await extract(input, {
    formats: ["markdown", "text"],
    frontmatter: false,
    url: url ?? null,
  });

  const markdown = result.markdown?.trim()
    ? result.markdown
    : (result.bodyText ?? "");

  return {
    markdown,
    title: result.title ?? undefined,
    description: result.description || undefined,
  };
}
