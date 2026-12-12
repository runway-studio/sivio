import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  CirclePlus,
  Globe,
  LayoutGrid,
  Network,
  RefreshCw,
  Stethoscope,
  TriangleAlert,
} from "lucide-react";
import type { VisibleApps } from "@/types";
import type { AppId } from "@/lib/api";
import type { GlobalPage } from "@/lib/navigation";
import {
  getAppLabel,
  isProxyAppId,
  visibleClientIds,
} from "@/config/appConfig";
import { providersQueryOptions } from "@/lib/query";
import { hasPendingMutation } from "@/lib/unsavedChanges";
import { modelHubApi } from "@/lib/api/model-hub";
import {
  MODEL_CLIENTS,
  ModelClientGlyph,
  useVisibleModelClients,
  type ModelClientId,
} from "@/components/models/modelClients";
import { AppGlyph } from "@/components/shell/AppGlyph";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { Button } from "@/components/ui/button";
import { NetworkHealth } from "@/components/network/NetworkHealth";
import { NetworkQuickNode } from "@/components/network/NetworkQuickNode";
import { networkApi } from "@/components/network/networkApi";
import type { NetworkSnapshot } from "@/components/network/networkTypes";
import { WorkspaceStats } from "./WorkspaceStats";
import { WorkspaceReadinessDetails } from "./WorkspaceReadiness";
import { ClientReadinessSummary } from "./ClientReadinessSummary";
import "./workspace.css";

function ClientRow({
  app,
  onApp,
  onModel,
  onDiagnose,
}: {
  app: AppId;
  onDiagnose: (app: AppId) => void;
  onApp: (app: AppId) => void;
  onModel?: (app: AppId) => void;
}) {
  const { i18n, t } = useTranslation();
  const tr = (cn: string, en: string) =>
    i18n.language.startsWith("zh") ? cn : en;
  const providers = useQuery({
    ...providersQueryOptions(app),
    enabled: !isProxyAppId(app),
    staleTime: 5000,
  });
  const catalog = useQuery({
    queryKey: ["model-picker", app],
    queryFn: () => {
      if (!isProxyAppId(app)) throw new Error("Unsupported client");
      return modelHubApi.catalog(app);
    },
    enabled: isProxyAppId(app),
    retry: false,
  });
  const proxyClient = isProxyAppId(app);
  const unavailable = proxyClient
    ? catalog.isError
    : providers.isError || providers.data?.readError;
  const current = providers.data?.providers[providers.data.currentProviderId];
  const provider = proxyClient
    ? catalog.data?.providers.find(
        (item) => item.id === catalog.data.providerId,
      )?.name
    : current?.name;
  const mode = !unavailable && catalog.data?.mode;
  return (
    <div className="workspace-client">
      <div className="flex min-w-0 items-center gap-3">
        <AppGlyph app={app} size={28} />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold">{getAppLabel(app)}</p>
            {mode && (
              <span className="workspace-mode" data-mode={mode}>
                {t(`modelHub.mode.${mode}`)}
              </span>
            )}
          </div>
          <p className="mt-1 break-words text-xs text-muted-foreground">
            {unavailable
              ? tr("配置暂不可用", "Configuration unavailable")
              : provider
                ? `${provider}${catalog.data?.model ? ` · ${catalog.data.model}` : ""}`
                : providers.isLoading || catalog.isLoading
                  ? tr("正在读取配置…", "Loading configuration…")
                  : tr("尚未选择供应商", "No provider selected")}
          </p>
        </div>
      </div>
      <div className="workspace-client-state">
        <ClientReadinessSummary app={app} />
      </div>
      <div className="workspace-client-action">
        <Button
          size="sm"
          variant="ghost"
          aria-label={tr(
            `诊断 ${getAppLabel(app)}`,
            `Diagnose ${getAppLabel(app)}`,
          )}
          onClick={() => onDiagnose(app)}
        >
          <Stethoscope size={15} aria-hidden />
          {tr("诊断", "Diagnose")}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            isProxyAppId(app) && onModel ? onModel(app) : onApp(app)
          }
        >
          {isProxyAppId(app) && onModel && (
            <ArrowLeftRight size={14} aria-hidden />
          )}
          {isProxyAppId(app) && onModel
            ? tr("切换模型", "Switch model")
            : tr("管理连接", "Manage connection")}
        </Button>
      </div>
    </div>
  );
}

