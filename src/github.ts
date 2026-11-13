import { Octokit } from "octokit";

/**
 * GitHub API 交互封装 - 使用 Octokit
 */

export interface GithubRepo {
  id: number;
  name: string;
  full_name: string;
  description: string | null;
  html_url: string;
  language: string | null;
}

/** 拉取结果 + 完整性标志：对账必须知道列表是否被截断 */
export interface StarredReposResult {
  repos: GithubRepo[];
  /** false 表示因超时/条数上限/提前退出而中断，列表不完整，不可用于反向对账 */
  complete: boolean;
  /** 中断原因，用于日志与 UI 提示 */
  truncatedReason?: string;
}

/**
 * 完整拉取所有加星仓库，并显式报告列表是否完整。
 *
 * 与 fetchAllStarredRepos 的区别：不提供 early-exit 钩子，并返回 complete
 * 标志。反向对账把"源端没有"当作"用户已取消"，一旦列表被截断，截断点之后
 * 的仓库会被全部误判为孤儿 —— 因此调用方必须检查 complete 才能删除。
 */
export async function fetchAllStarredReposComplete(
  token: string,
  options?: {
    timeoutMs?: number;
    /** 条数上限；达到上限即视为不完整 */
    maxRepos?: number;
    onProgress?: (totalCount: number) => void;
    /** 中止信号：用户点"停止"时应在页边界收尾，而不是继续拉完 */
    signal?: AbortSignal;
  },
): Promise<StarredReposResult> {
  const timeoutMs = options?.timeoutMs ?? 5 * 60 * 1000;
  const maxRepos = options?.maxRepos ?? 5000;
  const octokit = new Octokit({ auth: token });
  const allRepos: GithubRepo[] = [];
  const deadline = Date.now() + timeoutMs;
  let truncatedReason: string | undefined;

  try {
    const iterator = octokit.paginate.iterator("GET /user/starred", {
      per_page: 100,
    });

    for await (const { data: repos } of iterator) {
      // 用户中止：立即收尾。不设 truncatedReason —— 中止不是"列表不完整"
      // 的语义错误，调用方会用 signal.aborted 单独判断
      if (options?.signal?.aborted) break;

      if (Date.now() > deadline) {
        truncatedReason = `拉取超时（${Math.round(timeoutMs / 1000)} 秒）`;
        break;
      }

      const mappedRepos: GithubRepo[] = (repos as any[]).map((repo) => ({
        id: repo.id,
        name: repo.name,
        full_name: repo.full_name,
        description: repo.description,
        html_url: repo.html_url,
        language: repo.language,
      }));

      allRepos.push(...mappedRepos);
      options?.onProgress?.(allRepos.length);

      if (allRepos.length >= maxRepos) {
        truncatedReason = `达到 ${maxRepos} 条上限`;
        break;
      }
    }
  } catch (error) {
    console.error("[FlowSearch] Octokit fetch error:", error);
    throw error;
  }

  return {
    repos: allRepos,
    complete: truncatedReason === undefined,
    truncatedReason,
  };
}

/** 获取所有加星仓库 - 支持流式分页回调，含超时保护 */
export async function fetchAllStarredRepos(
  token: string,
  onPage?: (repos: GithubRepo[]) => Promise<void>,
  onProgress?: (totalCount: number) => void,
  shouldStopPagination?: (repos: GithubRepo[]) => Promise<boolean>,
  timeoutMs = 5 * 60 * 1000, // 默认 5 分钟超时
): Promise<GithubRepo[]> {
  const octokit = new Octokit({ auth: token });
  const allRepos: GithubRepo[] = [];
  const deadline = Date.now() + timeoutMs;

  try {
    const iterator = octokit.paginate.iterator("GET /user/starred", {
      per_page: 100,
    });

    for await (const { data: repos } of iterator) {
      if (Date.now() > deadline) {
        console.warn(
          "[FlowSearch] fetchAllStarredRepos: timeout reached, stopping pagination",
        );
        break;
      }

      const mappedRepos: GithubRepo[] = (repos as any[]).map((repo) => ({
        id: repo.id,
        name: repo.name,
        full_name: repo.full_name,
        description: repo.description,
        html_url: repo.html_url,
        language: repo.language,
      }));

      allRepos.push(...mappedRepos);

      // 先检查是否满足 early-exit 条件（基于当前 DB 状态），再处理页面
      // 避免 onPage 插入记录后 shouldStopPagination 误判为全部已索引
      if (shouldStopPagination) {
        const shouldStop = await shouldStopPagination(mappedRepos);
        if (shouldStop) {
          console.log("[FlowSearch] Stopping pagination early (all indexed)");
          break;
        }
      }

      if (onPage) {
        await onPage(mappedRepos);
      }

      if (onProgress) onProgress(allRepos.length);

      if (allRepos.length >= 5000) break;
    }

    return allRepos;
  } catch (error) {
    console.error("[FlowSearch] Octokit fetch error:", error);
    throw error;
  }
}

/** 获取仓库 README 内容 */
export async function fetchRepoReadme(
  token: string,
  owner: string,
  repo: number | string,
): Promise<string | null> {
  const octokit = new Octokit({ auth: token });
  try {
    // 获取 README，Octokit 会自动处理 base64 解码 (通过 mediaType)
    const { data } = await octokit.rest.repos.getReadme({
      owner,
      repo: String(repo),
      mediaType: {
        format: "raw", // 直接获取原始文本
      },
    });

    return data as unknown as string;
  } catch (error) {
    console.warn(
      `[FlowSearch] Failed to fetch README for ${owner}/${repo}:`,
      error,
    );
    return null;
  }
}
