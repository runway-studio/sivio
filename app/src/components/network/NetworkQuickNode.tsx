import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Layers,
  Loader2,
  Signal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { SearchField } from "@/components/ui/search-field";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { hasPendingMutation, usePendingMutation } from "@/lib/unsavedChanges";
import { extractErrorMessage } from "@/utils/errorUtils";
import { nodeListKey, refreshNodeSelection } from "./nodeSelectionQueries";
import { networkApi } from "./networkApi";
import type { NetworkSnapshot } from "./networkTypes";
import type { ProxyInfo } from "./proxyNodes";

const PAGE_SIZE = 40;

function NodeLatency({
  info,
  zh,
  id,
}: {
  info?: ProxyInfo;
  zh: boolean;
  id?: string;
}) {
  const compact = !!id;
  const delay = info?.history?.at(-1)?.delay;
  const measured = typeof delay === "number" && Number.isFinite(delay);
  const tone = !measured
    ? "text-fg-3"
    : delay <= 0 || delay >= 800
      ? "text-danger-text"
      : delay < 300
        ? "text-success-text"
        : "text-warning-text";
  return (
    <span
      id={id}
      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium tabular-nums ${tone} ${compact ? "text-xs" : "text-base"}`}
    >
      {compact && (
        <span className="sr-only">{zh ? "上次测速" : "Last latency test"}</span>
      )}
      {measured && delay > 0 && <Signal aria-hidden size={compact ? 13 : 16} />}
      {!measured
        ? zh
          ? "未测速"
          : "Untested"
        : delay > 0
          ? `${delay} ms`
          : zh
            ? "超时"
            : "Timed out"}
    </span>
  );
}

export function NetworkQuickNode({
  snapshot,
  disabled = false,
}: {
  snapshot: NetworkSnapshot;
  disabled?: boolean;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const cache = useQueryClient();
  const running = snapshot.runtime.phase === "running";
  const generation = snapshot.runtime.generation;
  const mode = snapshot.catalog.settings.mode;
  const direct = mode === "direct";
  const enabled = running && !direct;
  const [open, setOpen] = useState(false);
  const [group, setGroup] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const lock = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  useEffect(() => {
    setOpen(false);
    setGroup("");
  }, [generation, mode, running]);
  const currentGeneration = useRef(generation);
  currentGeneration.current = generation;
  const query = useQuery({
    queryKey: nodeListKey(generation),
    queryFn: () =>
      networkApi<{ proxies: Record<string, ProxyInfo> }>("controller", {
        method: "GET",
        path: "/proxies",
        expectedGeneration: generation,
      }),
    enabled,
    retry: false,
    refetchInterval: enabled ? 10_000 : false,
  });
  const proxies = enabled && !query.isError ? query.data?.proxies : undefined;
  const groups = useMemo(
    () =>
      Object.entries(proxies ?? {}).filter(
        ([name, value]) =>
          value.all?.length &&
          (mode === "global" ? name === "GLOBAL" : name !== "GLOBAL"),
      ),
    [proxies, mode],
  );
  const selectedGroup = groups.find(([name]) => name === group) ?? groups[0];
  const node = selectedGroup?.[1].now;
  const info = node ? proxies?.[node] : undefined;
  const canSelect =
    !!selectedGroup &&
    ["Selector", "URLTest", "Fallback"].includes(selectedGroup[1].type ?? "");
  // Only prepare the active group's search index while the picker is visible.
  // Pin the observed choice without changing the controller's remaining order.
  const members = open ? selectedGroup?.[1].all : undefined;
  const entries = useMemo(() => {
    if (!members?.length) return [];
    const names = new Set(members);
    const ordered = node && names.delete(node) ? [node, ...names] : [...names];
    return ordered.map((name) => ({ name, text: name.toLowerCase() }));
  }, [members, node]);
  const term = search.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!term) return entries;
    const words = term.split(/\s+/);
    return entries.filter(({ text }) =>
      words.every((word) => text.includes(word)),
    );
  }, [entries, term]);
  const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const rows = matches.slice(
    currentPage * PAGE_SIZE,
    (currentPage + 1) * PAGE_SIZE,
  );
  const firstEnabled = rows.findIndex(({ name }) => name !== node);
  const filter = (value: string) => {
    if (list.current) list.current.scrollTop = 0;
    setSearch(value);
    setPage(0);
  };
  const cleanup = useMutation({
    mutationFn: (expectedGeneration: number) =>
      networkApi("controller", {
        method: "DELETE",
        path: "/connections",
        expectedGeneration,
      }),
    onSuccess: () => setOpen(false),
    onSettled: () => {
      lock.current = false;
    },
  });
  const save = useMutation({
    mutationKey: ["network", "quick-node"],
    mutationFn: ({
      groupName,
      name,
      expectedGeneration,
    }: {
      groupName: string;
      name: string;
      expectedGeneration: number;
    }) =>
      networkApi("controller", {
        method: "PUT",
        path: `/proxies/${encodeURIComponent(groupName)}`,
        body: { name },
        expectedGeneration,
      }),
    onSuccess: async (result, variables) => {
      const refreshed = await refreshNodeSelection(
        cache,
        variables.expectedGeneration,
      );
      if (variables.expectedGeneration !== currentGeneration.current) return;
      setRefreshFailed(!refreshed);
      if (refreshed && result?.connectionCleanup !== "failed") setOpen(false);
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const writing = save.isPending || cleanup.isPending;
  usePendingMutation(writing);
  const busy = disabled || writing;
  const choose = (name: string) => {
    if (
      lock.current ||
      busy ||
      hasPendingMutation() ||
      !enabled ||
      !canSelect ||
      name === node ||
      query.isError ||
      !selectedGroup
    )
      return;
    lock.current = true;
    cleanup.reset();
    setRefreshFailed(false);
    save.mutate({
      groupName: selectedGroup[0],
      name,
      expectedGeneration: generation,
    });
  };
  const empty = !running
    ? tr("网络未运行", "Network stopped")
    : query.isError
      ? tr("节点状态不可用", "Node status unavailable")
      : query.isLoading
        ? tr("正在读取节点…", "Loading nodes…")
        : tr("暂无节点", "No node available");
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (writing) return;
        if (next) {
          save.reset();
          cleanup.reset();
          filter("");
          setRefreshFailed(false);
        }
        setOpen(next);
      }}
    >
      <div className="workspace-node-summary">
        <div className="min-w-0">
          <p className="truncate text-base font-semibold" title={node}>
            {direct ? tr("直连模式", "Direct mode") : (node ?? empty)}
          </p>
          <p
            className="mt-0.5 truncate text-xs text-fg-2"
            title={selectedGroup?.[0]}
          >
            {direct
              ? tr("流量不经过代理节点", "Traffic bypasses proxy nodes")
              : (selectedGroup?.[0] ?? "—")}
            {info?.type ? ` · ${info.type}` : ""}
          </p>
        </div>
        {node && (
          <div className="shrink-0 text-right">
            <NodeLatency info={info} zh={zh} />
            <p className="text-[11px] text-fg-2">
              {tr("内核上次测速", "Last core latency test")}
            </p>
          </div>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-fg-2">
          {direct
            ? tr("规则或全局模式下可切换", "Switch in rule or global mode")
            : !running
              ? tr("启动网络后可切换", "Start the network to switch")
              : selectedGroup &&
                (canSelect
                  ? tr(
                      `本组 ${selectedGroup[1].all?.length} 个节点`,
                      `${selectedGroup[1].all?.length} nodes in group`,
                    )
                  : tr("分组由内核分配", "Assigned by the core"))}
        </span>
        <DialogTrigger asChild>
          <Button
            size="sm"
            variant="outline"
            className="rounded-full"
            disabled={busy || !enabled || query.isError || !groups.length}
          >
            {tr("切换节点", "Switch node")}
            <ChevronDown size={14} aria-hidden />
          </Button>
        </DialogTrigger>
      </div>
      {query.isError && enabled && !open && (
        <div role="alert" className="mt-2 text-xs text-danger-text">
          <p>{extractErrorMessage(query.error)}</p>
          <Button
            variant="ghost"
            size="sm"
            disabled={query.isFetching || busy}
            onClick={() => void query.refetch()}
          >
            {tr("重试读取节点", "Reload nodes")}
          </Button>
        </div>
      )}
      <DialogContent
        zIndex="alert"
        className="max-h-[calc(100vh-32px)] w-[calc(100vw-32px)] max-w-[520px] gap-3 overflow-y-auto rounded-[22px] bg-background/95 p-4 backdrop-blur-xl sm:p-5 motion-reduce:animate-none"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          input.current?.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229)
            event.preventDefault();
          else if (search) {
            event.preventDefault();
            filter("");
            input.current?.focus();
          }
        }}
        onKeyDownCapture={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) {
            event.stopPropagation();
            return;
          }
          const fromInput = event.target === input.current;
          if (!fromInput && !list.current?.contains(event.target as Node))
            return;
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const buttons = Array.from(
            list.current?.querySelectorAll<HTMLButtonElement>(
              "button:enabled",
            ) ?? [],
          );
          const index = buttons.indexOf(event.target as HTMLButtonElement);
          const next =
            event.key === "ArrowDown"
              ? index + 1
              : fromInput
                ? buttons.length - 1
                : index - 1;
          (buttons[next] ?? input.current)?.focus();
        }}
      >
        <header className="space-y-1">
          <DialogTitle>{tr("切换节点", "Switch node")}</DialogTitle>
          <DialogDescription className="text-xs">
            {tr(
              "切换节点可能影响已有连接。",
              "Switching nodes may affect existing connections.",
            )}
          </DialogDescription>
        </header>
        <div className="grid shrink-0 gap-2 min-[440px]:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <label className="relative min-w-0">
            <Layers
              aria-hidden
              size={14}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-2"
            />
            <select
              aria-label={tr("代理组", "Proxy group")}
              className="h-9 w-full appearance-none truncate rounded-xl border border-border-strong bg-surface px-8 text-body"
              value={selectedGroup?.[0] ?? ""}
              disabled={busy || !enabled || !groups.length}
              onChange={(event) => {
                setGroup(event.target.value);
                filter("");
                save.reset();
                input.current?.focus();
              }}
            >
              {!groups.length && <option value="">—</option>}
              {open &&
                groups.map(([name]) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
            </select>
            <ChevronDown
              aria-hidden
              size={14}
              className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-fg-2"
            />
          </label>
          <SearchField
            ref={input}
            value={search}
            onValueChange={filter}
            className="h-9 rounded-xl"
            aria-label={tr("搜索节点", "Search nodes")}
            aria-controls={listId}
            placeholder={tr("搜索节点名称…", "Search node names…")}
            clearLabel={tr("清空搜索", "Clear search")}
            disabled={busy}
          />
        </div>
        <div className="flex items-center justify-between px-2 text-xs text-fg-2">
          <span aria-live="polite" className="tabular-nums">
            {term
              ? tr(
                  `匹配 ${matches.length} / ${entries.length}`,
                  `${matches.length} of ${entries.length} matched`,
                )
              : tr(`${entries.length} 个节点`, `${entries.length} nodes`)}
          </span>
          {tr("上次测速", "Last latency test")}
        </div>
        <div
          key={`${currentPage}-${selectedGroup?.[0]}`}
          ref={list}
          id={listId}
          className="min-h-[72px] max-h-[44vh] space-y-0.5 overflow-y-auto overscroll-contain rounded-2xl border bg-surface p-1"
          role="group"
          aria-label={tr("当前节点选择", "Current node selection")}
        >
          {rows.map(({ name }, index) => {
            const current = node === name;
            const latencyId = `${listId}-latency-${index}`;
            return (
              <button
                type="button"
                key={name}
                className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2.5 text-left text-body outline-offset-[-2px] motion-safe:transition-colors enabled:hover:bg-primary/5 aria-pressed:bg-action-soft aria-pressed:font-semibold"
                aria-pressed={current}
                aria-label={name}
                aria-describedby={latencyId}
                tabIndex={index === firstEnabled ? 0 : -1}
                disabled={busy || !canSelect || current}
                onClick={() => choose(name)}
              >
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  {name}
                </span>
                {current && (
                  <span className="inline-flex shrink-0 items-center gap-1 text-xs text-action-text">
                    <Check size={14} strokeWidth={2.5} aria-hidden />
                    {tr("当前", "Current")}
                  </span>
                )}
                <NodeLatency info={proxies?.[name]} id={latencyId} zh={zh} />
              </button>
            );
          })}
          {!matches.length && (
            <div className="flex min-h-[64px] flex-wrap items-center justify-center gap-2 text-sm text-fg-2">
              {!selectedGroup ? (
                <span role="alert">
                  {query.isError ? extractErrorMessage(query.error) : empty}
                </span>
              ) : (
                <>
                  {tr("没有匹配的节点", "No matching nodes")}
                  <Button
                    variant="link"
                    size="sm"
                    onClick={() => {
                      filter("");
                      input.current?.focus();
                    }}
                  >
                    {tr("显示全部节点", "Show all nodes")}
                  </Button>
                </>
              )}
            </div>
          )}
        </div>
        {selectedGroup && !canSelect && (
          <p className="text-xs text-fg-2">
            {tr(
              "此分组由内核自动分配节点",
              "The core assigns nodes for this group automatically",
            )}
          </p>
        )}
        {save.isPending && (
          <p role="status" className="flex items-center gap-2 text-sm">
            <Loader2 size={14} className="motion-safe:animate-spin" />
            {tr("正在应用并刷新…", "Applying and refreshing…")}
          </p>
        )}
        {save.error && (
          <p role="alert" className="break-words text-sm text-danger-text">
            {extractErrorMessage(save.error)}
          </p>
        )}
        {save.data?.connectionCleanup === "failed" && (
          <div role="status" className="space-y-2 text-sm">
            <p>
              {tr(
                `已切换到 ${save.variables?.name}，但关闭旧连接失败。`,
                `Switched to ${save.variables?.name}, but closing existing connections failed.`,
              )}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={
                busy ||
                !running ||
                save.variables?.expectedGeneration !== generation
              }
              onClick={() => {
                if (
                  lock.current ||
                  hasPendingMutation() ||
                  save.variables?.expectedGeneration !== generation
                )
                  return;
                lock.current = true;
                cleanup.mutate(generation);
              }}
            >
              {tr(
                "重试关闭当前所有连接",
                "Retry closing all current connections",
              )}
            </Button>
            {cleanup.error && (
              <p role="alert">{extractErrorMessage(cleanup.error)}</p>
            )}
          </div>
        )}
        {refreshFailed && query.isError && (
          <p role="status" className="text-sm text-muted-foreground">
            {tr(
              "节点已应用，但读取状态失败。请重试读取，勿重复提交。",
              "Node applied, but refresh failed. Reload the state instead of applying again.",
            )}
          </p>
        )}
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {pages > 1 ? (
            <div className="mr-auto flex items-center gap-2 text-xs tabular-nums text-fg-2">
              <Button
                variant="outline"
                size="icon-compact"
                aria-label={tr("上一页", "Previous page")}
                disabled={busy || currentPage === 0}
                onClick={() => setPage(currentPage - 1)}
              >
                <ChevronLeft aria-hidden size={15} />
              </Button>
              <span aria-live="polite">
                {currentPage + 1} / {pages}
              </span>
              <Button
                variant="outline"
                size="icon-compact"
                aria-label={tr("下一页", "Next page")}
                disabled={busy || currentPage === pages - 1}
                onClick={() => setPage(currentPage + 1)}
              >
                <ChevronRight aria-hidden size={15} />
              </Button>
            </div>
          ) : (
            canSelect &&
            !!matches.length && (
              <span className="mr-auto hidden text-xs text-fg-2 min-[440px]:block">
                {tr("↑ ↓ 选择 · 回车切换", "↑ ↓ Navigate · Enter to switch")}
              </span>
            )
          )}
          {query.isError && (
            <Button
              variant="outline"
              disabled={query.isFetching || busy}
              onClick={() => void query.refetch()}
            >
              {tr("重试读取节点", "Reload nodes")}
            </Button>
          )}
          <Button
            variant="outline"
            disabled={writing}
            onClick={() => setOpen(false)}
          >
            {tr("关闭", "Close")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
