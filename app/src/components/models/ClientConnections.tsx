import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import {
  Cable,
  CheckCircle2,
  FileText,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, fieldClass } from "@/components/ui/input";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { V7ConfirmDialog } from "@/components/mcp/formBits";
import { usePendingMutation, useUnsavedValue } from "@/lib/unsavedChanges";
import {
  MODEL_CLIENTS,
  ModelClientGlyph,
  type ModelClientId,
} from "./modelClients";
import "@/components/overview/workspace.css";
import "./ClientConnections.css";

type Connection = {
  id: string;
  name: string;
  endpoint: string;
  protocol: string;
  models: string[];
  hasKey: boolean;
  readOnly: boolean;
};
type Catalog = {
  location: string;
  revision: string;
  exists: boolean;
  connections: Connection[];
};
type Draft = {
  action: "create" | "update";
  id: string;
  name: string;
  endpoint: string;
  protocol: string;
  models: string;
  apiKey: string;
  revision: string;
};
const labels: Record<string, string> = {
  "openai-completions": "OpenAI Chat Completions",
  openai: "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  openai_responses: "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
  anthropic: "Anthropic Messages",
  "google-generative-ai": "Google Generative AI",
  "google-genai": "Google GenAI",
  gemini: "Gemini",
  kimi: "Kimi",
  vertexai: "Vertex AI",
  "azure-openai-responses": "Azure OpenAI Responses",
};
const protocols = (id: string) => labels[id] ?? id;
const modelNames = (input: string) =>
  input
    .split(/[\n,，]/)
    .map((m) => m.trim())
    .filter(Boolean);
function message(error: unknown, fallback: string) {
  return typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : fallback;
}

