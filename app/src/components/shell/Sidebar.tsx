import {
  MODEL_CLIENTS,
  ModelClientGlyph,
  useVisibleModelClients,
  type ModelClientId,
} from "@/components/models/modelClients";
import { visibleClientIds, clientCapabilityLabel } from "@/config/appConfig";
import { NetworkControl } from "@/components/network/NetworkRuntime";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  type ComponentType,
} from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { getVersion } from "@tauri-apps/api/app";
import {
  ArrowLeft,
  Cable,
  Activity,
  FileText,
  Shield,
  Plug,
  Terminal,
  BookOpen,
  ChartColumn,
  PanelLeft,
  Database,
  Folder,
  Globe,
  History,
  Info,
  KeyRound,
  Layers,
  LayoutGrid,
  ListFilter,
  Route,
  Server,
  Settings,
  SlidersHorizontal,
} from "lucide-react";
import {
  orderedMenuPages,
  useWorkspacePreferences,
} from "@/lib/desktopPreferences";
import type { AppId } from "@/lib/api";
import type { VisibleApps } from "@/types";
import type { GlobalPage, SettingsSection, View } from "@/lib/navigation";
import {
  NETWORK_TABS,
  type Domain,
  type NetworkTab,
  isAppPage,
} from "@/lib/navigation";
import { SkillsIcon } from "@/components/BrandIcons";
import { useUpdate } from "@/contexts/UpdateContext";
import { sidebarWidth, useSidebarCollapsed } from "@/hooks/useSidebarCollapsed";
import { useSidebarStatus, type AppNavStatus } from "@/hooks/useSidebarStatus";
import { fmtUsd } from "@/components/usage/format";
import { HoverTip } from "@/components/ui/hover-tip";
import { DRAG_REGION_ATTR, DRAG_REGION_STYLE } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { APP_DISPLAY_NAME, AppGlyph } from "./AppGlyph";

const NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

type IconComponent = ComponentType<{ className?: string }>;

interface SidebarProps {
  domain: Domain;
  networkTab: NetworkTab;
  onSelectNetworkTab: (tab: NetworkTab) => void;
  onSelectDomain: (domain: Domain) => void;
  activeApp: AppId;
  view: View;
  visibleApps: VisibleApps;
  settingsSection: SettingsSection;
  onSelectApp: (app: AppId) => void;
  modelClient?: ModelClientId;
  onSelectClient?: (client: ModelClientId) => void;
  onSelectPage: (page: GlobalPage | "settings") => void;
  onSelectSettingsSection: (section: SettingsSection) => void;
  onExitSettings: () => void;
  /** 打开了「启动时检查应用更新」并且查到了新版本 */
  appsUpdateAvailable?: boolean;
  onResumeSetup?: () => void;
}

type DirectoryProps = SidebarProps & { collapsed: boolean };

// Share one preferences query and one pair of native event listeners across the directory.
const DirectoryPreferences = createContext<ReturnType<
  typeof useWorkspacePreferences
> | null>(null);

/**
 * 主导航（v7）：顶条 44 → 应用列表（唯一滚动的区域）→ 全局 6 项（贴底）→ 底栏「应用 · 设置」。
 * 进入设置后整条侧栏换成设置目录。收起时是 72px 的图标轨；
 * 展开 / 收起时宽度一步到位，边缘的滑动由盖板的 transform 动画画出（见 useSidebarCollapsed），文字不换行、被裁掉而不是挤成两行。
 * 收起时各行只剩图标，名字由 HoverTip 从右侧报；展开时文字可见，不再挂提示。
 */
