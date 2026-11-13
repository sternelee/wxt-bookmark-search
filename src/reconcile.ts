/**
 * 外部数据源反向对账 —— 清理"源端已不存在，本地仍留着"的记录。
 *
 * 背景：GitHub Stars / Twitter 书签 / 浏览器历史都是**增量写入**同步：
 * 只 upsert 拉到的条目，从不反向检查源端删掉了什么。用户取消 star、
 * 取消收藏推文、清理历史后，本地记录与向量会永久残留，继续出现在
 * 搜索结果和 source 过滤里。
 *
 * 本模块只做纯逻辑判定（不碰 browser.*、不碰 DB），由 indexer 注入
 * 实际的删除动作，保持 src/ 的分层约束。
 */

/** 一条待清理的孤儿记录 */
export interface OrphanRecord {
  id: string;
  url: string;
  title: string;
}

/** 对账结果 */
export interface ReconcileResult {
  /** 源端仍存在、本地也有的记录数 */
  kept: number;
  /** 源端已不存在、本地残留的记录（已删除） */
  removed: OrphanRecord[];
  /** 因安全阈值未执行删除时的说明 */
  skippedReason?: string;
}

/**
 * 安全阈值：单次对账最多清理的比例。
 *
 * 反向对账是破坏性操作，一旦上游 API 返回不完整（分页提前结束、
 * 限流返回空页、token 权限降级），"差集"会把大量正常记录误判为孤儿。
 * 超过该比例时拒绝执行，要求用户显式确认，避免一次 API 抖动清空索引。
 */
export const MAX_RECONCILE_DELETE_RATIO = 0.5;

/**
 * 计算孤儿记录：本地有、源端没有。
 *
 * @param localRecords 本地该来源的全部记录
 * @param sourceUrls   源端本次拉取到的全部 URL
 */
export function findOrphanRecords(
  localRecords: OrphanRecord[],
  sourceUrls: Iterable<string>,
): OrphanRecord[] {
  const alive = new Set(sourceUrls);
  return localRecords.filter((record) => !alive.has(record.url));
}

/**
 * 判断一次对账是否可以安全执行删除。
 *
 * 空源端是明确的危险信号：拉取失败与"用户清空了所有 star"在数据上
 * 无法区分，因此源端为空时一律拒绝自动删除。
 */
export function canSafelyReconcile(
  localCount: number,
  sourceCount: number,
  orphanCount: number,
): { ok: boolean; reason?: string } {
  if (localCount === 0) return { ok: true };
  if (sourceCount === 0) {
    return {
      ok: false,
      reason:
        "源端返回 0 条记录，无法区分「拉取失败」与「用户已全部取消」，已跳过删除",
    };
  }
  const ratio = orphanCount / localCount;
  if (ratio > MAX_RECONCILE_DELETE_RATIO) {
    return {
      ok: false,
      reason: `待清理 ${orphanCount}/${localCount} 条（${Math.round(
        ratio * 100,
      )}%），超过 ${Math.round(
        MAX_RECONCILE_DELETE_RATIO * 100,
      )}% 安全阈值，已跳过删除；请确认后重试`,
    };
  }
  return { ok: true };
}
