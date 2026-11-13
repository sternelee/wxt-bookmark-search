import { createSignal, Show } from "solid-js";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
} from "../../../src/components/ui/card";
import { InputField } from "../../../src/components/form/InputField";
import { CheckboxField } from "../../../src/components/form/CheckboxField";
import { Button } from "../../../src/components/ui/button";
import { StatusAlert } from "../../../src/components/form/StatusAlert";
import { getSettings, saveSettings } from "../../../src/db";
import { useI18n } from "../../../src/i18n";

export default function GitHubSettings() {
  const { t } = useI18n();
  const [githubToken, setGithubToken] = createSignal("");
  const [autoSync, setAutoSync] = createSignal(false);
  const [interval, setInterval] = createSignal(24);
  const [lastSync, setLastSync] = createSignal<string | null>(null);
  const [status, setStatus] = createSignal<{
    message: string;
    type: "success" | "error" | "info";
  } | null>(null);
  const [isSyncing, setIsSyncing] = createSignal(false);
  const [isStopping, setIsStopping] = createSignal(false);
  const [isReconciling, setIsReconciling] = createSignal(false);
  const [reconcileResult, setReconcileResult] = createSignal<{
    total: number;
    kept: number;
    removed: { id: string; url: string; title: string }[];
    skippedReason?: string;
  } | null>(null);

  // 初始化
  getSettings().then((settings) => {
    setGithubToken(settings.githubToken || "");
    setAutoSync(settings.githubSyncEnabled || false);
    setInterval(settings.githubSyncInterval ?? 24);
    if (settings.lastGithubSync) {
      setLastSync(new Date(settings.lastGithubSync).toLocaleString());
    }
  });

  const handleSave = async () => {
    try {
      const clampedInterval = Math.min(720, Math.max(1, Math.round(interval())));
      await saveSettings({
        githubToken: githubToken(),
        githubSyncEnabled: autoSync() && !!githubToken().trim(),
        githubSyncInterval: clampedInterval,
      });
      // 保存后立即刷新后台定时任务
      browser.runtime
        .sendMessage({ type: "REFRESH_ALARMS" })
        .catch(() => {});
      setStatus({ message: t("options.github.saved"), type: "success" });
    } catch (error) {
      setStatus({ message: `${t("common.saveFailed")}: ${error}`, type: "error" });
    }
  };

  const handleSync = async () => {
    const settings = await getSettings();
    if (!settings.githubToken) {
      setStatus({ message: t("options.github.tokenRequired"), type: "error" });
      return;
    }

    setIsSyncing(true);
    setStatus({ message: t("options.github.syncingStars"), type: "info" });

    try {
      const result = await browser.runtime.sendMessage({
        type: "SYNC_GITHUB_STARS",
      });

      if (result.stopped) {
        setStatus({ message: t("common.syncStopped"), type: "info" });
      } else if (result.success) {
        setStatus({
          message: t("options.github.syncSuccess", { total: result.total }),
          type: "success",
        });
        setLastSync(new Date().toLocaleString());
      } else {
        setStatus({ message: `${t("common.syncFailed")}: ${result.error}`, type: "error" });
      }
    } catch (error) {
      setStatus({
        message: `${t("common.communicationError")}: ${error}`,
        type: "error",
      });
    } finally {
      setIsSyncing(false);
      // 同步已结束（含被用户停止）：复位停止态，避免下次运行时「停止」按钮仍处于禁用态
      setIsStopping(false);
    }
  };

  /** 请求后台停止正在进行的 GitHub Stars 同步 */
  const handleStop = () => {
    setIsStopping(true);
    // 复位交给 handleSync 的 finally：停止态应持续到同步真正结束
    browser.runtime
      .sendMessage({ type: "STOP_SOURCE_SYNC", source: "github" })
      .catch(() => {});
  };

  /**
   * 对账第一步：只预览不删除。
   * 反向对账是破坏性操作，必须先让用户看到将要清理哪些记录再确认。
   */
  const handleReconcilePreview = async () => {
    const settings = await getSettings();
    if (!settings.githubToken) {
      setStatus({ message: t("options.github.tokenRequired"), type: "error" });
      return;
    }
    setIsReconciling(true);
    setReconcileResult(null);
    setStatus({ message: t("options.github.reconcileScanning"), type: "info" });
    try {
      const result = await browser.runtime.sendMessage({
        type: "RECONCILE_GITHUB_STARS",
        dryRun: true,
      });
      if (!result.success) {
        setStatus({
          message: `${t("options.github.reconcileFailed")}: ${result.error}`,
          type: "error",
        });
        return;
      }
      setReconcileResult(result);
      if (result.skippedReason) {
        setStatus({ message: result.skippedReason, type: "info" });
      } else if (result.removed.length === 0) {
        setStatus({ message: t("options.github.reconcileClean"), type: "success" });
      } else {
        setStatus({
          message: t("options.github.reconcileFound", {
            count: result.removed.length,
          }),
          type: "info",
        });
      }
    } catch (error) {
      setStatus({
        message: `${t("common.communicationError")}: ${error}`,
        type: "error",
      });
    } finally {
      setIsReconciling(false);
    }
  };

  /** 对账第二步：确认后真正删除 */
  const handleReconcileApply = async () => {
    const preview = reconcileResult();
    if (!preview || preview.removed.length === 0) return;
    setIsReconciling(true);
    setStatus({ message: t("options.github.reconcileDeleting"), type: "info" });
    try {
      const result = await browser.runtime.sendMessage({
        type: "RECONCILE_GITHUB_STARS",
        dryRun: false,
      });
      if (!result.success) {
        setStatus({
          message: `${t("options.github.reconcileFailed")}: ${result.error}`,
          type: "error",
        });
        return;
      }
      if (result.skippedReason) {
        setStatus({ message: result.skippedReason, type: "error" });
        return;
      }
      // 确认到执行之间会重新拉取一次 star 列表，结果可能已变。
      // 若实际删除数与用户确认的不一致，必须明说，不能让用户以为删的就是看到的。
      const confirmed = preview.removed.length;
      const actual = result.removed.length;
      if (actual !== confirmed) {
        setStatus({
          message: t("options.github.reconcileCountChanged", {
            confirmed,
            actual,
          }),
          type: "info",
        });
      } else {
        setStatus({
          message: t("options.github.reconcileDone", { count: actual }),
          type: "success",
        });
      }
      setReconcileResult(null);
    } catch (error) {
      setStatus({
        message: `${t("common.communicationError")}: ${error}`,
        type: "error",
      });
    } finally {
      setIsReconciling(false);
    }
  };

  return (
    <Card class="mb-6">
      <CardHeader>
        <CardTitle>{t("options.github.title")}</CardTitle>
      </CardHeader>
      <CardContent>
        <InputField
          label="GitHub Personal Access Token (PAT)"
          type="password"
          placeholder="ghp_..."
          value={githubToken()}
          onChange={(value) => setGithubToken(value)}
          hint={t("options.github.tokenHint")}
        />

        <CheckboxField
          label={t("options.github.autoSyncLabel")}
          checked={autoSync()}
          onChange={(checked) => setAutoSync(checked)}
          hint={t("options.github.autoSyncHint")}
          class="mt-4"
        />

        <div class="mt-3">
          <InputField
            label={t("options.github.intervalLabel")}
            type="number"
            placeholder="24"
            value={String(interval())}
            onChange={(value) => {
              const v = parseInt(value, 10);
              if (!isNaN(v) && v >= 1 && v <= 720) setInterval(v);
            }}
            hint={t("options.github.intervalHint")}
          />
        </div>

        <div class="flex gap-3 flex-wrap mt-4">
          <Button onClick={handleSave}>
            {t("options.github.saveSettings")}
          </Button>
          <Button variant="outline" onClick={handleSync} disabled={isSyncing()}>
            {isSyncing()
              ? t("options.github.syncingStars")
              : t("options.github.syncStars")}
          </Button>
          <Button
            variant="outline"
            onClick={handleStop}
            disabled={!isSyncing() || isStopping()}
          >
            {isStopping() ? t("common.stopping") : t("common.stop")}
          </Button>
        </div>

        <StatusAlert status={status()} />

        <div class="mt-5 rounded-md border border-border p-3">
          <p class="text-sm font-medium mb-1">
            {t("options.github.reconcileTitle")}
          </p>
          <p class="text-xs text-muted-foreground mb-3">
            {t("options.github.reconcileHint")}
          </p>
          <div class="flex gap-3 flex-wrap">
            <Button
              variant="outline"
              onClick={handleReconcilePreview}
              disabled={isReconciling() || isSyncing()}
            >
              {isReconciling()
                ? t("options.github.reconcileScanning")
                : t("options.github.reconcileScan")}
            </Button>
            <Show when={(reconcileResult()?.removed.length ?? 0) > 0}>
              <Button
                variant="destructive"
                onClick={handleReconcileApply}
                disabled={isReconciling()}
              >
                {t("options.github.reconcileApply", {
                  count: reconcileResult()!.removed.length,
                })}
              </Button>
            </Show>
          </div>

          <Show when={(reconcileResult()?.removed.length ?? 0) > 0}>
            <div class="mt-3 max-h-60 overflow-y-auto space-y-1">
              {reconcileResult()!.removed.map((item) => (
                <div class="text-xs p-2 border rounded flex items-start gap-2">
                  <a
                    href={item.url}
                    target="_blank"
                    class="text-blue-600 hover:underline break-all"
                  >
                    {item.title || item.url}
                  </a>
                </div>
              ))}
            </div>
          </Show>
        </div>

        {lastSync() && (
          <p class="text-xs text-muted-foreground mt-3">
            {t("common.lastSync")}: {lastSync()}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
