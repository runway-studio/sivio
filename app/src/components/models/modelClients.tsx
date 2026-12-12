import { useSyncExternalStore } from "react";
import { ProviderIcon } from "@/components/ProviderIcon";

// These native clients have their own connection files, not proxy takeover
// capabilities. Keep them out of proxy polling and bulk configuration writes.
export const MODEL_CLIENT_IDS = [
  "kimi",
  "dsh",
  "agy",
  "omp",
  "copilot",
  "workbuddy",
] as const;
export type ModelClientId = (typeof MODEL_CLIENT_IDS)[number];

type Spec = {
  name: string;
  icon: string;
  protocols: readonly string[];
  hint: [string, string];
  requiresKey: boolean;
};
const openAi = ["openai-completions", "openai-responses", "anthropic-messages"];
export const MODEL_CLIENTS: Record<ModelClientId, Spec> = {
  dsh: {
    name: "DeepSeek Harness",
    icon: "deepseek",
    protocols: openAi,
    requiresKey: true,
    hint: [
      "只修改选中环境的模型配置。保存后在对应环境中新建会话并选择模型。",
      "Only the selected profile changes. Start a new session in that profile to choose a model.",
    ],
  },
  kimi: {
    name: "Kimi Code",
    icon: "kimi",
    protocols: [
      "openai",
      "openai_responses",
      "anthropic",
      "kimi",
      "google-genai",
      "vertexai",
    ],
    requiresKey: true,
    hint: [
      "在 Kimi Code 中重新加载模型列表，默认模型和登录状态保持不变。",
      "Reload the model list in Kimi Code. Default models and sign-in are preserved.",
    ],
  },
  agy: {
    name: "Antigravity",
    icon: "gemini",
    protocols: ["gemini"],
    requiresKey: true,
    hint: [
      "通过 agy 启动独立会话。自定义连接使用单独的配置目录，保留官方登录设置。",
      "Start a separate agy session. Custom connections use isolated profiles and preserve native sign-in.",
    ],
  },
  omp: {
    name: "Oh My Pi",
    icon: "pi",
    protocols: [...openAi, "google-generative-ai", "azure-openai-responses"],
    requiresKey: true,
    hint: [
      "修改当前环境的 models.yml 或 models.yaml，重新打开 Oh My Pi 后选择模型。",
      "Edits the current profile’s models.yml or models.yaml. Reopen Oh My Pi to choose a model.",
    ],
  },
  copilot: {
    name: "Copilot CLI",
    icon: "githubcopilot",
    protocols: openAi,
    requiresKey: false,
    hint: [
      "保存后重新打开 Copilot CLI，输入 /model 选择自带模型。保留现有 GitHub 登录。",
      "Reopen Copilot CLI and use /model to select a custom model. Your GitHub sign-in is preserved.",
    ],
  },
  workbuddy: {
    name: "WorkBuddy",
    icon: "tencent",
    protocols: ["openai-completions"],
    requiresKey: false,
    hint: [
      "各连接的模型 ID 不能重复。WorkBuddy 已有的外部配置仅供查看。",
      "Model IDs must be unique across connections. Externally managed entries are read-only.",
    ],
  },
};

export function ModelClientGlyph({
  client,
  size = 16,
}: {
  client: ModelClientId;
  size?: number;
}) {
  const spec = MODEL_CLIENTS[client];
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 justify-center"
      style={{ width: size + 2 }}
    >
      <ProviderIcon icon={spec.icon} name={spec.name} size={size} />
    </span>
  );
}

const key = "sivio.hidden-model-clients.v1";
const changed = "sivio-model-clients-changed";
function snapshot() {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}
function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener("storage", listener);
  };
}
export function useVisibleModelClients(): ModelClientId[] {
  const hidden = useSyncExternalStore(subscribe, snapshot).split(",");
  return MODEL_CLIENT_IDS.filter((id) => !hidden.includes(id));
}
export function setModelClientVisible(id: ModelClientId, visible: boolean) {
  const hidden = new Set(snapshot().split(",").filter(Boolean));
  if (visible) hidden.delete(id);
  else hidden.add(id);
  localStorage.setItem(key, [...hidden].join(","));
  window.dispatchEvent(new Event(changed));
}
export function lastModelClient(): ModelClientId {
  try {
    const id = localStorage.getItem("sivio.last-model-client") as ModelClientId;
    if (MODEL_CLIENT_IDS.includes(id)) return id;
  } catch {
    /* use the default below */
  }
  return "dsh";
}