export function Sidebar(props: SidebarProps) {
  const { t, i18n } = useTranslation();
  const navRef = useRef<HTMLElement>(null);
  const { collapsed, toggle } = useSidebarCollapsed(navRef);
  const preferences = useWorkspacePreferences();
  const { view } = props;
  const inSettings = view === "settings";

  return (
    <DirectoryPreferences.Provider value={preferences}>
      <nav
        ref={navRef}
        data-testid="secondary-navigation"
        data-domain={inSettings ? "settings" : props.domain}
        aria-label={t("nav.mainLabel")}
        className={cn(
          "sivio-directory relative flex h-full shrink-0 flex-col overflow-hidden whitespace-nowrap border-e bg-sidebar text-body text-fg-1",
        )}
        style={{ width: sidebarWidth(collapsed) }}
      >
        <a
          href="#content-area"
          className="absolute -start-[999px] top-2 z-10 rounded-control bg-surface px-2 py-1 text-caption shadow-v7-sm focus:start-2"
        >
          {t("nav.skipToContent")}
        </a>
        <SidebarTopBar
          collapsed={collapsed}
          onToggle={toggle}
          domain={props.domain}
          inSettings={inSettings}
        />
        {props.onResumeSetup && (
          <div className="shrink-0 border-b border-border pb-2">
            <NavItem
              collapsed={collapsed}
              selected={false}
              icon={Cable}
              label={
                i18n.language.startsWith("zh") ? "继续接入" : "Resume setup"
              }
              onClick={props.onResumeSetup}
            />
          </div>
        )}
        {inSettings ? (
          <SettingsDirectory {...props} collapsed={collapsed} />
        ) : props.domain !== "model" ? (
          <DomainDirectory {...props} collapsed={collapsed} />
        ) : (
          <MainDirectory {...props} collapsed={collapsed} />
        )}
      </nav>
    </DirectoryPreferences.Provider>
  );
}

function SidebarTopBar({
  collapsed,
  onToggle,
  domain,
  inSettings,
}: {
  collapsed: boolean;
  onToggle: () => void;
  domain: Domain;
  inSettings: boolean;
}) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const label = collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar");
  const title = inSettings
    ? t("nav.settings")
    : {
        overview: zh ? "概览" : "Overview",
        network: zh ? "网络" : "Network",
        model: zh ? "模型" : "Models",
      }[domain];
  const caption = {
    overview: zh ? "你的工作台" : "Your workspace",
    network: zh ? "连接与流量管理" : "Connections and traffic",
    model: zh ? "AI 工具与资源" : "AI tools and resources",
  }[domain];
  return (
    <div
      className={cn(
        "flex h-20 shrink-0 items-center gap-2 px-4",
        collapsed && "justify-center px-0",
      )}
      {...DRAG_REGION_ATTR}
      style={DRAG_REGION_STYLE as React.CSSProperties}
    >
      {!collapsed && (
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold">{title}</h2>
          <p className="mt-1 text-caption text-fg-3">
            {inSettings ? (zh ? "全局偏好" : "App preferences") : caption}
          </p>
        </div>
      )}
      <HoverTip content={label} side="right">
        <button
          type="button"
          onClick={onToggle}
          aria-label={label}
          aria-expanded={!collapsed}
          style={NO_DRAG}
          className="sivio-directory-toggle flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-fg-2 hover:bg-subtle"
        >
          <PanelLeft className="h-[17px] w-[17px]" aria-hidden />
        </button>
      </HoverTip>
    </div>
  );
}

function DomainDirectory({
  domain,
  networkTab,
  onSelectNetworkTab,
  onSelectDomain,
  onSelectPage,
  collapsed,
}: DirectoryProps) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const icons = [
    LayoutGrid,
    FileText,
    Activity,
    Globe,
    Shield,
    Plug,
    Terminal,
    Activity,
    Settings,
  ];
  const english = [
    "Home",
    "Subscriptions",
    "Traffic",
    "Nodes",
    "Rules",
    "Connections",
    "Logs",
    "Diagnostics",
    "Network settings",
  ];
  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden">
        {domain === "network" ? (
          NETWORK_TABS.map((tab, i) => (
            <NavItem
              key={tab}
              collapsed={collapsed}
              selected={networkTab === tab}
              icon={icons[i]}
              label={zh ? (tab === "设置" ? "网络设置" : tab) : english[i]}
              onClick={() => onSelectNetworkTab(tab)}
            />
          ))
        ) : (
          <>
            <NavItem
              collapsed={collapsed}
              selected
              icon={LayoutGrid}
              label={zh ? "工作台" : "Workspace"}
              onClick={() => onSelectDomain("overview")}
            />
            {!collapsed && (
              <div className="mb-2 mt-6 px-4 text-caption text-fg-3">
                {zh ? "快速访问" : "Quick access"}
              </div>
            )}
            <NavItem
              collapsed={collapsed}
              selected={false}
              icon={Globe}
              label={zh ? "管理网络" : "Manage network"}
              onClick={() => onSelectDomain("network")}
            />
            <NavItem
              collapsed={collapsed}
              selected={false}
              icon={Layers}
              label={zh ? "管理模型" : "Manage models"}
              onClick={() => onSelectDomain("model")}
            />
            <NavItem
              collapsed={collapsed}
              selected={false}
              icon={ListFilter}
              label={t("nav.modelPicker")}
              onClick={() => onSelectPage("modelPicker")}
            />
            <NavItem
              collapsed={collapsed}
              selected={false}
              icon={History}
              label={t("nav.sessions")}
              onClick={() => onSelectPage("sessions")}
            />
            <NavItem
              collapsed={collapsed}
              selected={false}
              icon={ChartColumn}
              label={t("nav.usage")}
              onClick={() => onSelectPage("usage")}
            />
          </>
        )}
      </div>
      {domain === "network" && <NetworkControl collapsed={collapsed} />}
      <div className="border-t border-border py-3">
        <NavItem
          collapsed={collapsed}
          selected={false}
          icon={Settings}
          label={t("nav.settings")}
          onClick={() => onSelectPage("settings")}
        />
      </div>
    </>
  );
}

