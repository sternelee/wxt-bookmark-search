import { createSignal, onMount, For, Show } from "solid-js";
import { Card, CardHeader, CardTitle, CardContent } from "../../../src/components/ui/card";
import { Badge } from "../../../src/components/ui/badge";
import { Button } from "../../../src/components/ui/button";
import { StatusAlert } from "../../../src/components/form/StatusAlert";
import { useI18n } from "../../../src/i18n";

interface FailedItem {
  id: string;
  url: string;
  title: string;
  error?: string;
  failureStage?: "extract" | "enrich" | "embed" | "write";
  source?: "github" | "twitter" | "bookmark" | "history";
}

const SOURCE_LABELS: Record<string, string> = {
  github: "GitHub",
  twitter: "Twitter/X",
  history: "History",
};

export default function FailedBookmarks() {
  const { t } = useI18n();

  /** 失败阶段标签（t() 仅接受字面量 key，故用 switch） */
  const stageLabel = (stage: NonNullable<FailedItem["failureStage"]>): string => {
    switch (stage) {
      case "extract":
        return t("options.failedBookmarks.stageExtract");
      case "enrich":
        return t("options.failedBookmarks.stageEnrich");
      case "embed":
        return t("options.failedBookmarks.stageEmbed");
      case "write":
        return t("options.failedBookmarks.stageWrite");
    }
  };
  const [failedItems, setFailedItems] = createSignal<FailedItem[]>([]);
  const [isVisible, setIsVisible] = createSignal(false);
  const [status, setStatus] = createSignal<{
    message: string;
    type: "success" | "error" | "info";
  } | null>(null);

  // 确认对话框（替代原生 confirm）
  const [confirmId, setConfirmId] = createSignal("");
  const [confirmTitle, setConfirmTitle] = createSignal("");
  const [confirmOpen, setConfirmOpen] = createSignal(false);

  const loadFailed = async () => {
    try {
      const response = await browser.runtime.sendMessage({
        type: "GET_FAILED_BOOKMARKS",
      }) as {
        success: boolean;
        failed: FailedItem[];
      };

      if (response.success && response.failed.length > 0) {
        setFailedItems(response.failed);
        setIsVisible(true);
      } else {
        setIsVisible(false);
      }
    } catch (error) {
      console.error("Failed to load failed bookmarks:", error);
      setIsVisible(true);
      setFailedItems([]);
      setStatus({
        message: t("common.unknownError"),
        type: "error",
      });
    }
  };

  onMount(() => {
    loadFailed().catch((err) =>
      console.error("Failed to load failed bookmarks:", err),
    );
  });

  const showConfirm = (item: FailedItem) => {
    setConfirmId(item.id);
    setConfirmTitle(item.title || item.url);
    setConfirmOpen(true);
  };

  // 二次验证：重新入队提取/索引（或重排 README 丰富化）
  const [retryingId, setRetryingId] = createSignal("");
  const handleRetry = async (item: FailedItem) => {
    setStatus(null);
    setRetryingId(item.id);
    try {
      const res = await browser.runtime.sendMessage({
        type: "RETRY_BOOKMARK",
        id: item.id,
      });

      if (res.success) {
        setFailedItems(failedItems().filter((i) => i.id !== item.id));
        if (failedItems().length === 0) {
          setIsVisible(false);
        }
        setStatus({
          message: t("options.failedBookmarks.retryQueued"),
          type: "success",
        });
      } else {
        setStatus({
          message: t("options.failedBookmarks.retryFailed") + ": " + (res.error || t("common.unknownError")),
          type: "error",
        });
      }
    } catch (error) {
      setStatus({
        message: t("options.failedBookmarks.retryFailed") + ": " + (error instanceof Error ? error.message : String(error)),
        type: "error",
      });
    } finally {
      setRetryingId("");
    }
  };

  const handleDeleteConfirm = async () => {
    const id = confirmId();
    setConfirmOpen(false);
    setStatus(null);

    try {
      const res = await browser.runtime.sendMessage({
        type: "DELETE_BOOKMARK",
        id,
      });

      if (res.success) {
        setFailedItems(failedItems().filter((item) => item.id !== id));
        if (failedItems().length <= 1) {
          setIsVisible(false);
        }
      } else {
        setStatus({
          message: t("options.failedBookmarks.deleteFailed") + ": " + (res.error || t("common.unknownError")),
          type: "error",
        });
      }
    } catch (error) {
      setStatus({
        message: t("options.failedBookmarks.deleteFailed") + ": " + (error instanceof Error ? error.message : String(error)),
        type: "error",
      });
    }
  };

  /** 批量清理：按失败阶段过滤后一次删除，避免逐条点 */
  const [bulkStage, setBulkStage] = createSignal<"" | NonNullable<FailedItem["failureStage"]>>("");
  const [bulkConfirmOpen, setBulkConfirmOpen] = createSignal(false);
  const [isBulkDeleting, setIsBulkDeleting] = createSignal(false);

  const bulkTargets = () => {
    const stage = bulkStage();
    return stage ? failedItems().filter((i) => i.failureStage === stage) : failedItems();
  };

  const handleBulkDelete = async () => {
    const ids = bulkTargets().map((i) => i.id);
    setBulkConfirmOpen(false);
    if (ids.length === 0) return;
    setIsBulkDeleting(true);
    setStatus(null);
    try {
      const res = await browser.runtime.sendMessage({
        type: "DELETE_BOOKMARKS_BULK",
        ids,
      });
      if (res.success) {
        const removedSet = new Set(ids);
        const remaining = failedItems().filter((i) => !removedSet.has(i.id));
        setFailedItems(remaining);
        if (remaining.length === 0) setIsVisible(false);
        setStatus({
          message: t("options.failedBookmarks.bulkDeleted", { count: res.removed }),
          type: "success",
        });
      } else {
        setStatus({
          message:
            t("options.failedBookmarks.deleteFailed") +
            ": " +
            (res.error || t("common.unknownError")),
          type: "error",
        });
      }
    } catch (error) {
      setStatus({
        message:
          t("options.failedBookmarks.deleteFailed") +
          ": " +
          (error instanceof Error ? error.message : String(error)),
        type: "error",
      });
    } finally {
      setIsBulkDeleting(false);
    }
  };

  return (
    <>
    <Show when={isVisible()}>
      <Card class="mb-6">
        <CardHeader>
          <CardTitle>{t("options.failedBookmarks.title")}</CardTitle>
        </CardHeader>
        <CardContent>
          <p class="text-xs text-muted-foreground mb-3">
            {t("options.failedBookmarks.description")}
          </p>

          <div class="flex items-center gap-2 flex-wrap mb-3">
            <select
              class="rounded-md border border-input bg-background px-2 py-1.5 text-xs"
              value={bulkStage()}
              onChange={(e) =>
                setBulkStage(
                  e.currentTarget.value as
                    | ""
                    | NonNullable<FailedItem["failureStage"]>,
                )
              }
            >
              <option value="">{t("options.failedBookmarks.bulkAll")}</option>
              <option value="extract">
                {t("options.failedBookmarks.stageExtract")}
              </option>
              <option value="enrich">
                {t("options.failedBookmarks.stageEnrich")}
              </option>
              <option value="embed">
                {t("options.failedBookmarks.stageEmbed")}
              </option>
              <option value="write">
                {t("options.failedBookmarks.stageWrite")}
              </option>
            </select>
            <Button
              variant="destructive"
              size="sm"
              disabled={bulkTargets().length === 0 || isBulkDeleting()}
              onClick={() => setBulkConfirmOpen(true)}
            >
              {isBulkDeleting()
                ? t("options.failedBookmarks.bulkDeleting")
                : t("options.failedBookmarks.bulkDelete", {
                    count: bulkTargets().length,
                  })}
            </Button>
          </div>

          <div class="max-h-96 overflow-y-auto border border-border rounded-lg">
            <For each={failedItems()}>
              {(item) => (
                <div class="flex items-center px-4 py-3.5 border-b border-border last:border-b-0 gap-3 hover:bg-muted transition-all">
                  <div class="flex-1 overflow-hidden">
                    <span class="block text-sm font-semibold truncate">
                      {item.title || t("options.failedBookmarks.noTitle")}
                    </span>
                    <a
                      href={item.url}
                      target="_blank"
                      class="block text-xs text-muted-foreground truncate hover:text-primary hover:underline"
                      title={t("options.failedBookmarks.visit")}
                    >
                      {item.url}
                    </a>
                    <div class="flex items-center gap-1.5 mt-1">
                      <Show when={item.failureStage}>
                        <Badge variant="error" class="text-[10px] px-1.5 py-0">
                          {stageLabel(item.failureStage!)}
                        </Badge>
                      </Show>
                      <Show when={item.source && SOURCE_LABELS[item.source!]}>
                        <Badge variant="outline" class="text-[10px] px-1.5 py-0">
                          {SOURCE_LABELS[item.source!]}
                        </Badge>
                      </Show>
                    </div>
                    <div class="text-[11px] text-destructive mt-0.5 opacity-80">
                      {t("options.failedBookmarks.errorLabel")}: {item.error || t("common.unknownError")}
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={retryingId() === item.id}
                    onClick={() => handleRetry(item)}
                    class="whitespace-nowrap"
                  >
                    {retryingId() === item.id ? "…" : t("options.failedBookmarks.retry")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => showConfirm(item)}
                    class="whitespace-nowrap"
                  >
                    {t("common.delete")}
                  </Button>
                </div>
              )}
            </For>
          </div>

          <StatusAlert status={status()} />
        </CardContent>
      </Card>
    </Show>

    {/* 确认对话框 */}
    <Show when={confirmOpen()}>
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
        <div class="bg-background border rounded-lg shadow-lg p-6 max-w-md w-full mx-4">
          <h3 class="text-lg font-semibold text-destructive mb-2">
            {t("options.failedBookmarks.deleteConfirm")}
          </h3>
          <p class="text-sm text-muted-foreground mb-4 break-all">{confirmTitle()}</p>
          <div class="flex gap-2 justify-end">
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="destructive" onClick={handleDeleteConfirm}>
              {t("common.delete")}
            </Button>
          </div>
        </div>
      </div>
    </Show>
    {/* 批量删除确认对话框 */}
    <Show when={bulkConfirmOpen()}>
      <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
        <div class="bg-background border rounded-lg shadow-lg p-6 max-w-md w-full mx-4">
          <h3 class="text-lg font-semibold text-destructive mb-2">
            {t("options.failedBookmarks.bulkConfirmTitle", {
              count: bulkTargets().length,
            })}
          </h3>
          <p class="text-sm text-muted-foreground mb-4">
            {t("options.failedBookmarks.bulkConfirmHint")}
          </p>
          <div class="flex gap-2 justify-end">
            <Button variant="outline" onClick={() => setBulkConfirmOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="destructive" onClick={handleBulkDelete}>
              {t("common.delete")}
            </Button>
          </div>
        </div>
      </div>
    </Show>
    </>
  );
}
