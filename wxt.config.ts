import { defineConfig } from "wxt";
import { fileURLToPath } from "node:url";

// WASM 资产（package exports 未导出 .wasm）由构建钩子复制到 public/，
// 运行时通过 browser.runtime.getURL 加载：
// - webxtract-blood: 本地 HTML 文章提取器（markdown/text/html，离线提取）
import { copyFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";

const WASM_ASSETS: Array<{ source: string; fileName: string }> = [
  {
    source: fileURLToPath(
      new URL(
        "./node_modules/webxtract-blood/dist/webxtract.wasm",
        import.meta.url,
      ),
    ),
    fileName: "webxtract.wasm",
  },
];

export default defineConfig({
  hooks: {
    "build:before": () => {
      for (const asset of WASM_ASSETS) {
        if (!existsSync(asset.source)) {
          throw new Error(
            `[wxt] missing wasm asset: ${asset.source} — check the package layout / version of the dependency that provides ${asset.fileName}`,
          );
        }
        const dest = join(process.cwd(), "public", asset.fileName);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(asset.source, dest);
      }
    },
  },
  // 阻止 Vite 把 .wasm 内联成 base64 塞进 background.js：
  // webxtract-blood 等 wasm 包用
  // `new URL('*.wasm', import.meta.url)` 定位 wasm，Vite 的
  // vite:asset-import-meta-url 插件会把它当资源字面量烘进产物：
  // - 给 new URL 打上 /* @vite-ignore */（该插件显式跳过这种写法）
  // - assetsInlineLimit: 0 作为第二道防护（小资源也不再转 base64）
  // 否则 wasm 被转成 base64 会让 background.js 异常膨胀，
  // 而运行时真正加载的是 public/ 下经扩展 URL 取到的那份。
  vite: () => ({
    build: { assetsInlineLimit: 0 },
    plugins: [
      {
        name: "wxt:disable-wasm-import-meta-url",
        enforce: "pre",
        transform: {
          filter: { code: /new\s+URL\(\s*["'`][^"'`]*\.wasm["'`]/ },
          handler(code) {
            return code.replace(
              /new\s+URL\(\s*(?=['"`][^'"`]*\.wasm)/g,
              "new URL(/* @vite-ignore */ ",
            );
          },
        },
      },
    ],
  }),
  modules: ["@wxt-dev/module-solid"],
  manifest: {
    name: "Flow Search",
    permissions: [
      "storage",
      "tabs",
      "bookmarks",
      "cookies",
      "history",
      "alarms",
      // Daily digest completion notification
      "notifications",
      // Code Wiki: spawn offscreen document to host the parser Web Worker
      // (Chrome MV3 only — Firefox falls back to in-SW cooperative yielding).
      "offscreen",
    ],
    host_permissions: [
      "https://x.com/*",
      "https://twitter.com/*",
      "https://api.x.com/*",
      "https://www.googleapis.com/*",
      "https://content.googleapis.com/*",
      "https://api.dropboxapi.com/*",
      "https://content.dropboxapi.com/*",
      "https://api.github.com/*",
      // TypeSafe Jev 评估 API（无 CORS 头，必须走 host permission）
      "https://api.typesafe.ai/*",
    ],
    // 本地 HTML 提取（webxtract-blood）需要 WASM 实例化：
    // MV3 默认 CSP (script-src 'self') 禁止 wasm-eval，需显式放开。
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';",
    },
    omnibox: { keyword: "bi" },
    trial_tokens: process.env.CHROME_AI_TRIAL_TOKEN
      ? [{ token: process.env.CHROME_AI_TRIAL_TOKEN }]
      : undefined,
  },
});
