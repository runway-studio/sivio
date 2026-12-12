import { useQueries } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  Activity,
  Boxes,
  Globe,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { APP_IDS } from "@/config/appConfig";
import { providersQueryOptions } from "@/lib/query";
import { useProxyRunningQuery } from "@/lib/query/proxy";
import { useUsageSummary } from "@/lib/query/usage";
import {
  defaultDesktopPreferences,
  useDesktopPreferences,
} from "@/lib/desktopPreferences";
import { coreStatusLabel } from "@/lib/workspaceReadiness";
import type { GlobalPage } from "@/lib/navigation";
import type { NetworkSnapshot } from "@/components/network/networkTypes";

function ProviderCount() {
  const providers = useQueries({
    queries: APP_IDS.map((app) => ({
      ...providersQueryOptions(app),
      staleTime: 5000,
    })),
  });
  if (
    providers.some(
      (query) => query.isError || !query.data || query.data.readError,
    )
  )
    return <>—</>;
  return (
    <>
      {providers.reduce(
        (sum, query) => sum + Object.keys(query.data!.providers).length,
        0,
      )}
    </>
  );
}

function RouterStatus({ zh }: { zh: boolean }) {
  const proxy = useProxyRunningQuery();
  return (
    <>
      {proxy.isError || proxy.data === undefined
        ? "—"
        : coreStatusLabel(proxy.data ? "running" : "stopped", zh)}
    </>
  );
}

function TodayUsage({ zh }: { zh: boolean }) {
  const usage = useUsageSummary({ preset: "today" });
  if (usage.isError)
    return <small>{zh ? "统计暂不可用" : "Statistics unavailable"}</small>;
  const format = (value?: number) => value?.toLocaleString() ?? "—";
  return (
    <>
      <span>
        {format(usage.data?.totalRequests)}{" "}
        <small>{zh ? "次请求" : "requests"}</small>
      </span>
      <span>
        {format(usage.data?.realTotalTokens)} <small>tokens</small>
      </span>
    </>
  );
}

/** Mount the queries only for the summaries enabled in desktop preferences. */
export function WorkspaceStats({
  snapshot,
  onOpen,
}: {
  snapshot?: NetworkSnapshot;
  onOpen: (page: GlobalPage) => void;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const prefs = useDesktopPreferences();
  const cards =
    prefs.data?.preferences?.homeCards ??
    (prefs.isPending ? [] : defaultDesktopPreferences.homeCards);
  if (!cards.length) return null;
  const item = (
    id: (typeof cards)[number],
    label: string,
    Icon: LucideIcon,
    target: GlobalPage,
    value: ReactNode,
  ) =>
    cards.includes(id) && (
      <button
        className="workspace-metric"
        data-metric={id}
        onClick={() => onOpen(target)}
      >
        <span>
          <Icon size={15} aria-hidden />
          {label}
        </span>
        <strong>{value}</strong>
      </button>
    );
  return (
    <section
      className="workspace-card workspace-stats"
      aria-label={zh ? "运行概览" : "Status at a glance"}
    >
      {item(
        "network",
        zh ? "网络内核" : "Network core",
        Globe,
        "network",
        coreStatusLabel(snapshot?.runtime.phase, zh, !snapshot),
      )}
      {item(
        "router",
        zh ? "AI 路由服务" : "AI router",
        Waypoints,
        "modelConnections",
        <RouterStatus zh={zh} />,
      )}
      {item(
        "providers",
        zh ? "供应商配置" : "Providers",
        Boxes,
        "apps",
        <ProviderCount />,
      )}
      {item(
        "usage",
        zh ? "今日用量 · 本地观测" : "Today · locally observed",
        Activity,
        "usage",
        <TodayUsage zh={zh} />,
      )}
    </section>
  );
}