// ─── 主目录 ────────────────────────────────────────────────────────────────

function MainDirectory({
  collapsed,
  activeApp,
  view,
  visibleApps,
  onSelectApp,
  modelClient,
  onSelectClient,
  onSelectPage,
  appsUpdateAvailable = false,
}: DirectoryProps) {
  const { t } = useTranslation();
  const preferences = useContext(DirectoryPreferences)!;
  const { hasUpdate } = useUpdate();
  const { appStatus, todayCost, authNeedsAttention } = useSidebarStatus();
  const apps = visibleClientIds(visibleApps);
  const clients = useVisibleModelClients();
  const onAppPage = isAppPage(view);
  const directory = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const scroll = directory.current;
    if (!scroll) return;
    const revealSelection = () => {
      const button = scroll.querySelector<HTMLButtonElement>(
        'button[aria-current="page"]',
      );
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const container = scroll.getBoundingClientRect();
      if (rect.top < container.top || rect.bottom > container.bottom)
        button.scrollIntoView?.({ block: "center" });
    };
    revealSelection();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(revealSelection);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [view, activeApp, modelClient, collapsed, apps.length, clients.length]);

  const todayLabel =
    todayCost > 0
      ? t("nav.todayCost", { cost: fmtUsd(todayCost, 2) })
      : undefined;

  const globals: {
    page: GlobalPage;
    label: string;
    icon: IconComponent;
    trailing?: string;
    alert?: string;
  }[] = [
    { page: "mcp", label: "MCP", icon: Server },
    { page: "skills", label: "Skills", icon: SkillsIcon },
    { page: "prompts", label: t("nav.prompts"), icon: BookOpen },
    { page: "sessions", label: t("nav.sessions"), icon: History },
    {
      page: "auth",
      label: t("nav.auth"),
      icon: KeyRound,
      alert: authNeedsAttention ? t("nav.authNeedsReauth") : undefined,
    },
    {
      page: "usage",
      label: t("nav.usage"),
      icon: ChartColumn,
      trailing: todayLabel,
    },
  ];

  const isGlobalSelected = (page: GlobalPage) =>
    view === page || (page === "skills" && view === "skillsDiscovery");

  return (
    <>
      <div
        ref={directory}
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden pb-2 pt-0.5",
          // 图标轨只有 72 宽，放不下滚动条
          collapsed && "no-scrollbar",
        )}
      >
        <div
          role="group"
          aria-label={t("modelHub.management")}
          className="mb-3 flex shrink-0 flex-col border-b border-border pb-3"
        >
          {!collapsed && (
            <p className="mb-2 px-4 text-caption text-fg-3">
              {t("modelHub.management")}
            </p>
          )}
          <NavItem
            collapsed={collapsed}
            selected={view === "modelConnections"}
            icon={Cable}
            label={t("nav.modelConnections")}
            onClick={() => onSelectPage("modelConnections")}
          />
          <NavItem
            collapsed={collapsed}
            selected={view === "modelPicker"}
            icon={ListFilter}
            label={t("nav.modelPicker")}
            onClick={() => onSelectPage("modelPicker")}
          />
          <NavItem
            collapsed={collapsed}
            selected={view === "routingGroups"}
            icon={Route}
            label={t("nav.routingGroups")}
            onClick={() => onSelectPage("routingGroups")}
          />
          <NavItem
            collapsed={collapsed}
            selected={view === "routeDecisions"}
            icon={Route}
            label={t("nav.routeDecisions")}
            onClick={() => onSelectPage("routeDecisions")}
          />
        </div>
        {!collapsed && (
          <p className="mb-2 px-4 text-caption text-fg-3">
            {t("nav.appsGroup")}
            {onSelectClient && (
              <span className="ms-2 tabular-nums">
                {apps.length + clients.length}
              </span>
            )}
          </p>
        )}
        <div
          role="group"
          aria-label={t("nav.appsGroup")}
          className="flex shrink-0 flex-col"
        >
          {apps.map((app) => (
            <AppNavItem
              key={app}
              app={app}
              collapsed={collapsed}
              selected={onAppPage && activeApp === app}
              status={appStatus(app)}
              onSelect={() => onSelectApp(app)}
            />
          ))}
          {onSelectClient &&
            clients.map((client) => {
              const name = MODEL_CLIENTS[client].name;
              const selected =
                view === "clientModels" && modelClient === client;
              const button = (
                <button
                  key={client}
                  type="button"
                  onClick={() => onSelectClient(client)}
                  aria-label={name}
                  aria-current={selected ? "page" : undefined}
                  className={cn(
                    "flex shrink-0 items-center rounded-control transition-colors hover:bg-subtle",
                    collapsed
                      ? "mx-auto h-8 w-12 justify-center"
                      : "mx-2 h-7 min-w-0 gap-2 px-2 text-start",
                    selected && "bg-selected font-medium hover:bg-selected",
                  )}
                >
                  <ModelClientGlyph
                    client={client}
                    size={collapsed ? 20 : 16}
                  />
                  {!collapsed && <span className="truncate">{name}</span>}
                </button>
              );
              return collapsed ? (
                <HoverTip key={client} content={name} side="right">
                  {button}
                </HoverTip>
              ) : (
                button
              );
            })}
        </div>
      </div>

      <div
        className={cn(
          "h-px shrink-0 bg-border",
          collapsed ? "mx-[18px] my-1.5" : "mx-4 mb-1.5 mt-0.5",
        )}
      />

      <div className="flex shrink-0 flex-col">
        {orderedMenuPages(preferences.menuOrder)
          .flatMap((page) => globals.filter((item) => item.page === page))
          .map((item) => (
            <NavItem
              key={item.page}
              collapsed={collapsed}
              selected={isGlobalSelected(item.page)}
              icon={item.icon}
              label={item.label}
              trailing={item.trailing}
              alert={item.alert}
              onClick={() => onSelectPage(item.page)}
            />
          ))}
      </div>

      {/* 和上面那条分隔线同样缩进、上下各留 6px，选中的最后一项不会贴着线 */}
      <div
        className={cn(
          "my-1.5 h-px shrink-0 bg-border",
          collapsed ? "mx-[18px]" : "mx-4",
        )}
      />

      <div
        className={cn(
          "flex shrink-0 pb-2",
          // 收起时竖排，和上面全局项一样无间隙
          collapsed ? "flex-col" : "gap-1 px-2",
        )}
      >
        <NavItem
          collapsed={collapsed}
          compact={!collapsed}
          selected={view === "apps"}
          icon={LayoutGrid}
          label={t("nav.apps")}
          title={
            appsUpdateAvailable ? t("nav.appsHasUpdate") : t("nav.appsTitle")
          }
          dot={appsUpdateAvailable}
          onClick={() => onSelectPage("apps")}
        />
        <NavItem
          collapsed={collapsed}
          compact={!collapsed}
          selected={false}
          icon={Settings}
          label={t("nav.settings")}
          title={hasUpdate ? t("nav.settingsHasUpdate") : t("nav.settings")}
          dot={hasUpdate}
          dotTone="success"
          onClick={() => onSelectPage("settings")}
        />
      </div>
    </>
  );
}

