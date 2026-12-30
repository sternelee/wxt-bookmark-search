/**
 * Cross-browser bookmark root mapping helpers.
 *
 * Chrome and Firefox expose different root ids/titles for their built-in top-level
 * bookmark containers. We normalize them to semantic roles so Gist restore can map:
 * - Chrome "Bookmarks bar" <-> Firefox "Bookmarks Toolbar"
 * - Chrome "Other bookmarks" <-> Firefox "Unfiled/Other Bookmarks"
 * - Firefox "Bookmarks Menu" -> Chrome fallback "Other bookmarks"
 */
export type BookmarkRootRole = "toolbar" | "other" | "menu" | "mobile";

export interface BookmarkRootCandidate {
  id?: string;
  title?: string;
  url?: string;
}

const TOOLBAR_ROOT_LABELS = [
  "bookmarksbar",
  "bookmarkbar",
  "bookmarkstoolbar",
  "toolbar",
  "书签栏",
  "书签工具栏",
  "ブックマークバー",
  "ブックマークツールバー",
  "북마크바",
  "북마크도구모음",
];

const OTHER_ROOT_LABELS = [
  "otherbookmarks",
  "unfiledbookmarks",
  "其他书签",
  "その他のブックマーク",
  "기타북마크",
];

const MENU_ROOT_LABELS = [
  "bookmarksmenu",
  "bookmarkmenu",
  "书签菜单",
  "ブックマークメニュー",
  "북마크메뉴",
];

const MOBILE_ROOT_LABELS = [
  "mobilebookmarks",
  "移动设备书签",
  "モバイルのブックマーク",
  "모바일북마크",
];

function normalizeBookmarkRootLabel(value: string): string {
  return value.toLowerCase().replace(/[\s_\-()（）]/g, "");
}

/** 路径中表示浏览器内置根的角色 token 前缀 */
export const ROOT_ROLE_TOKEN_PREFIX = "@";

/** 把根角色转成稳定 token（Chrome/Firefox 同义根得到同一个 token） */
export function rootRoleToken(role: BookmarkRootRole): string {
  return `${ROOT_ROLE_TOKEN_PREFIX}${role}`;
}

/** Infer the semantic role of a browser bookmark root from its id or localized title. */
export function detectBookmarkRootRole(
  input: BookmarkRootCandidate | string,
): BookmarkRootRole | undefined {
  const id = typeof input === "string" ? "" : (input.id || "").toLowerCase();
  const title = normalizeBookmarkRootLabel(
    typeof input === "string" ? input : input.title || "",
  );

  if (id.includes("toolbar")) return "toolbar";
  if (id.includes("unfiled")) return "other";
  if (id.includes("menu")) return "menu";
  if (id.includes("mobile")) return "mobile";

  if (TOOLBAR_ROOT_LABELS.includes(title)) return "toolbar";
  if (OTHER_ROOT_LABELS.includes(title)) return "other";
  if (MENU_ROOT_LABELS.includes(title)) return "menu";
  if (MOBILE_ROOT_LABELS.includes(title)) return "mobile";

  return undefined;
}

/** Parse an `@toolbar`-style token produced by normalizeBookmarkFolderPath. */
export function parseRootRoleToken(
  segment: string,
): BookmarkRootRole | undefined {
  if (!segment.startsWith(ROOT_ROLE_TOKEN_PREFIX)) return undefined;
  const role = segment.slice(ROOT_ROLE_TOKEN_PREFIX.length);
  return role === "toolbar" || role === "other" || role === "menu" || role === "mobile"
    ? role
    : undefined;
}

/** Pick the best writable default root for a target browser. */
export function getPreferredBookmarkRoot<T extends BookmarkRootCandidate>(
  rootChildren: T[],
  preferredRoles: BookmarkRootRole[] = ["toolbar", "other", "menu", "mobile"],
): T | undefined {
  for (const role of preferredRoles) {
    const match = rootChildren.find(
      (item) => !item.url && detectBookmarkRootRole(item) === role,
    );
    if (match) {
      return match;
    }
  }

  return rootChildren.find((item) => !item.url);
}

/**
 * Resolve a serialized root label from Gist into the closest native root in the
 * current browser.
 *
 * Special case: Firefox "Bookmarks Menu" has no Chrome-native counterpart, so we
 * intentionally fall back to Chrome's "Other bookmarks" root.
 */
export function resolveBookmarkRootFolder<T extends BookmarkRootCandidate>(
  rootChildren: T[],
  rootLabel: string,
): T | undefined {
  const targetRole =
    parseRootRoleToken(rootLabel) ?? detectBookmarkRootRole(rootLabel);
  if (targetRole) {
    const directMatch = rootChildren.find(
      (item) => !item.url && detectBookmarkRootRole(item) === targetRole,
    );
    if (directMatch) {
      return directMatch;
    }

    if (targetRole === "menu") {
      const otherMatch = rootChildren.find(
        (item) => !item.url && detectBookmarkRootRole(item) === "other",
      );
      if (otherMatch) {
        return otherMatch;
      }
    }
  }

  return rootChildren.find((item) => !item.url && item.title === rootLabel);
}

/**
 * 规范化书签文件夹路径，用于跨浏览器稳定的 key / 墓碑匹配：
 * - 首段若是浏览器内置根（"书签栏" / "Bookmarks Toolbar" / "Other bookmarks" …）
 *   → 替换为角色 token（"@toolbar" / "@other" …）
 * - 其余段原样保留（用户自定义文件夹名不做大小写归一）
 *
 * 这样 Chrome 与 Firefox 的同一书签会生成相同的 key，避免跨浏览器同步重复。
 */
export function normalizeBookmarkFolderPath(folderPath: string[]): string[] {
  const segments = folderPath.filter(Boolean);
  if (segments.length === 0) return segments;
  const role = detectBookmarkRootRole(segments[0]);
  if (role) {
    return [rootRoleToken(role), ...segments.slice(1)];
  }
  return segments;
}
