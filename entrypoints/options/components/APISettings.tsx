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
import { testApiKey } from "../../../src/embedding";
import { testLlmModel } from "../../../src/llm";
import { isEmbedConfigChanged, resolveEmbedConfig } from "../../../src/service-config";
import { getKnownRemoteVectorDim } from "../../../src/embedding-space";
import type { ReaderBackend } from "../../../src/types";
import { normalizeReaderBackend } from "../../../src/types";
import type { EmbedContentMode } from "../../../src/types";
import { normalizeEmbedContentMode } from "../../../src/types";
import type { I18nKey } from "../../../src/i18n";
import { useI18n } from "../../../src/i18n";

/** readerBackend 选项表：新增后端只需改这一处 + i18n 键 */
const READER_BACKEND_OPTIONS: ReadonlyArray<{
  value: ReaderBackend;
  labelKey: I18nKey;
}> = [
  { value: "wasm", labelKey: "options.api.readerBackendWasm" },
  { value: "jina", labelKey: "options.api.readerBackendJina" },
];

export default function APISettings() {
  const { t } = useI18n();
  const [apiKey, setApiKey] = createSignal("");
  const [baseURL, setBaseURL] = createSignal("");
  const [embeddingModel, setEmbeddingModel] = createSignal("");
  const [llmModel, setLLMModel] = createSignal("");
  const [enableLLMEnrichment, setEnableLLMEnrichment] = createSignal(true);
  const [aiProvider, setAIProvider] = createSignal<"remote" | "disabled">("remote");
  const [embedBackend, setEmbedBackend] = createSignal<"local" | "remote">("remote");
  const [embedContentMode, setEmbedContentMode] =
    createSignal<EmbedContentMode>("summary");
  const [readerBackend, setReaderBackend] = createSignal<ReaderBackend>("wasm");
  const [localEngineInfo, setLocalEngineInfo] = createSignal("");
  const [embeddingTested, setEmbeddingTested] = createSignal(false);
  const [showAdvanced, setShowAdvanced] = createSignal(false);
  // Per-service override: LLM / Embedding 可指向不同服务。默认收起隐藏。
  const [showPerService, setShowPerService] = createSignal(false);
  const [embedApiKey, setEmbedApiKey] = createSignal("");
  const [embedBaseURL, setEmbedBaseURL] = createSignal("");
  const [llmApiKey, setLLMApiKey] = createSignal("");
  const [llmBaseURL, setLLMBaseURL] = createSignal("");
  const [status, setStatus] = createSignal<{
    message: string;
    type: "success" | "error" | "info";
  } | null>(null);
  const [isSaving, setIsSaving] = createSignal(false);
  const [isTesting, setIsTesting] = createSignal(false);

  // 初始化
  getSettings().then((settings) => {
    setApiKey(settings.openaiApiKey || "");
    setBaseURL(settings.baseURL || "https://api.siliconflow.cn/v1");
    setEmbeddingModel(settings.embeddingModel || "");
    setLLMModel(settings.llmModel || "");
    setEnableLLMEnrichment(settings.enableLLMEnrichment ?? true);
    // 兼容旧设置中的 "chrome"，降级为 "remote"
    const provider = settings.aiProvider;
    setAIProvider(
      provider === "disabled" ? "disabled" : "remote",
    );
    setEmbedBackend(settings.embedBackend === "local" ? "local" : "remote");
    setEmbedContentMode(normalizeEmbedContentMode(settings.embedContentMode));
    setReaderBackend(normalizeReaderBackend(settings.readerBackend));
    // Per-service override 初始化
    setEmbedApiKey(settings.embedApiKey || "");
    setEmbedBaseURL(settings.embedBaseURL || "");
    setLLMApiKey(settings.llmApiKey || "");
    setLLMBaseURL(settings.llmBaseURL || "");
  });

  const handleSave = async () => {
    // 本地 embedding 无需 Key；远程 embedding 可用 per-service Key 覆盖共享 Key
    const embedUsable =
      embedBackend() === "local" || !!(embedApiKey() || apiKey()).trim();
    if (!embedUsable) {
      setStatus({ message: t("options.api.apiKeyRequired"), type: "error" });
      return;
    }

    setIsSaving(true);
    try {
      const currentSettings = await getSettings();
      const nextBaseURL = (baseURL() || "").trim().replace(/\/+$/, "");
      const nextEmbeddingModel = (embeddingModel() || "").trim();
      const nextEmbedBaseURL = (embedBaseURL() || "").trim().replace(/\/+$/, "");
      const nextLLMBaseURL = (llmBaseURL() || "").trim().replace(/\/+$/, "");
      const nextEmbedApiKey = (embedApiKey() || "").trim();
      const nextOpenaiApiKey = (apiKey() || "").trim();
      const nextCfg = resolveEmbedConfig({
        ...currentSettings,
        baseURL: nextBaseURL || undefined,
        embedBaseURL: nextEmbedBaseURL || undefined,
        embeddingModel: nextEmbeddingModel || undefined,
        embedBackend: embedBackend(),
        embedApiKey: nextEmbedApiKey || undefined,
        openaiApiKey: nextOpenaiApiKey,
      });
      const currentCfg = resolveEmbedConfig(currentSettings);
      // 自定义模型换 Key 后可能才探测成功维度：即使模型/地址未变也重走一次守卫
      const unknownRemoteKeyChanged =
        nextCfg.backend === "remote" &&
        currentCfg.apiKey !== nextCfg.apiKey &&
        getKnownRemoteVectorDim(nextCfg.model) === undefined;
      const shouldReindexEmbeddings =
        isEmbedConfigChanged(currentSettings, {
          baseURL: nextBaseURL || undefined,
          embedBaseURL: nextEmbedBaseURL || undefined,
          embeddingModel: nextEmbeddingModel || undefined,
          embedBackend: embedBackend(),
          embedContentMode: embedContentMode(),
        }) || unknownRemoteKeyChanged;

      await saveSettings({
        openaiApiKey: apiKey(),
        baseURL: baseURL() || undefined,
        embeddingModel: embeddingModel() || undefined,
        embedBackend: embedBackend(),
        embedContentMode: embedContentMode(),
        readerBackend: readerBackend(),
        llmModel: llmModel() || undefined,
        enableLLMEnrichment: enableLLMEnrichment(),
        aiProvider: aiProvider(),
        embedApiKey: embedApiKey() || undefined,
        embedBaseURL: embedBaseURL() || undefined,
        llmApiKey: llmApiKey() || undefined,
        llmBaseURL: llmBaseURL() || undefined,
      });

      if (shouldReindexEmbeddings) {
        const response = await browser.runtime.sendMessage({
          type: "REINDEX_STORED_EMBEDDINGS",
        });
        if (!response?.success) {
          throw new Error(
            response?.error || t("options.api.reindexFailedGeneric"),
          );
        }
        setStatus({
          message:
            response.queued > 0
              ? t("options.api.savedAndReindexing", {
                  count: response.queued,
                })
              : t("options.api.saved"),
          type: "success",
        });
      } else {
        setStatus({ message: t("options.api.saved"), type: "success" });
      }
    } catch (error) {
      setStatus({ message: `${t("common.saveFailed")}: ${error}`, type: "error" });
    } finally {
      setIsSaving(false);
    }
  };

  const handleTest = async () => {
    setIsTesting(true);
    try {
      if (embedBackend() !== "local" && !(embedApiKey() || apiKey()).trim()) {
        setStatus({ message: t("options.api.apiKeyRequired"), type: "error" });
        return;
      }

      // Per-service override 生效判断：apiKey 或 baseURL 任一不同
      const embedHasOverride = !!embedApiKey().trim() || !!embedBaseURL().trim();
      const llmHasOverride = !!llmApiKey().trim() || !!llmBaseURL().trim();
      const separateServices = embedHasOverride || llmHasOverride;

      // Embedding 测试（始终跑，embedding 必需要）
      const embedKey = (embedApiKey() || apiKey()).trim();
      const embedBase = (embedBaseURL() || baseURL()).trim();
      const embedP = testApiKey(
        embedKey,
        embeddingModel() || undefined,
        embedBase,
        embedBackend(),
      ).then(
        async (v) => {
          if (embedBackend() === "local") {
            try {
              const { getLocalEngineInfo } = await import(
                "../../../src/embedding-local"
              );
              setLocalEngineInfo(getLocalEngineInfo());
            } catch {
              /* engineInfo 不可用时忽略 */
            }
          }
          return { ok: true as const, value: v as true };
        },
        (err) => ({
          ok: false as const,
          message: err instanceof Error ? err.message : String(err),
        }),
      );

      // LLM 测试（按原条件跑）
      const llmP =
        enableLLMEnrichment() && aiProvider() === "remote"
          ? testLlmModel(
              (llmApiKey() || apiKey()).trim(),
              llmModel() || undefined,
              (llmBaseURL() || baseURL()).trim(),
            ).then(
              () => ({ ok: true as const }),
              (err) => ({
                ok: false as const,
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          : Promise.resolve({ ok: true as const, skipped: true as const });

      const [embedResult, llmResult] = await Promise.all([embedP, llmP]);

      // 组装结果消息：服务分开时逐项报告，合并时只显示一个汇总
      if (!separateServices) {
        if (!embedResult.ok) {
          setStatus({ message: embedResult.message, type: "error" });
        } else if (!llmResult.ok && !(llmResult as { skipped?: boolean }).skipped) {
          setStatus({ message: llmResult.message, type: "error" });
        } else {
          setStatus({
            message:
              embedBackend() === "local"
                ? t("options.api.localTestSuccess")
                : t("options.api.testSuccess"),
            type: "success",
          });
        }
        return;
      }

      // separateServices 模式：逐项报告
      const embedLabel = t("options.api.testServiceEmbed");
      const llmLabel = t("options.api.testServiceLLM");
      const lines: { label: string; ok: boolean; message?: string }[] = [];
      lines.push({
        label: embedLabel,
        ok: embedResult.ok,
        message: embedResult.ok ? undefined : embedResult.message,
      });
      if (!("skipped" in llmResult) || !llmResult.skipped) {
        lines.push({
          label: llmLabel,
          ok: llmResult.ok,
          message: llmResult.ok ? undefined : llmResult.message,
        });
      }

      const allOk = lines.every((l) => l.ok);
      const okCount = lines.filter((l) => l.ok).length;
      const failCount = lines.length - okCount;

      let message: string;
      if (allOk) {
        message = t("options.api.testBothOk");
      } else if (failCount === lines.length) {
        // 两项都失败
        const embedErr = lines[0].message || "";
        const llmErr = lines[1]?.message || "";
        message = t("options.api.testBothFail", {
          embed: embedErr,
          llm: llmErr,
        });
      } else {
        // 一项失败一项成功
        const failed = lines.find((l) => !l.ok)!;
        message = t("options.api.testPartialFail", {
          failedService: failed.label,
          error: failed.message || "",
        });
      }

      setStatus({
        message,
        type: allOk ? "success" : "error",
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setStatus({ message: msg, type: "error" });
    } finally {
      setIsTesting(false);
    }
  };

  return (
    <Card class="mb-6">
      <CardHeader>
        <CardTitle>{t("options.api.title")}</CardTitle>
      </CardHeader>
      <CardContent>
        <div class="mb-4">
          <label class="text-sm font-medium block mb-1">
            {t("options.api.embedBackend")}
          </label>
          <select
            class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            value={embedBackend()}
            onChange={(e) =>
              setEmbedBackend(e.currentTarget.value as "local" | "remote")
            }
          >
            <option value="remote">{t("options.api.embedBackendRemote")}</option>
            <option value="local">{t("options.api.embedBackendLocal")}</option>
          </select>
          <p class="text-xs text-muted-foreground mt-1">
            {t("options.api.embedBackendHint")}
          </p>
          <Show when={embedBackend() === "local"}>
            <div class="mt-2 rounded-md border border-border p-3 text-xs text-muted-foreground space-y-1">
              <div>
                <span class="font-medium text-foreground">
                  {t("options.api.localModel")}:
                </span>{" "}
                ternlight/mini (384-dim, WASM)
              </div>
              <Show when={localEngineInfo()}>
                <div class="break-all">{localEngineInfo()}</div>
              </Show>
              <div class="mt-2 pt-2 border-t border-border text-amber-600">
                {t("options.api.localLangWarn")}
              </div>
            </div>
          </Show>
        </div>

        <div class="mb-4">
          <label class="text-sm font-medium block mb-1">
            {t("options.api.embedContentMode")}
          </label>
          <select
            class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            value={embedContentMode()}
            onChange={(e) =>
              setEmbedContentMode(normalizeEmbedContentMode(e.currentTarget.value))
            }
          >
            <option value="summary">
              {t("options.api.embedContentModeSummary")}
            </option>
            <option value="fulltext">
              {t("options.api.embedContentModeFulltext")}
            </option>
          </select>
          <p class="text-xs text-muted-foreground mt-1">
            {t("options.api.embedContentModeHint")}
          </p>
          <Show when={embedContentMode() === "fulltext" && embedBackend() === "local"}>
            <p class="text-xs text-amber-600 mt-1">
              {t("options.api.embedContentModeLocalWarn")}
            </p>
          </Show>
        </div>

        <div class="mb-4">
          <label class="text-sm font-medium block mb-1">
            {t("options.api.readerBackend")}
          </label>
          <select
            class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            value={readerBackend()}
            onChange={(e) =>
              setReaderBackend(normalizeReaderBackend(e.currentTarget.value))
            }
          >
            {READER_BACKEND_OPTIONS.map((option) => (
              <option value={option.value}>{t(option.labelKey)}</option>
            ))}
          </select>
          <p class="text-xs text-muted-foreground mt-1">
            {t("options.api.readerBackendHint")}
          </p>
        </div>

        <Show when={embedBackend() === "remote"}>
          <InputField
            label="API Key"
            type="password"
            placeholder="sk-..."
            value={apiKey()}
            onChange={(value) => setApiKey(value)}
            hint={t("options.api.apiKeyHint")}
          />
        </Show>

        <div class="mt-4">
          <button
            type="button"
            onClick={() => setShowAdvanced(!showAdvanced())}
            class="text-sm text-blue-600 hover:text-blue-800 flex items-center gap-1"
          >
            {showAdvanced() ? "▼" : "▶"} {t("options.api.advanced")}
          </button>

          <Show when={showAdvanced()}>
            <div class="mt-3 space-y-4 pl-2 border-l-2 border-gray-200">
              <Show when={embedBackend() === "remote"}>
                <InputField
                  label="Base URL"
                  placeholder="https://api.siliconflow.cn/v1"
                  value={baseURL()}
                  onChange={(value) => setBaseURL(value)}
                  hint={t("options.api.baseURLHint")}
                />

                <InputField
                  label={t("options.api.embeddingModel")}
                  placeholder="BAAI/bge-m3"
                  value={embeddingModel()}
                  onChange={(value) => setEmbeddingModel(value)}
                  hint={t("options.api.embeddingModelHint")}
                />
              </Show>

              <InputField
                label={t("options.api.llmModel")}
                placeholder="deepseek-ai/DeepSeek-V3"
                value={llmModel()}
                onChange={(value) => setLLMModel(value)}
                hint={t("options.api.llmModelHint")}
              />
            </div>
          </Show>
        </div>

        {/* Per-service override：默认收起隐藏 */}
        <div class="mt-4">
          <button
            type="button"
            onClick={() => setShowPerService(!showPerService())}
            class="text-sm text-blue-600 hover:text-blue-800 flex items-center gap-1"
          >
            {showPerService() ? "▼" : "▶"}{" "}
            <span class="font-medium">
              {t("options.api.perService")}
            </span>
          </button>
          <p class="text-xs text-muted-foreground mt-1">
            {t("options.api.perServiceHint")}
          </p>

          <Show when={showPerService()}>
            <div class="mt-3 space-y-4 pl-2 border-l-2 border-gray-200">
              {/* Embedding service override */}
              <Show when={embedBackend() === "remote"}>
              <div class="rounded-md border border-border p-3 space-y-3">
                <div class="text-sm font-semibold">
                  {t("options.api.perServiceEmbedTitle")}
                </div>
                <p class="text-xs text-muted-foreground -mt-2">
                  {t("options.api.perServiceEmbedHint")}
                </p>
                <InputField
                  label={t("options.api.perServiceApiKey")}
                  type="password"
                  placeholder={
                    apiKey()
                      ? t("options.api.perServiceInheritHint", {
                          value: "***",
                        })
                      : ""
                  }
                  value={embedApiKey()}
                  onChange={(value) => setEmbedApiKey(value)}
                />
                <InputField
                  label={t("options.api.perServiceBaseURL")}
                  placeholder={
                    baseURL() ||
                    "https://api.openai.com/v1"
                  }
                  value={embedBaseURL()}
                  onChange={(value) => setEmbedBaseURL(value)}
                />
                <InputField
                  label={t("options.api.perServiceModel")}
                  placeholder="BAAI/bge-m3"
                  value={embeddingModel()}
                  onChange={(value) => setEmbeddingModel(value)}
                />
              </div>
              </Show>

              {/* LLM service override */}
              <div class="rounded-md border border-border p-3 space-y-3">
                <div class="text-sm font-semibold">
                  {t("options.api.perServiceLLMTitle")}
                </div>
                <p class="text-xs text-muted-foreground -mt-2">
                  {t("options.api.perServiceLLMHint")}
                </p>
                <InputField
                  label={t("options.api.perServiceApiKey")}
                  type="password"
                  placeholder={
                    apiKey()
                      ? t("options.api.perServiceInheritHint", {
                          value: "***",
                        })
                      : ""
                  }
                  value={llmApiKey()}
                  onChange={(value) => setLLMApiKey(value)}
                />
                <InputField
                  label={t("options.api.perServiceBaseURL")}
                  placeholder={
                    baseURL() ||
                    "https://api.openai.com/v1"
                  }
                  value={llmBaseURL()}
                  onChange={(value) => setLLMBaseURL(value)}
                />
                <InputField
                  label={t("options.api.perServiceModel")}
                  placeholder="deepseek-ai/DeepSeek-V3"
                  value={llmModel()}
                  onChange={(value) => setLLMModel(value)}
                />
              </div>
            </div>
          </Show>
        </div>

        <CheckboxField
          label={t("options.api.enableLLM")}
          checked={enableLLMEnrichment()}
          onChange={(checked) => setEnableLLMEnrichment(checked)}
          hint={t("options.api.enableLLMHint")}
          class="mt-4"
        />

        <div class="mt-4">
          <label class="text-sm font-medium block mb-1">
            {t("options.api.aiProvider")}
          </label>
          <select
            class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            value={aiProvider()}
            onChange={(e) =>
              setAIProvider(e.currentTarget.value as "remote" | "disabled")
            }
          >
            <option value="remote">{t("options.api.aiProviderRemote")}</option>
            <option value="disabled">{t("options.api.aiProviderDisabled")}</option>
          </select>
          <p class="text-xs text-muted-foreground mt-1">
            {t("options.api.aiProviderHint")}
          </p>
        </div>

        <div class="flex gap-3 flex-wrap mt-4">
          <Button onClick={handleSave} disabled={isSaving()}>
            {isSaving() ? t("common.saving") : t("common.save")}
          </Button>
          <Button variant="outline" onClick={handleTest} disabled={isTesting()}>
            {isTesting() ? t("common.testing") : t("common.test")}
          </Button>
        </div>

        <StatusAlert status={status()} />
      </CardContent>
    </Card>
  );
}