export function ClientConnections({ client }: { client: ModelClientId }) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const spec = MODEL_CLIENTS[client];
  const dsh = client === "dsh";
  const agy = client === "agy";
  const canLaunch = agy || client === "copilot";
  const [profile, setProfile] = useState(dsh ? "desktop" : "");
  const cache = useQueryClient();
  const queryKey = ["client-connections", client, profile];
  const query = useQuery({
    queryKey,
    queryFn: () =>
      invoke<Catalog>("read_client_connections", { client, profile }),
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 0,
  });
  const data = query.data;
  const [draft, setDraft] = useState<Draft>();
  const [confirmation, setConfirmation] = useState<
    "save" | "discard" | "reload" | { remove: string; revision: string }
  >();
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  usePendingMutation(busy);
  useUnsavedValue(!!draft);
  const previous =
    draft?.action === "update"
      ? data?.connections.find((c) => c.id === draft.id)
      : undefined;
  const keyRequired =
    !!draft &&
    ((draft.action === "create" && spec.requiresKey) ||
      !!(previous?.hasKey && previous.endpoint !== draft.endpoint.trim()));
  const models = draft ? modelNames(draft.models) : [];
  const valid =
    !!draft &&
    !!data &&
    !!draft.id.trim() &&
    !!draft.endpoint.trim() &&
    !!models.length &&
    (!agy || models.length === 1) &&
    (!keyRequired || !!draft.apiKey.trim()) &&
    draft.revision === data.revision;
  function begin(row?: Connection) {
    if (!data) return;
    setFeedback(undefined);
    setDraft({
      action: row ? "update" : "create",
      id: row?.id ?? "",
      name: row?.name ?? "",
      endpoint: row?.endpoint ?? "",
      models: row?.models.join("\n") ?? "",
      protocol: row?.protocol ?? spec.protocols[0],
      apiKey: "",
      revision: data.revision,
    });
  }
  function patch(update: Partial<Draft>) {
    setDraft((current) => current && { ...current, ...update });
    setFeedback(undefined);
  }
  async function request(operation: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setFeedback(undefined);
    try {
      await operation();
    } catch (e) {
      setFeedback({
        error: true,
        text: message(
          e,
          tr(
            "操作失败，请重新读取配置。",
            "Action failed. Reload the configuration.",
          ),
        ),
      });
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  function launch(id: string | null) {
    return request(async () => {
      await invoke("launch_client_connection", {
        client,
        id,
        revision: data?.revision ?? "",
      });
      setFeedback({
        error: false,
        text: tr(
          "已请求打开终端，请在终端中确认启动结果。",
          "Check the terminal for launch status.",
        ),
      });
    });
  }
  function confirm() {
    const action = confirmation;
    setConfirmation(undefined);
    if (action === "discard") {
      setDraft(undefined);
      setFeedback(undefined);
      return;
    }
    if (action === "reload") {
      setFeedback(undefined);
      setDraft(undefined);
      void query.refetch();
      return;
    }
    if (!data || !action) return;
    if (action === "save" && (!valid || !draft)) return;
    const deleting = typeof action === "object";
    const edit = deleting
      ? { action: "remove", id: action.remove }
      : {
          action: draft!.action,
          id: draft!.id.trim(),
          name: draft!.name.trim(),
          protocol: draft!.protocol,
          models,
          endpoint: draft!.endpoint.trim(),
          apiKey: draft!.apiKey.trim(),
        };
    void request(async () => {
      const next = await invoke<Catalog>("edit_client_connection", {
        client,
        profile,
        edit,
        revision: deleting ? action.revision : draft!.revision,
      });
      cache.setQueryData(queryKey, next);
      setDraft(undefined);
      setFeedback({
        error: false,
        text: deleting
          ? tr("已移除连接。", "Connection removed.")
          : tr(
              "已保存连接。请在客户端中确认模型可用。",
              "Connection saved. Verify the model in the client.",
            ),
      });
    });
  }
  const dialog =
    confirmation === "discard" || confirmation === "reload"
      ? [
          tr("放弃本次更改？", "Discard these changes?"),
          tr("尚未保存的内容将丢失。", "Your unapplied changes will be lost."),
          confirmation === "reload"
            ? tr("放弃并重新读取", "Discard and reload")
            : tr("放弃更改", "Discard changes"),
        ]
      : typeof confirmation === "object"
        ? [
            tr("移除连接？", "Remove connection?"),
            tr(
              "将从当前配置中移除该连接及其模型。",
              "This removes the connection and its models from this configuration.",
            ) +
              " " +
              confirmation.remove,
            tr("确认移除", "Remove connection"),
          ]
        : [
            tr("保存模型连接？", "Save model connection?"),
            [spec.name, profile, draft?.id, models.join(" · ")]
              .filter(Boolean)
              .join(" / ") +
              "\n" +
              tr(
                "将更新本地配置文件。",
                "The local configuration file will be updated.",
              ) +
              " " +
              (data?.location ?? "") +
              (dsh
                ? "\n" +
                  tr(
                    "密钥保存在 DSH 的共享凭据文件中，旧引用会保留。",
                    "Keys use DSH’s shared credential file. Existing references are retained.",
                  )
                : ""),
            tr("确认保存", "Save connection"),
          ];
  const refresh = () => {
    if (draft) setConfirmation("reload");
    else {
      setFeedback(undefined);
      void query.refetch();
    }
  };
  const addLabel = tr("添加连接", "Add connection");
  return (
    <>
      <AppPageHeader
        variant="app"
        title={spec.name}
        subtitle={tr("模型连接", "Model connections")}
        icon={<ModelClientGlyph client={client} size={20} />}
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              aria-label={tr("重新读取", "Reload")}
              title={tr("重新读取", "Reload")}
              disabled={busy || query.isFetching}
              onClick={refresh}
            >
              <RefreshCw
                size={15}
                className={query.isFetching ? "motion-safe:animate-spin" : ""}
              />
            </Button>
            {!draft && (
              <Button
                size="sm"
                disabled={busy || !data || query.isFetching || query.isError}
                onClick={() => begin()}
              >
                <Plus size={15} />
                {addLabel}
              </Button>
            )}
          </>
        }
      />
      <div
        id="main-content"
        className="client-connections workspace-page min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto max-w-5xl space-y-4">
          <section className="workspace-card px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="flex items-center gap-2 text-sm font-semibold">
                <FileText size={16} className="text-primary" />
                {tr("配置文件", "Configuration")}
              </h2>
              {dsh && (
                <label className="flex items-center gap-3 whitespace-nowrap text-xs">
                  {tr("环境", "Profile")}
                  <select
                    className={fieldClass + " h-8 min-w-32 !w-auto"}
                    value={profile}
                    disabled={!!draft || busy}
                    onChange={(e) => {
                      setProfile(e.target.value);
                      setFeedback(undefined);
                    }}
                  >
                    <option value="desktop">{tr("桌面端", "Desktop")}</option>
                    <option value="web">Web</option>
                    <option value="headless">Headless</option>
                    <option value="acp">ACP</option>
                  </select>
                </label>
              )}
            </div>
            {data && (
              <p className="mt-2 break-all font-mono text-xs">
                {data.location}{" "}
                {!data.exists && (
                  <span className="text-fg-3">
                    {tr(" · 首次保存时创建", " · Created on first save")}
                  </span>
                )}
              </p>
            )}
            <p className="mt-2 text-xs leading-5 text-fg-2">
              {spec.hint[zh ? 0 : 1]}
            </p>
          </section>
          {query.isLoading && (
            <p role="status">{tr("正在读取连接…", "Loading connections…")}</p>
          )}
          {query.isError && (
            <div
              role="alert"
              className="flex items-center justify-between gap-4 text-sm text-destructive"
            >
              <p>
                {message(
                  query.error,
                  tr("读取失败", "Unable to read configuration"),
                )}
              </p>
              <Button size="sm" variant="outline" onClick={refresh}>
                {tr("重新读取", "Reload")}
              </Button>
            </div>
          )}
          {feedback && (
            <p
              role={feedback.error ? "alert" : "status"}
              className={
                "flex items-center gap-2 break-words rounded-xl border bg-surface px-4 py-3 text-sm " +
                (feedback.error ? "text-destructive" : "text-fg-1")
              }
            >
              {!feedback.error && (
                <CheckCircle2 size={16} className="text-success" />
              )}
              {feedback.text}
            </p>
          )}
          {draft ? (
            <form
              className="workspace-card"
              onSubmit={(e) => {
                e.preventDefault();
                if (valid && !busy) setConfirmation("save");
              }}
            >
              <h2 className="workspace-card-header text-sm font-semibold">
                {draft.action === "create"
                  ? addLabel
                  : tr("编辑连接", "Edit connection")}
              </h2>
              <fieldset
                disabled={busy}
                className="client-fields grid gap-4 p-5 text-xs"
              >
                <label>
                  {tr("供应商 ID", "Provider ID")}
                  <Input
                    value={draft.id}
                    disabled={draft.action === "update"}
                    placeholder={dsh ? "my-provider" : "example"}
                    required
                    maxLength={64}
                    pattern={
                      dsh
                        ? "[a-z0-9]+(-[a-z0-9]+)*"
                        : "[a-zA-Z0-9][a-zA-Z0-9_\\-]*"
                    }
                    onChange={(e) => patch({ id: e.target.value })}
                  />
                </label>
                {["dsh", "workbuddy", "agy"].includes(client) && (
                  <label>
                    {tr("显示名称", "Display name")}
                    <Input
                      value={draft.name}
                      placeholder={draft.id || spec.name}
                      onChange={(e) => patch({ name: e.target.value })}
                    />
                  </label>
                )}
                <label>
                  {tr("接口协议", "API format")}
                  <select
                    className={fieldClass}
                    value={draft.protocol}
                    onChange={(e) => patch({ protocol: e.target.value })}
                  >
                    {spec.protocols.map((p) => (
                      <option value={p} key={p}>
                        {protocols(p)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="col-span-full">
                  {tr("接口地址", "Endpoint")}
                  <Input
                    value={draft.endpoint}
                    required
                    type="url"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={
                      client === "workbuddy"
                        ? "https://api.example.com/v1/chat/completions"
                        : "https://api.example.com/v1"
                    }
                    onChange={(e) => patch({ endpoint: e.target.value })}
                  />
                </label>
                <label className="col-span-full">
                  API Key
                  <Input
                    type="password"
                    value={draft.apiKey}
                    required={keyRequired}
                    autoComplete="new-password"
                    placeholder={
                      keyRequired
                        ? tr("请输入对应的密钥", "Enter the API key")
                        : previous?.hasKey
                          ? tr(
                              "留空保留原密钥",
                              "Leave blank to keep the current key",
                            )
                          : tr("可选", "Optional")
                    }
                    onChange={(e) => patch({ apiKey: e.target.value })}
                  />
                </label>
                <label className="col-span-full">
                  {agy
                    ? tr("模型显示名", "Model display name")
                    : tr("模型 ID", "Model IDs")}
                  <textarea
                    rows={agy ? 1 : 3}
                    className={fieldClass + " resize-y py-2 font-mono"}
                    spellCheck={false}
                    value={draft.models}
                    placeholder={
                      agy
                        ? tr(
                            "填写 agy 中的模型显示名",
                            "Model name shown in agy",
                          )
                        : tr(
                            "每行一个模型 ID，也可以用逗号分隔",
                            "One model ID per line or comma-separated",
                          )
                    }
                    onChange={(e) => patch({ models: e.target.value })}
                  />
                </label>
                {dsh && (
                  <p className="col-span-full text-fg-2">
                    {tr(
                      "供应商 ID 仅支持小写字母、数字和分隔用的短横线。仅修改当前环境，原有共享密钥会保留。",
                      "Use lowercase letters, numbers and separating hyphens. Only this profile changes. Existing shared keys are retained.",
                    )}
                  </p>
                )}
                {data && draft.revision !== data.revision && (
                  <p role="alert" className="col-span-full text-destructive">
                    {tr(
                      "配置已改变，请重新读取。",
                      "Configuration changed. Reload before saving.",
                    )}
                  </p>
                )}
              </fieldset>
              <footer className="flex items-center justify-end gap-2 border-t px-5 py-3">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmation("discard")}
                >
                  {tr("取消", "Cancel")}
                </Button>
                <Button
                  type="submit"
                  disabled={!valid || busy || query.isFetching || query.isError}
                >
                  {busy
                    ? tr("正在保存…", "Saving…")
                    : tr("保存连接", "Save connection")}
                </Button>
              </footer>
            </form>
          ) : (
            <>
              {canLaunch && (
                <section className="workspace-card flex flex-wrap items-center justify-between gap-4 p-5">
                  <div>
                    <h2 className="text-sm font-semibold">
                      {tr("官方登录", "Native sign-in")}
                    </h2>
                    <p className="mt-1 text-xs text-fg-2">
                      {tr(
                        "使用客户端已有登录。请确保终端已安装",
                        "Use the existing account. Requires",
                      )}{" "}
                      <code>{agy ? "agy" : "copilot"}</code>。
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => void launch(null)}
                  >
                    <Terminal size={15} />
                    {tr("打开终端", "Open terminal")}
                  </Button>
                </section>
              )}
              {data && !query.isError && (
                <section>
                  <h2 className="mb-3 mt-5 text-sm font-semibold">
                    {tr("模型连接", "Model connections")}{" "}
                    <span className="ml-1 tabular-nums text-fg-3">
                      {data.connections.length}
                    </span>
                  </h2>
                  <div className="workspace-card divide-y">
                    {data.connections.length === 0 && (
                      <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
                        <span className="rounded-2xl bg-action-soft p-3 text-primary">
                          <Cable size={24} />
                        </span>
                        <p className="font-medium">
                          {tr("暂无自定义连接", "No custom connections yet")}
                        </p>
                        <p className="max-w-md text-xs text-fg-2">
                          {tr(
                            "添加供应商和模型后，可在这里管理连接。官方账号由客户端管理。",
                            "Add a provider and its models here. The client manages official accounts.",
                          )}
                        </p>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => begin()}
                          disabled={busy}
                        >
                          {tr("添加第一个连接", "Add your first connection")}
                        </Button>
                      </div>
                    )}
                    {data.connections.map((row) => (
                      <article
                        key={row.id}
                        className="flex flex-wrap items-center gap-4 p-5"
                      >
                        <div className="min-w-48 flex-1">
                          <h3 className="flex flex-wrap items-center gap-2 break-all text-sm font-semibold">
                            {row.name || row.id}
                            {row.name && row.name !== row.id && (
                              <code className="text-xs font-normal text-fg-3">
                                {row.id}
                              </code>
                            )}
                            {row.protocol && (
                              <span className="rounded-md bg-subtle px-2 py-1 text-xs font-normal text-fg-2">
                                {protocols(row.protocol)}
                              </span>
                            )}
                            {row.hasKey && (
                              <KeyRound
                                size={14}
                                aria-label={tr("已配置密钥", "Key configured")}
                              />
                            )}
                          </h3>
                          {row.endpoint && (
                            <p className="mt-2 break-all text-xs text-fg-2">
                              {row.endpoint}
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap gap-1">
                            {row.models.map((model) => (
                              <code
                                key={model}
                                className="break-all rounded-md bg-action-soft px-2 py-1 text-xs text-primary"
                              >
                                {model}
                              </code>
                            ))}
                          </div>
                        </div>
                        {row.readOnly ? (
                          <span className="text-xs text-fg-2">
                            {tr(
                              "只读 · 在客户端管理",
                              "Read-only · Managed by client",
                            )}
                          </span>
                        ) : (
                          <div className="flex items-center gap-1">
                            {agy && (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busy}
                                onClick={() => void launch(row.id)}
                              >
                                <Terminal size={14} />
                                {tr("启动", "Start")}
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => begin(row)}
                            >
                              <Pencil size={14} />
                              {tr("编辑", "Edit")}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              disabled={busy}
                              onClick={() =>
                                setConfirmation({
                                  remove: row.id,
                                  revision: data.revision,
                                })
                              }
                            >
                              <Trash2 size={14} />
                              {tr("移除", "Remove")}
                            </Button>
                          </div>
                        )}
                      </article>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
      <V7ConfirmDialog
        open={!!confirmation}
        title={dialog[0]}
        body={dialog[1]}
        confirmLabel={dialog[2]}
        danger={confirmation !== "save"}
        onCancel={() => setConfirmation(undefined)}
        onConfirm={confirm}
      />
    </>
  );
}