function modeTag(
  status: AppNavStatus,
  t: (key: string) => string,
): { label: string; className: string } | null {
  if (status.mapping) {
    return {
      label: t("nav.mode.mapping"),
      className: "bg-route-soft text-route-text",
    };
  }
  if (status.mode === "route") {
    return {
      label: t("nav.mode.route"),
      className: "bg-route-soft text-route-text",
    };
  }
  if (status.mode === "stack") {
    return {
      label: t("nav.mode.stack"),
      className: "bg-stack-soft text-stack-text",
    };
  }
  return null;
}

function AppNavItem({
  app,
  collapsed,
  selected,
  status,
  onSelect,
}: {
  app: AppId;
  collapsed: boolean;
  selected: boolean;
  status: AppNavStatus;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const { i18n } = useTranslation();
  const capability = clientCapabilityLabel(app, i18n.language.startsWith("zh"));
  const name = APP_DISPLAY_NAME[app];
  const tag = modeTag(status, t);
  const modeName = status.mapping
    ? t("nav.mode.mappingFull")
    : status.mode === "route"
      ? t("nav.mode.route")
      : status.mode === "stack"
        ? t("nav.mode.stack")
        : null;
  const tip = status.alert
    ? `${name} · ${t("nav.needsAttention")}`
    : modeName
      ? `${name} · ${modeName}`
      : name;
  const badgeBg = selected ? "bg-selected" : "bg-sidebar";

  if (collapsed) {
    const marker = status.alert
      ? { className: "bg-danger text-action-fg", icon: AlertGlyph }
      : status.mode === "stack"
        ? { className: "bg-stack-solid text-stack-on", icon: Layers }
        : status.mode === "route" || status.mapping
          ? { className: "bg-route-solid text-route-on", icon: Route }
          : null;
    return (
      <HoverTip content={tip} side="right" disableHoverableContent>
        <button
          type="button"
          onClick={onSelect}
          aria-label={tip}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "mx-auto flex h-8 w-12 shrink-0 items-center justify-center rounded-control transition-colors hover:bg-subtle",
            selected && "bg-selected hover:bg-selected",
          )}
        >
          <span className="relative flex">
            <AppGlyph app={app} size={20} badgeClassName={badgeBg} />
            {marker && (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute -end-[7px] -top-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full border-2",
                  selected ? "border-selected" : "border-sidebar",
                  marker.className,
                )}
              >
                <marker.icon className="h-2 w-2" strokeWidth={3} />
              </span>
            )}
          </span>
        </button>
      </HoverTip>
    );
  }

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected ? "page" : undefined}
      className={cn(
        "mx-2 flex h-7 min-w-0 self-stretch shrink-0 items-center gap-2 rounded-control px-2 text-start transition-colors hover:bg-subtle",
        selected && "bg-selected font-medium hover:bg-selected",
      )}
    >
      <AppGlyph app={app} size={16} badgeClassName={badgeBg} />
      <span className="min-w-0 flex-1 truncate" title={capability}>
        {name}
      </span>
      {status.alert ? (
        <span
          role="img"
          aria-label={t("nav.needsAttention")}
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger"
        />
      ) : (
        // 选中的应用不再显示模式标签：页头下面的模式行已经写明
        tag &&
        !selected && (
          <span
            className={cn(
              "h-[18px] whitespace-nowrap rounded-full px-1.5 text-badge leading-[18px]",
              tag.className,
            )}
          >
            {tag.label}
          </span>
        )
      )}
    </button>
  );
}

function AlertGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={3.5}
      strokeLinecap="round"
      className={className}
    >
      <path d="M12 4v10" />
      <path d="M12 20h.01" />
    </svg>
  );
}

function NavItem({
  collapsed,
  compact = false,
  selected,
  icon: Icon,
  label,
  title,
  trailing,
  alert,
  dot = false,
  dotTone = "neutral",
  endDot = false,
  onClick,
}: {
  collapsed: boolean;
  /** 底栏两格并排：宽度由父级平分 */
  compact?: boolean;
  selected: boolean;
  icon: IconComponent;
  label: string;
  title?: string;
  trailing?: string;
  /** 红点：需要处理，内容是给读屏的说明 */
  alert?: string;
  /** 圆点：有更新 */
  dot?: boolean;
  /** 工具更新用中性色（很多人不想追新）；Sivio 自己的更新用绿色，和工具更新分开 */
  dotTone?: "neutral" | "success";
  /** 圆点放在行尾（设置目录里的「关于」），而不是图标角上 */
  endDot?: boolean;
  onClick: () => void;
}) {
  const preferences = useContext(DirectoryPreferences)!;
  const ring = selected ? "border-selected" : "border-sidebar";
  const dotFill = dotTone === "success" ? "bg-success" : "bg-fg-1";
  const accessibleName = [label, trailing, alert].filter(Boolean).join(" · ");
  const glyph = (size: number) => (
    <span
      aria-hidden="true"
      className={cn(
        "sivio-directory-icon relative flex shrink-0",
        preferences.menuIcon === "colorful" ? "text-primary" : "text-fg-2",
      )}
    >
      <Icon className={size === 20 ? "h-5 w-5" : "h-[18px] w-[18px]"} />
      {dot && (collapsed || !endDot) && (
        <span
          className={cn(
            "absolute -end-1 -top-[3px] h-2.5 w-2.5 rounded-full border-2",
            dotFill,
            ring,
          )}
        />
      )}
      {collapsed && alert && (
        <span
          className={cn(
            "absolute -end-[7px] -top-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full border-2 bg-danger text-action-fg",
            ring,
          )}
        >
          <AlertGlyph className="h-2 w-2" />
        </span>
      )}
    </span>
  );

  if (collapsed) {
    return (
      <HoverTip
        content={title ?? accessibleName}
        side="right"
        disableHoverableContent
      >
        <button
          type="button"
          onClick={onClick}
          aria-label={title ?? accessibleName}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "mx-auto flex h-8 w-12 shrink-0 items-center justify-center rounded-control transition-colors hover:bg-subtle",
            selected && "bg-selected hover:bg-selected",
          )}
        >
          {glyph(20)}
        </button>
      </HoverTip>
    );
  }

  // 展开时名字可见；只有 title 比名字多说了点什么（如「有可用更新」）才挂提示
  return (
    <HoverTip
      content={title !== label ? title : undefined}
      side={compact ? "top" : "right"}
      disableHoverableContent
    >
      <button
        type="button"
        onClick={onClick}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "flex h-7 shrink-0 items-center gap-2 rounded-control px-2 text-start transition-colors hover:bg-subtle",
          compact ? "min-w-0 flex-1" : "mx-2 min-w-0 self-stretch",
          selected && "bg-selected font-medium hover:bg-selected",
        )}
      >
        {preferences.menuIcon !== "disable" && glyph(18)}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {trailing && (
          <span className="shrink-0 text-caption tabular-nums text-fg-3">
            {trailing}
          </span>
        )}
        {alert && (
          <span
            role="img"
            aria-label={alert}
            title={alert}
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger"
          />
        )}
        {dot && endDot && (
          <span
            aria-hidden="true"
            className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotFill)}
          />
        )}
      </button>
    </HoverTip>
  );
}