export function Overview({
  onOpen,
  onApp,
  onModel,
  onSelectClient,
  visibleApps,
  onSetup,
  onNetworkSettings,
  onOutboundSettings,
}: {
  onSetup?: () => void;
  onOutboundSettings?: () => void;
  onNetworkSettings?: () => void;
  onModel?: (app: AppId) => void;
  onSelectClient?: (id: ModelClientId) => void;
  onOpen: (page: GlobalPage) => void;
  onApp: (app: AppId) => void;
  visibleApps?: Partial<VisibleApps>;
}) {
  const { i18n } = useTranslation();
  const tr = (cn: string, en: string) =>
    i18n.language.startsWith("zh") ? cn : en;
  const cache = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const [diagnosticApp, setDiagnosticApp] = useState<AppId>("claude");
  const diagnostics = useRef<HTMLDetailsElement>(null);
  function diagnose(app: AppId) {
    setDiagnosticApp(app);
    const panel = diagnostics.current;
    if (!panel) return;
    panel.open = true;
    panel.querySelector("summary")?.focus({ preventScroll: true });
    panel.scrollIntoView?.({ block: "start" });
  }
  async function refresh() {
    if (refreshing || hasPendingMutation()) return;
    setRefreshing(true);
    try {
      // Read only visible status sources. Never replay probes or configuration writes.
      await cache.refetchQueries(
        {
          type: "active",
          predicate: ({ queryKey: [kind, name, detail] }) =>
            (kind === "network" &&
              (name === "snapshot" || name === "proxies")) ||
            (kind === "providers" && (!detail || detail === "readiness")) ||
            kind === "model-picker" ||
            kind === "proxyStatus" ||
            (kind === "usage" && name === "summary" && detail === "today"),
        },
        { cancelRefetch: false },
      );
    } finally {
      setRefreshing(false);
    }
  }
  const network = useQuery({
    queryKey: ["network", "snapshot"],
    queryFn: () => networkApi<NetworkSnapshot>("snapshot"),
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) => (query.state.status === "error" ? false : 5000),
  });
  const visibleClients = visibleClientIds(visibleApps);
  const visibleModelClients = useVisibleModelClients();
  const clientCount =
    visibleClients.length + (onSelectClient ? visibleModelClients.length : 0);
  const [showAllClients, setShowAllClients] = useState(false);
  const clientsOnPage = showAllClients
    ? visibleClients
    : visibleClients.slice(0, 4);
  const modelClientsOnPage = showAllClients
    ? visibleModelClients
    : visibleModelClients.slice(0, 4 - clientsOnPage.length);
  const snapshot = network.isError ? undefined : network.data;
  const running = snapshot?.runtime.phase === "running";
  const settings = snapshot?.catalog.settings;
  const profile = snapshot?.catalog.profiles.find(
    (item) => item.id === snapshot.catalog.active,
  );
  return (
    <>
      <AppPageHeader
        title={tr("工作台", "Workspace")}
        icon={<LayoutGrid className="h-5 w-5" />}
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={refresh}
              disabled={refreshing}
              aria-label={tr("刷新工作台状态", "Refresh workspace status")}
              title={tr("刷新工作台状态", "Refresh workspace status")}
              className="w-7 p-0"
            >
              <RefreshCw
                size={14}
                className={refreshing ? "animate-spin" : ""}
                aria-hidden
              />
            </Button>
            {onSetup && (
              <Button size="sm" onClick={onSetup}>
                <CirclePlus size={15} aria-hidden />
                {tr("接入引导", "Client setup")}
              </Button>
            )}
          </>
        }
      />
      <div className="workspace-page workspace-overview min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-6xl space-y-5">
          <WorkspaceStats snapshot={snapshot} onOpen={onOpen} />
          <section className="workspace-card workspace-connection">
            {snapshot ? (
              <NetworkHealth
                snapshot={snapshot}
                onManage={() => onOpen("network")}
                onSettings={onNetworkSettings}
              />
            ) : (
              <section className="workspace-health">
                <p role="status" className="flex-1 text-sm">
                  {network.isError
                    ? tr("网络状态暂不可用", "Network status unavailable")
                    : tr("正在读取网络状态…", "Reading network state…")}
                </p>
                {network.isError && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={network.isFetching}
                    onClick={() => void network.refetch()}
                  >
                    {tr("重试读取", "Retry")}
                  </Button>
                )}
              </section>
            )}
            <div className="workspace-grid">
              <section>
                <header className="workspace-section-header">
                  <h2>
                    <Globe size={16} aria-hidden />
                    {tr("当前网络", "Current network")}
                  </h2>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => onOpen("network")}
                  >
                    {tr("管理网络", "Manage network")}
                    <ChevronRight size={14} aria-hidden />
                  </Button>
                </header>
                {snapshot ? (
                  <NetworkQuickNode snapshot={snapshot} />
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {tr("等待网络状态", "Waiting for network state")}
                  </p>
                )}
              </section>
              <section>
                <header className="workspace-section-header">
                  <h2>
                    <Network size={16} aria-hidden />
                    {tr("连接方式", "Connection settings")}
                  </h2>
                  {onNetworkSettings && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={onNetworkSettings}
                    >
                      {tr("网络设置", "Network settings")}
                      <ChevronRight size={14} aria-hidden />
                    </Button>
                  )}
                </header>
                <dl className="workspace-connection-fields">
                  {[
                    [
                      tr("系统代理", "System proxy"),
                      !snapshot
                        ? "—"
                        : !running
                          ? tr("未生效", "Inactive")
                          : snapshot.runtime.proxyGuardTripped
                            ? tr(
                                "未接管 / 已被外部修改",
                                "Not owned / changed externally",
                              )
                            : snapshot.runtime.proxyGuardInspectionUnavailable
                              ? tr("暂时无法核对", "Status unavailable")
                              : snapshot.runtime.proxyGuardWaitingForNetwork
                                ? tr("等待网络确认", "Waiting for network")
                                : settings?.systemProxy
                                  ? snapshot.runtime.managed
                                    ? tr("由 Sivio 管理", "Managed by Sivio")
                                    : tr("未接管", "Not managed")
                                  : tr("未开启", "Off"),
                    ],
                    [
                      tr("代理模式", "Proxy mode"),
                      settings
                        ? ({
                            rule: tr("规则分流", "Rule routing"),
                            global: tr("全局代理", "Global proxy"),
                            direct: tr("直连", "Direct"),
                          }[settings.mode] ?? settings.mode)
                        : "—",
                    ],
                    [
                      tr("虚拟网卡 · TUN", "Virtual adapter · TUN"),
                      !snapshot
                        ? "—"
                        : running && (snapshot.runtime.tun ?? settings?.tun)
                          ? tr("已开启", "On")
                          : tr("未开启", "Off"),
                    ],
                    [
                      tr("AI 网关出站", "AI gateway outbound"),
                      snapshot
                        ? ({
                            direct: tr("直连", "Direct"),
                            "managed-network": tr(
                              "使用 Sivio 网络",
                              "Sivio network",
                            ),
                            "custom-proxy": tr("自定义代理", "Custom proxy"),
                          }[snapshot.catalog.outbound] ?? "—")
                        : "—",
                    ],
                  ].map(([label, value]) => (
                    <div key={label} className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="text-right">{value}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            </div>
            {snapshot && (
              <footer className="workspace-profile">
                <span>
                  {tr("当前配置", "Profile")} ·{" "}
                  <b>
                    {profile?.name ??
                      tr("尚未选择网络配置", "No network profile selected")}
                  </b>
                </span>
                {profile?.updated ? (
                  <span>
                    {tr("上次更新", "Last updated")} ·{" "}
                    {new Date(profile.updated * 1000).toLocaleString(
                      i18n.language,
                    )}
                  </span>
                ) : null}
                {profile?.lastError && (
                  <span className="workspace-profile-warning">
                    <TriangleAlert size={13} aria-hidden />
                    {tr(
                      "上次订阅更新失败",
                      "Last subscription update failed",
                    )}{" "}
                    · {profile.lastError}
                  </span>
                )}
              </footer>
            )}
          </section>
          <section>
            <header className="workspace-section-header">
              <h2>{tr("常用 AI 工具", "Everyday AI tools")}</h2>
              <Button variant="ghost" size="sm" onClick={() => onOpen("apps")}>
                {tr("安装与管理", "Install and manage")}
                <ChevronRight size={14} aria-hidden />
              </Button>
            </header>
            <div className="workspace-card">
              {!clientCount && (
                <p className="p-4 text-sm text-muted-foreground">
                  {tr(
                    "尚未选择常用工具，请通过安装与管理添加。",
                    "Choose your tools in Install and manage.",
                  )}
                </p>
              )}
              {clientsOnPage.map((app) => (
                <ClientRow
                  key={app}
                  app={app}
                  onApp={onApp}
                  onModel={onModel}
                  onDiagnose={diagnose}
                />
              ))}
              {onSelectClient &&
                modelClientsOnPage.map((client) => {
                  const { name } = MODEL_CLIENTS[client];
                  return (
                    <div key={client} className="workspace-client">
                      <div className="col-[1/-2] flex min-w-0 items-center gap-3">
                        <ModelClientGlyph client={client} size={28} />
                        <p className="truncate text-sm font-semibold">{name}</p>
                      </div>
                      <div className="workspace-client-action">
                        <Button
                          variant="outline"
                          size="sm"
                          aria-label={tr(
                            `管理 ${name} 的连接`,
                            `Manage ${name} connections`,
                          )}
                          onClick={() => onSelectClient(client)}
                        >
                          {tr("管理连接", "Manage connections")}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              {clientCount > 4 && (
                <button
                  className="workspace-client-more"
                  aria-expanded={showAllClients}
                  onClick={() => setShowAllClients(!showAllClients)}
                >
                  {showAllClients
                    ? tr("收起工具列表", "Show fewer tools")
                    : tr(
                        `展开其余 ${clientCount - 4} 个工具`,
                        `Show ${clientCount - 4} more tools`,
                      )}
                  <ChevronDown
                    aria-hidden
                    size={14}
                    className={showAllClients ? "rotate-180" : ""}
                  />
                </button>
              )}
            </div>
          </section>
          <WorkspaceReadinessDetails
            detailsRef={diagnostics}
            selection={{ app: diagnosticApp, onChange: setDiagnosticApp }}
            onManageProviders={onApp}
            onManageNetwork={
              onOutboundSettings ??
              onNetworkSettings ??
              (() => onOpen("network"))
            }
          />
        </div>
      </div>
    </>
  );
}
