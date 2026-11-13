import { createSignal, onMount, Show } from "solid-js";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
} from "../../../src/components/ui/card";
import { Button } from "../../../src/components/ui/button";
import { CheckboxField } from "../../../src/components/form/CheckboxField";
import { InputField } from "../../../src/components/form/InputField";
import { StatusAlert } from "../../../src/components/form/StatusAlert";
import { getSettings, saveSettings } from "../../../src/db";
import { useI18n } from "../../../src/i18n";

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function HealthSettings() {
  const { t } = useI18n();
  const [enabled, setEnabled] = createSignal(false);
  const [interval, setInterval] = createSignal(24);
  const [concurrency, setConcurrency] = createSignal(5);
  const [timeoutSec, setTimeoutSec] = createSignal(8);
  const [status, setStatus] = createSignal<{
    message: string;
    type: "success" | "error" | "info";
  } | null>(null);
  const [checking, setChecking] = createSignal(false);
  const [stats, setStats] = createSignal<{
    alive: number;
    dead: number;
    unchecked: number;
    lastCheckAt?: number;
  } | null>(null);
  const [deadLinks, setDeadLinks] = createSignal<
    { id: string; url: string; title: string; linkStatus: number }[]
  >([]);
  const [showDeadList, setShowDeadList] = createSignal(false);
  const [deletingId, setDeletingId] = createSignal("");
  const [bulkConfirmOpen, setBulkConfirmOpen] = createSignal(false);

  /** 从死链列表移除已删除项，并同步统计 */
  const removeDeadLinks = (ids: string[]) => {
    const set = new Set(ids);
    const remaining = deadLinks().filter((l) => !set.has(l.id));
    setDeadLinks(remaining);
    setStats((prev) =>
      prev ? { ...prev, dead: Math.max(0, prev.dead - ids.length) } : prev,
    );
    if (remaining.length === 0) setShowDeadList(false);
  };

  /** 删除单条死链记录（含向量） */
  const handleDeleteDead = async (id: string) => {
    setDeletingId(id);
    try {
      // 走批量通道而非 DELETE_BOOKMARK：后者无条件调用
      // browser.bookmarks.remove，对 gh-/tw-/hi- 等外部来源必然抛异常
      // （虽被 catch 吞掉，但语义脆弱）。批量通道按前缀分流。
      const res = await browser.runtime.sendMessage({
        type: "DELETE_BOOKMARKS_BULK",
        ids: [id],
      });
      if (res.success) {
        removeDeadLinks([id]);
        setStatus({ message: t("options.health.deadDeleted"), type: "success" });
      } else {
        setStatus({
          message:
            t("options.health.deadDeleteFailed") +
            ": " +
            (res.error || t("common.unknownError")),
          type: "error",
        });
      }
    } catch (e) {
      setStatus({
        message: t("options.health.deadDeleteFailed") + ": " + formatErrorMessage(e),
        type: "error",
      });
    } finally {
      setDeletingId("");
    }
  };

  /** 批量清理全部死链 */
  const handleDeleteAllDead = async () => {
    const ids = deadLinks().map((l) => l.id);
    setBulkConfirmOpen(false);
    if (ids.length === 0) return;
    try {
      const res = await browser.runtime.sendMessage({
        type: "DELETE_BOOKMARKS_BULK",
        ids,
      });
      if (res.success) {
        removeDeadLinks(ids);
        setStatus({
          message: t("options.health.deadBulkDeleted", { count: res.removed }),
          type: "success",
        });
      } else {
        setStatus({
          message:
            t("options.health.deadDeleteFailed") +
            ": " +
            (res.error || t("common.unknownError")),
          type: "error",
        });
      }
    } catch (e) {
      setStatus({
        message: t("options.health.deadDeleteFailed") + ": " + formatErrorMessage(e),
        type: "error",
      });
    }
  };

  onMount(async () => {
    const settings = await getSettings();
    setEnabled(settings.linkCheckEnabled || false);
    setInterval(settings.linkCheckInterval || 24);
    setConcurrency(settings.linkCheckConcurrency || 5);
    setTimeoutSec(Math.round((settings.linkCheckTimeoutMs ?? 8000) / 1000));

    try {
      const response = await browser.runtime.sendMessage({
        type: "GET_LINK_STATS",
      });
      if (response.success) {
        setStats({
          alive: response.alive,
          dead: response.dead,
          unchecked: response.unchecked,
          lastCheckAt: response.lastCheckAt,
        });
      }
    } catch {}
  });

  const handleSave = async () => {
    try {
      const clampedInterval = Math.min(720, Math.max(1, Math.round(interval())));
      const clampedConcurrency = Math.min(20, Math.max(1, Math.round(concurrency())));
      const clampedTimeout = Math.min(60, Math.max(1, Math.round(timeoutSec())));
      await saveSettings({
        linkCheckEnabled: enabled(),
        linkCheckInterval: clampedInterval,
        linkCheckConcurrency: clampedConcurrency,
        linkCheckTimeoutMs: clampedTimeout * 1000,
      });
      // 保存后立即刷新后台定时任务
      browser.runtime
        .sendMessage({ type: "REFRESH_ALARMS" })
        .catch(() => {});
      setStatus({ message: t("options.health.saved"), type: "success" });
    } catch (e) {
      setStatus({ message: formatErrorMessage(e), type: "error" });
    }
  };

  const handleCheckNow = async () => {
    setChecking(true);
    setStatus(null);
    try {
      const response = await browser.runtime.sendMessage({
        type: "CHECK_LINKS",
      });
      if (response.success) {
        setStatus({
          message: t("options.health.checkSummary", {
            checked: response.checked,
            alive: response.alive,
            dead: response.dead,
          }),
          type: "success",
        });
        // 刷新统计
        const statsRes = await browser.runtime.sendMessage({
          type: "GET_LINK_STATS",
        });
        if (statsRes.success) {
          setStats({
            alive: statsRes.alive,
            dead: statsRes.dead,
            unchecked: statsRes.unchecked,
            lastCheckAt: statsRes.lastCheckAt,
          });
        }
        // 如果有死链，加载死链列表
        if (response.dead > 0) {
          const deadRes = await browser.runtime.sendMessage({
            type: "GET_DEAD_LINKS",
          });
          if (deadRes.success) {
            setDeadLinks(deadRes.deadLinks);
          }
        }
      } else {
        setStatus({
          message: response.error || t("common.unknownError"),
          type: "error",
        });
      }
    } catch (e) {
      setStatus({ message: formatErrorMessage(e), type: "error" });
    } finally {
      setChecking(false);
    }
  };

  const formatLastCheck = (ts?: number) => {
    if (!ts) return t("options.health.never");
    const date = new Date(ts);
    return date.toLocaleString();
  };

  return (
    <Card class="mb-6">
      <CardHeader>
        <CardTitle>{t("options.health.title")}</CardTitle>
      </CardHeader>
      <CardContent>
        <CheckboxField
          label={t("options.health.enableLabel")}
          checked={enabled()}
          onChange={(checked) => setEnabled(checked)}
          hint={t("options.health.enableHint")}
        />

        <div class="mt-3 grid grid-cols-1 gap-3">
          <InputField
            label={t("options.health.intervalLabel")}
            type="number"
            placeholder="24"
            value={String(interval())}
            onChange={(value) => {
              const v = parseInt(value, 10);
              if (!isNaN(v) && v >= 1 && v <= 720) setInterval(v);
            }}
            hint={t("options.health.intervalHint")}
          />
          <InputField
            label={t("options.health.concurrencyLabel")}
            type="number"
            placeholder="5"
            value={String(concurrency())}
            onChange={(value) => {
              const v = parseInt(value, 10);
              if (!isNaN(v) && v >= 1 && v <= 20) setConcurrency(v);
            }}
            hint={t("options.health.concurrencyHint")}
          />
          <InputField
            label={t("options.health.timeoutLabel")}
            type="number"
            placeholder="8"
            value={String(timeoutSec())}
            onChange={(value) => {
              const v = parseInt(value, 10);
              if (!isNaN(v) && v >= 1 && v <= 60) setTimeoutSec(v);
            }}
            hint={t("options.health.timeoutHint")}
          />
        </div>

        <div class="mt-4 flex items-center gap-3">
          <Button onClick={handleSave}>{t("common.save")}</Button>

          <Button
            variant="outline"
            onClick={handleCheckNow}
            disabled={checking()}
          >
            {checking() ? "..." : t("options.health.checkNow")}
          </Button>
        </div>

        <Show when={stats()}>
          <div class="mt-4 p-3 rounded-md bg-muted/30 text-sm space-y-1">
            <div>
              {t("options.health.alive")}: {stats()!.alive}
            </div>
            <div>
              {t("options.health.dead")}: {stats()!.dead}
            </div>
            <div>
              {t("options.health.unchecked")}: {stats()!.unchecked}
            </div>
            <div class="text-muted-foreground">
              {t("options.health.lastCheck")}:{" "}
              {formatLastCheck(stats()!.lastCheckAt)}
            </div>
          </div>
        </Show>

        <Show when={deadLinks().length > 0}>
          <div class="mt-4">
            <button
              type="button"
              class="text-sm text-blue-600 hover:text-blue-800"
              onClick={() => setShowDeadList(!showDeadList())}
            >
              {showDeadList() ? "▼" : "▶"} {t("options.health.title")} (
              {deadLinks().length})
            </button>
            <Show when={showDeadList()}>
              <div class="mt-2 flex items-center justify-end">
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => setBulkConfirmOpen(true)}
                >
                  {t("options.health.deadBulkDelete", {
                    count: deadLinks().length,
                  })}
                </Button>
              </div>
              <div class="mt-2 max-h-60 overflow-y-auto space-y-2">
                {deadLinks().map((link) => (
                  <div class="text-xs p-2 border rounded flex items-center gap-2">
                    <div class="flex-1 overflow-hidden">
                      <a
                        href={link.url}
                        target="_blank"
                        class="text-blue-600 hover:underline break-all"
                      >
                        {link.title || link.url}
                      </a>
                      <span class="text-muted-foreground ml-2">
                        HTTP {link.linkStatus}
                      </span>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={deletingId() === link.id}
                      onClick={() => handleDeleteDead(link.id)}
                      class="whitespace-nowrap"
                    >
                      {deletingId() === link.id ? "…" : t("common.delete")}
                    </Button>
                  </div>
                ))}
              </div>
            </Show>
          </div>
        </Show>

        <StatusAlert status={status()} />

        <Show when={bulkConfirmOpen()}>
          <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div class="bg-background border rounded-lg shadow-lg p-6 max-w-md w-full mx-4">
              <h3 class="text-lg font-semibold text-destructive mb-2">
                {t("options.health.deadBulkConfirmTitle", {
                  count: deadLinks().length,
                })}
              </h3>
              <p class="text-sm text-muted-foreground mb-4">
                {t("options.health.deadBulkConfirmHint")}
              </p>
              <div class="flex gap-2 justify-end">
                <Button variant="outline" onClick={() => setBulkConfirmOpen(false)}>
                  {t("common.cancel")}
                </Button>
                <Button variant="destructive" onClick={handleDeleteAllDead}>
                  {t("common.delete")}
                </Button>
              </div>
            </div>
          </div>
        </Show>
      </CardContent>
    </Card>
  );
}
