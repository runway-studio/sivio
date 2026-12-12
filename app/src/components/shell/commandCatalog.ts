import {
  MODEL_CLIENT_IDS,
  MODEL_CLIENTS,
  type ModelClientId,
} from "@/components/models/modelClients";
import { useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  Cable,
  ChartColumn,
  Compass,
  History,
  KeyRound,
  LayoutDashboard,
  ListFilter,
  Network,
  PanelsTopLeft,
  Puzzle,
  Route,
  Server,
  Settings,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import { APP_IDS, PROXY_APP_IDS, getAppLabel } from "@/config/appConfig";
import type { AppId } from "@/lib/api";
import type { GlobalPage } from "@/lib/navigation";
import { providersQueryOptions, type ProvidersQueryData } from "@/lib/query";
import { modelHubApi, type ModelCatalog } from "@/lib/api/model-hub";
import { sessionsApi } from "@/lib/api/sessions";
import { redactFrontendLogText } from "@/lib/frontendLogger";
import { networkApi } from "@/components/network/networkApi";
import { APP_DISPLAY_NAME } from "./AppGlyph";

export type CommandTarget =
  | { kind: "app"; app: AppId }
  | { kind: "client"; client: ModelClientId }
  | { kind: "page"; page: GlobalPage | "settings" }
  | { kind: "model"; app: AppId; providerId: string; model: string }
  | { kind: "node"; name: string }
  | { kind: "session"; providerId: string; sessionId: string };

export const scopes = {
  pages: ["导航", "Navigation"],
  clients: ["客户端", "Clients"],
  providers: ["供应商", "Providers"],
  models: ["模型", "Models"],
  nodes: ["节点", "Nodes"],
  sessions: ["最近会话", "Recent sessions"],
} as const;
export type Scope = keyof typeof scopes;

export interface CommandEntry {
  id: string;
  label: string;
  keywords: string;
  group: string;
  target: CommandTarget;
  icon?: LucideIcon;
  detail?: string;
  searchText?: string;
}

const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
function index(group: Scope, entry: Omit<CommandEntry, "group">): CommandEntry {
  return {
    ...entry,
    group,
    searchText: normalize(
      `${entry.label} ${entry.detail ?? ""} ${entry.keywords} ${scopes[group].join(" ")}`,
    ),
  };
}

export function searchCommands(
  entries: CommandEntry[],
  query: string,
  limit: number,
) {
  if (limit <= 0) return [];
  const words = normalize(query).trim().split(/\s+/);
  if (!words[0]) return entries.slice(0, limit);
  const matches: CommandEntry[] = [];
  for (const entry of entries) {
    const text =
      entry.searchText ?? normalize(`${entry.label} ${entry.keywords}`);
    if (words.every((word) => text.includes(word))) matches.push(entry);
    if (matches.length >= limit) break;
  }
  return matches;
}

const pages: [GlobalPage | "settings", string, string, LucideIcon, string?][] =
  [
    ["overview", "概览", "Overview", LayoutDashboard, "工作台 workspace"],
    ["modelPicker", "模型选择", "Model picker", ListFilter, "models"],
    ["network", "网络", "Network", Network, "代理 proxy"],
    [
      "modelConnections",
      "连接总览",
      "Connection overview",
      Cable,
      "网关 gateway",
    ],
    ["routingGroups", "路由组", "Routing groups", Route, "route"],
    [
      "routeDecisions",
      "路由决策记录",
      "Route decisions",
      Waypoints,
      "routing history",
    ],
    ["usage", "用量统计", "Usage", ChartColumn, "费用 cost tokens"],
    ["auth", "授权中心", "Authorization", KeyRound, "登录 login"],
    ["mcp", "MCP", "MCP", Server, "服务器 servers"],
    ["skills", "Skills", "Skills", Puzzle, "已安装技能 installed"],
    ["skillsDiscovery", "发现 Skills", "Discover skills", Compass, "发现技能"],
    ["prompts", "提示词", "Prompts", BookOpen],
    ["sessions", "会话", "Sessions", History, "历史 history"],
    ["apps", "安装与管理", "Install and manage", PanelsTopLeft, "应用 apps"],
    ["settings", "设置", "Settings", Settings, "偏好 preferences"],
  ];

const clients = [
  ...APP_IDS.map((app) =>
    index("clients", {
      id: `app:${app}`,
      label: APP_DISPLAY_NAME[app],
      keywords: app,
      target: { kind: "app", app },
    }),
  ),
  ...MODEL_CLIENT_IDS.map((client) =>
    index("clients", {
      id: "client:" + client,
      label: MODEL_CLIENTS[client].name,
      keywords:
        client + " " + (client === "dsh" ? "深度求索 deepseek harness" : ""),
      target: { kind: "client", client },
    }),
  ),
];

// Some providers derive a title from the first user message. Drop additional
// lines and redact before clipping: a credential may cross the display limit.
// Hide oversized lines rather than running regexes on unbounded prompt text
// or cutting a credential in half before it can be recognized.
function sessionTitle(title: string) {
  const line = title.slice(0, 513).split(/[\r\n\u2028\u2029]/, 1)[0];
  if (line.length > 512) return "[REDACTED]";
  return redactFrontendLogText(line.trim().normalize("NFKC")).slice(0, 160);
}

// Keep only the sanitized label and navigation metadata in the query cache.
async function sessionTitles() {
  const sessions = await sessionsApi.list();
  return sessions
    .filter((s) => s.title?.slice(0, 160).trim())
    .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
    .slice(0, 100)
    .map(({ providerId, sessionId, title }) =>
      index("sessions", {
        id: `session:${providerId}:${sessionId}`,
        label: sessionTitle(title!) || "[REDACTED]",
        keywords: providerId,
        detail: getAppLabel(providerId),
        target: { kind: "session", providerId, sessionId },
      }),
    );
}
async function nodeNames() {
  const result = await networkApi<{ proxies: Record<string, unknown> }>(
    "controller",
    {
      method: "GET",
      path: "/proxies",
    },
  );
  return Object.keys(result.proxies ?? {}).map((name) =>
    index("nodes", {
      id: `node:${name}`,
      label: name.slice(0, 160),
      keywords: "代理 proxy",
      target: { kind: "node", name },
    }),
  );
}

/** Mounted by the open dialog only. Stable select functions index each changed catalog independently. */
export function useCommandCatalog(zh: boolean) {
  const navigation = useMemo(
    () =>
      pages.map(([page, cn, en, icon, aliases]) =>
        index("pages", {
          id: `page:${page}`,
          label: zh ? cn : en,
          icon,
          keywords: `${cn} ${en} ${aliases ?? ""}`,
          target: { kind: "page", page },
        }),
      ),
    [zh],
  );
  const providerQueries = useMemo(
    () =>
      APP_IDS.map((app) => ({
        ...providersQueryOptions(app),
        staleTime: 5000,
        select: ({ providers, readError }: ProvidersQueryData) => ({
          readError,
          entries: Object.values(providers).map((p) =>
            index("providers", {
              id: `provider:${app}:${p.id}`,
              label: p.name.slice(0, 160),
              detail: APP_DISPLAY_NAME[app],
              keywords: app,
              target: { kind: "app", app },
            }),
          ),
        }),
      })),
    [],
  );
  const modelQueries = useMemo(
    () =>
      PROXY_APP_IDS.map((app) => ({
        queryKey: ["model-picker", app],
        queryFn: () => modelHubApi.catalog(app),
        staleTime: 5000,
        select: ({ providers }: ModelCatalog) =>
          providers.flatMap((p) =>
            p.disabled
              ? []
              : p.models.map((model) =>
                  index("models", {
                    id: `model:${app}:${p.id}:${model}`,
                    label: `${p.name.slice(0, 80)} · ${model.slice(0, 160)}`,
                    keywords: app,
                    detail: APP_DISPLAY_NAME[app],
                    target: { kind: "model", app, providerId: p.id, model },
                  }),
                ),
          ),
      })),
    [],
  );
  const providers = useQueries({ queries: providerQueries });
  const catalogs = useQueries({ queries: modelQueries });
  const sessions = useQuery({
    queryKey: ["command-session-titles"],
    queryFn: sessionTitles,
    staleTime: 30000,
  });
  const nodes = useQuery({
    queryKey: ["command-node-names"],
    queryFn: nodeNames,
    retry: false,
    staleTime: 5000,
  });
  const loading = {
    pages: false,
    clients: false,
    providers: providers.some((q) => q.isFetching),
    models: catalogs.some((q) => q.isFetching),
    nodes: nodes.isFetching,
    sessions: sessions.isFetching,
  };
  const failures = {
    pages: [],
    clients: [],
    providers: providers.filter((q) => q.isError || q.data?.readError),
    models: catalogs.filter((q) => q.isError),
    nodes: nodes.isError ? [nodes] : [],
    sessions: sessions.isError ? [sessions] : [],
  };
  const entries = {
    pages: navigation,
    clients,
    providers: providers.flatMap((q) => q.data?.entries ?? []),
    models: catalogs.flatMap((q) => q.data ?? []),
    nodes: nodes.data ?? [],
    sessions: sessions.data ?? [],
  };
  return { entries, loading, failures };
}