// ─── 设置目录 ──────────────────────────────────────────────────────────────

const SETTINGS_ITEMS: { section: SettingsSection; icon: IconComponent }[] = [
  { section: "general", icon: SlidersHorizontal },
  { section: "appConfig", icon: Folder },
  { section: "routing", icon: Route },
  { section: "network", icon: Globe },
  { section: "data", icon: Database },
  { section: "about", icon: Info },
];

function SettingsDirectory({
  collapsed,
  settingsSection,
  onSelectSettingsSection,
  onExitSettings,
}: DirectoryProps) {
  const { t } = useTranslation();
  const { hasUpdate } = useUpdate();
  const { data: version } = useQuery({
    queryKey: ["app-version"],
    queryFn: () => getVersion(),
    staleTime: Infinity,
  });

  return (
    <>
      {collapsed ? (
        <NavItem
          collapsed
          selected={false}
          icon={ArrowLeft}
          label={t("nav.back")}
          onClick={onExitSettings}
        />
      ) : (
        <button
          type="button"
          onClick={onExitSettings}
          className="mx-2 flex h-7 min-w-0 self-stretch shrink-0 items-center gap-2 rounded-control px-2 text-start text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
        >
          <ArrowLeft className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
          {t("nav.back")}
        </button>
      )}
      {!collapsed && (
        <div className="mt-3 px-4 pb-1 text-badge text-fg-3">
          {t("nav.settings")}
        </div>
      )}
      <div
        role="group"
        aria-label={t("nav.settings")}
        className={cn("flex min-h-0 flex-1 flex-col", collapsed && "mt-2")}
      >
        {SETTINGS_ITEMS.map(({ section, icon }) => (
          <NavItem
            key={section}
            collapsed={collapsed}
            selected={settingsSection === section}
            icon={icon}
            label={t(`settings.sections.${section}`)}
            dot={section === "about" && hasUpdate}
            dotTone="success"
            endDot
            title={
              section === "about" && hasUpdate
                ? t("nav.settingsHasUpdate")
                : undefined
            }
            onClick={() => onSelectSettingsSection(section)}
          />
        ))}
      </div>
      {!collapsed && version && (
        <div className="shrink-0 px-4 pb-4 text-caption text-fg-3">
          Sivio v{version}
        </div>
      )}
    </>
  );
}

export type { SidebarProps };
