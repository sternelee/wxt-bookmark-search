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
import type { EmbedContentMode } from "../../../src/types";
import { normalizeEmbedContentMode } from "../../../src/types";
import { useI18n } from "../../../src/i18n";

export default function APISettings() {
  const { t } = useI18n();
  const [apiKey, setApiKey] = createSignal("");
  const [baseURL, setBaseURL] = createSignal("");
  const [embeddingModel, setEmbeddingModel] = createSignal("");
  const [llmModel, setLLMModel] = createSignal("");
  const [enableLLMEnrichment, setEnableLLMEnrichment] = createSignal(true);
  const [aiProvider, setAIProvider] = createSignal<"remote" | "disabled">("remote");
  const [embedContentMode, setEmbedContentMode] =
    createSignal<EmbedContentMode>("summary");
  const [embeddingTested, setEmbeddingTested] = createSignal(false);
  const [showAdvanced, setShowAdvanced] = createSignal(false);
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
    setEmbedContentMode(normalizeEmbedContentMode(settings.embedContentMode));
  });

  const handleSave = async () => {
    const apiKeyValue = (apiKey() || "").trim();
    if (!apiKeyValue) {
      setStatus({ message: t("options.api.apiKeyRequired"), type: "error" });
      return;
    }

    setIsSaving(true);
    try {
      const currentSettings = await getSettings();
      const nextBaseURL = (baseURL() || "").trim().replace(/\/+$/, "");
      const nextEmbeddingModel = (embeddingModel() || "").trim();
      const nextCfg = resolveEmbedConfig({
        ...currentSettings,
        baseURL: nextBaseURL || undefined,
        embeddingModel: nextEmbeddingModel || undefined,
        openaiApiKey: apiKeyValue,
      });
      const currentCfg = resolveEmbedConfig(currentSettings);
      // 自定义模型换 Key 后可能才探测成功维度：即使模型/地址未变也重走一次守卫
      const unknownRemoteKeyChanged =
        currentCfg.apiKey !== nextCfg.apiKey &&
        getKnownRemoteVectorDim(nextCfg.model) === undefined;
      const shouldReindexEmbeddings =
        isEmbedConfigChanged(currentSettings, {
          baseURL: nextBaseURL || undefined,
          embeddingModel: nextEmbeddingModel || undefined,
          embedContentMode: embedContentMode(),
        }) || unknownRemoteKeyChanged;

      await saveSettings({
        openaiApiKey: apiKeyValue,
        baseURL: baseURL() || undefined,
        embeddingModel: embeddingModel() || undefined,
        embedContentMode: embedContentMode(),
        llmModel: llmModel() || undefined,
        enableLLMEnrichment: enableLLMEnrichment(),
        aiProvider: aiProvider(),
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
      const apiKeyValue = (apiKey() || "").trim();
      if (!apiKeyValue) {
        setStatus({ message: t("options.api.apiKeyRequired"), type: "error" });
        return;
      }
      const apiBaseURL = (baseURL() || "").trim();

      // Embedding 测试（始终跑，embedding 必需要）
      const embedP = testApiKey(
        apiKeyValue,
        embeddingModel() || undefined,
        apiBaseURL,
      ).then(
        (v) => ({ ok: true as const, value: v as true }),
        (err) => ({
          ok: false as const,
          message: err instanceof Error ? err.message : String(err),
        }),
      );

      // LLM 测试（按原条件跑）
      const llmP =
        enableLLMEnrichment() && aiProvider() === "remote"
          ? testLlmModel(
              apiKeyValue,
              llmModel() || undefined,
              apiBaseURL,
            ).then(
              () => ({ ok: true as const }),
              (err) => ({
                ok: false as const,
                message: err instanceof Error ? err.message : String(err),
              }),
            )
          : Promise.resolve({ ok: true as const, skipped: true as const });

      const [embedResult, llmResult] = await Promise.all([embedP, llmP]);

      if (!embedResult.ok) {
        setStatus({ message: embedResult.message, type: "error" });
      } else if (!llmResult.ok && !(llmResult as { skipped?: boolean }).skipped) {
        setStatus({ message: llmResult.message, type: "error" });
      } else {
        setStatus({ message: t("options.api.testSuccess"), type: "success" });
      }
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
        </div>

        <InputField
          label="API Key"
          type="password"
          placeholder="sk-..."
          value={apiKey()}
          onChange={(value) => setApiKey(value)}
          hint={t("options.api.apiKeyHint")}
        />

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
