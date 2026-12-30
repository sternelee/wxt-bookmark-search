/**
 * Twitter/X Cookie 提取工具
 * 使用 WebExtension cookies API 直接获取 cookies（兼容 Chrome / Firefox）
 */

export interface TwitterCookies {
  ct0: string;
  authToken: string;
}

/** X 公开 Web Bearer token（与 web 客户端一致） */
const X_PUBLIC_BEARER =
  "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

/** 浏览器可能把登录态 cookie 挂在 x.com 或 twitter.com 域下 */
const X_COOKIE_URLS = [
  "https://x.com",
  "https://twitter.com",
  "https://www.x.com",
  "https://www.twitter.com",
] as const;

interface CookieQuery {
  url: string;
  name: string;
}

/**
 * 查找指定 cookie：按 URL 依次尝试，并兼容 Firefox 的 firstPartyDomain。
 * Firefox 容器标签页/分区会返回不同 cookieStoreId，普通查询拿不到时再扫描全部。
 */
async function findCookie(name: string): Promise<string | null> {
  const queries: CookieQuery[] = X_COOKIE_URLS.map((url) => ({ url, name }));

  for (const query of queries) {
    try {
      const cookie = await browser.cookies.get(query);
      if (cookie?.value) return cookie.value;
    } catch {
      /* 某些 URL / 浏览器不支持，继续尝试下一个 */
    }
    // Firefox 支持 firstPartyDomain；Chrome 会忽略未知字段
    try {
      const cookie = await browser.cookies.get({
        ...query,
        firstPartyDomain: null,
      } as Parameters<typeof browser.cookies.get>[0]);
      if (cookie?.value) return cookie.value;
    } catch {
      /* ignore */
    }
  }

  // 兜底：读取当前所有 cookie 并按域名/名称匹配（覆盖容器 / 非默认 store）
  try {
    const all = await browser.cookies.getAll({ domain: "x.com" });
    const match = all.find((c) => c.name === name && c.value);
    if (match?.value) return match.value;
    const allTwitter = await browser.cookies.getAll({ domain: "twitter.com" });
    const matchTwitter = allTwitter.find((c) => c.name === name && c.value);
    if (matchTwitter?.value) return matchTwitter.value;
  } catch {
    /* ignore */
  }

  return null;
}

/**
 * 从 Twitter/X 域名提取必要的 cookies
 */
export async function extractTwitterCookies(): Promise<TwitterCookies | null> {
  try {
    const ct0 = await findCookie("ct0");
    if (!ct0) {
      console.error("[twitter-cookies] 未找到 ct0 cookie");
      return null;
    }

    const authToken = await findCookie("auth_token");
    if (!authToken) {
      console.error("[twitter-cookies] 未找到 auth_token cookie");
      return null;
    }

    return { ct0, authToken };
  } catch (error) {
    console.error("[twitter-cookies] Cookie 提取失败:", error);
    return null;
  }
}

/**
 * 验证 cookies 是否有效（通过测试 API 调用）
 */
export async function testTwitterCookies(
  cookies: TwitterCookies,
): Promise<boolean> {
  try {
    const response = await fetch(
      "https://x.com/i/api/1.1/account/verify_credentials.json",
      {
        headers: {
          authorization: `Bearer ${X_PUBLIC_BEARER}`,
          "x-csrf-token": cookies.ct0,
          cookie: `ct0=${cookies.ct0}; auth_token=${cookies.authToken}`,
        },
      },
    );

    return response.ok || response.status === 429; // 429 表示 cookies 有效但被限流
  } catch (error) {
    console.error("[twitter-cookies] Cookie 测试失败:", error);
    return false;
  }
}
