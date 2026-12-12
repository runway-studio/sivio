import { ModelClientGlyph } from "@/components/models/modelClients";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowDown,
  ArrowUp,
  Boxes,
  Cable,
  CornerDownLeft,
  History,
  Loader2,
  Search,
  SearchX,
  Server,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AppGlyph } from "./AppGlyph";
import {
  scopes,
  searchCommands,
  useCommandCatalog,
  type CommandTarget,
  type Scope,
} from "./commandCatalog";
import "./CommandPalette.css";

export {
  searchCommands,
  type CommandEntry,
  type CommandTarget,
} from "./commandCatalog";

type Props = {
  onSelect: (target: CommandTarget) => void;
  isBusy: () => boolean;
};
const categories = Object.keys(scopes) as Scope[];
const icons: Partial<Record<Scope, LucideIcon>> = {
  models: Boxes,
  providers: Server,
  nodes: Cable,
  sessions: History,
};
const pageSize = 30;

export function CommandPalette({ onSelect, isBusy }: Props) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const [open, setOpen] = useState(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const composing = useRef(false);
  function show() {
    previousFocus.current = document.activeElement as HTMLElement;
    composing.current = false;
    setOpen(true);
  }
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.repeat) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        if (document.querySelector('[role="dialog"], [role="alertdialog"]'))
          return;
        event.preventDefault();
        show();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  const close = () => setOpen(false);
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="sivio-command-trigger shrink-0 rounded-full border px-2.5 text-xs"
        onClick={show}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-keyshortcuts="Meta+K Control+K"
        aria-label={zh ? "搜索命令 ⌘K" : "Search commands ⌘K"}
      >
        <Search size={13} aria-hidden />
        <kbd>⌘K</kbd>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="sivio-command-palette w-[calc(100%-32px)] max-w-[640px] overflow-hidden"
          overlayClassName="sivio-command-overlay"
          zIndex="top"
          onInteractOutside={(event) => {
            if (composing.current) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            if (composing.current || event.isComposing || event.keyCode === 229)
              event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (previousFocus.current?.isConnected)
              previousFocus.current.focus();
          }}
        >
          <DialogTitle className="sr-only">
            {zh ? "搜索与导航" : "Search and navigate"}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {zh
              ? "选择结果打开管理页面，配置更改仍需确认。"
              : "Open a management page. Configuration changes still require confirmation."}
          </DialogDescription>
          {open && (
            <CommandCatalog
              zh={zh}
              composing={composing}
              isBusy={isBusy}
              close={close}
              onSelect={onSelect}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

type DialogProps = Props & {
  zh: boolean;
  composing: MutableRefObject<boolean>;
  close: () => void;
};

function CommandCatalog(props: DialogProps) {
  const catalog = useCommandCatalog(props.zh);
  // Keep keystrokes in a child so useQueries and the directory projections stay idle.
  return <CommandSearch {...props} catalog={catalog} />;
}

function CommandSearch({
  zh,
  composing,
  isBusy,
  onSelect,
  close,
  catalog,
}: DialogProps & {
  catalog: ReturnType<typeof useCommandCatalog>;
}) {
  const tr = (cn: string, en: string) => (zh ? cn : en);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<Scope | "all">("all");
  const [page, setPage] = useState(1);
  const limit = scope === "all" ? 6 : page * pageSize;
  const [blocked, setBlocked] = useState(isBusy);
  useEffect(() => setBlocked(isBusy()), [isBusy]);

  const active = scope === "all" ? categories : [scope];
  const loading = active.some((key) => catalog.loading[key]);
  const failed = active.filter((key) => catalog.failures[key].length > 0);
  const groups = useMemo(
    () =>
      (scope === "all" ? categories : [scope])
        .map((key) => ({
          key,
          matches: searchCommands(catalog.entries[key], query, limit + 1),
        }))
        .filter(({ matches }) => matches.length),
    [catalog.entries, query, scope, limit],
  );

  function filter(value: string, category = scope) {
    setQuery(value);
    setScope(category);
    setPage(1);
    setBlocked(isBusy());
    if (list.current) list.current.scrollTop = 0;
    input.current?.focus();
  }

  return (
    <Command
      label={tr("搜索命令", "Search commands")}
      className="min-h-0 bg-transparent text-fg-1"
      shouldFilter={false}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
      onKeyDownCapture={(e) => {
        // Let toolbar buttons handle Enter without selecting a command.
        if (e.key === "Enter" && e.target instanceof HTMLButtonElement) {
          e.stopPropagation();
          return;
        }
        if (
          (composing.current ||
            e.nativeEvent.isComposing ||
            e.keyCode === 229) &&
          ["Enter", "Escape", "ArrowUp", "ArrowDown"].includes(e.key)
        ) {
          e.stopPropagation();
        }
      }}
    >
      <div className="flex shrink-0 items-center gap-2 px-5">
        <CommandInput
          ref={input}
          value={query}
          aria-label={tr("搜索命令", "Search commands")}
          placeholder={tr(
            "搜索页面、客户端、模型或会话",
            "Search pages, clients, models or sessions",
          )}
          onValueChange={(value) => filter(value)}
        />
        {query && (
          <Button
            size="icon-compact"
            variant="ghost"
            aria-label={tr("清空搜索", "Clear search")}
            onClick={() => filter("")}
          >
            <X size={16} aria-hidden />
          </Button>
        )}
        <button
          type="button"
          className="sivio-command-esc"
          aria-label={tr("关闭", "Close")}
          onClick={close}
        >
          <kbd>esc</kbd>
        </button>
      </div>
      <div
        className="sivio-command-scopes"
        role="group"
        aria-label={tr("搜索范围", "Search scope")}
      >
        {(["all", ...categories] as const).map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={scope === key}
            onClick={() => filter(query, key)}
          >
            {key === "all" ? tr("全部", "All") : scopes[key][zh ? 0 : 1]}
          </button>
        ))}
      </div>
      {blocked && (
        <p role="status" className="px-5 pt-3 text-xs text-warning-text">
          {tr(
            "配置写入中，请完成后再导航。",
            "Configuration is being saved; finish before navigating.",
          )}
        </p>
      )}
      <CommandList
        ref={list}
        className="min-h-0 max-h-none flex-1 px-2 py-1"
        label={tr("搜索结果", "Search results")}
        aria-busy={loading}
      >
        {groups.map(({ key, matches }) => (
          <CommandGroup key={key} heading={scopes[key][zh ? 0 : 1]}>
            {matches
              .slice(0, limit)
              .map(({ id, label, target, detail, icon }) => {
                const Icon = icon ?? icons[key] ?? Search;
                return (
                  <CommandItem
                    key={id}
                    value={id}
                    disabled={blocked}
                    onSelect={() => {
                      if (composing.current) return;
                      if (isBusy()) {
                        setBlocked(true);
                        return;
                      }
                      close();
                      onSelect(target);
                    }}
                  >
                    <span className="sivio-command-glyph" aria-hidden>
                      {target.kind === "client" ? (
                        <ModelClientGlyph client={target.client} />
                      ) : key === "clients" && target.kind === "app" ? (
                        <AppGlyph app={target.app} />
                      ) : (
                        <Icon />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 truncate" title={label}>
                      {label}
                    </span>
                    {detail && (
                      <span className="max-w-[32%] truncate text-xs text-fg-2">
                        {detail}
                      </span>
                    )}
                    <CornerDownLeft
                      className="sivio-command-return"
                      aria-hidden
                    />
                  </CommandItem>
                );
              })}
            {matches.length > limit && (
              <CommandItem
                value={`more:${key}`}
                disabled={blocked}
                className="text-action-text"
                onSelect={() => {
                  if (scope === "all") filter(query, key);
                  else setPage((n) => n + 1);
                }}
              >
                {scope === "all"
                  ? tr(
                      `查看全部${scopes[key][0]}`,
                      `View all ${scopes[key][1].toLowerCase()}`,
                    )
                  : tr("显示更多结果", "Show more results")}
              </CommandItem>
            )}
          </CommandGroup>
        ))}
        {!groups.length && (
          <div className="sivio-command-empty" role="status">
            {loading ? (
              <>
                <Loader2 className="motion-safe:animate-spin" aria-hidden />
                {tr("正在读取目录…", "Loading catalogs…")}
              </>
            ) : (
              <>
                <SearchX aria-hidden />
                <p className="text-sm font-medium text-fg-1">
                  {query.trim()
                    ? tr("没有匹配结果", "No matching results")
                    : tr("暂无可用项目", "No items available")}
                </p>
                <p>
                  {tr(
                    "试试其他关键词或切换搜索范围。",
                    "Try different keywords or switch the search scope.",
                  )}
                </p>
              </>
            )}
          </div>
        )}
      </CommandList>
      <footer className="sivio-command-footer">
        <div role="status" className="min-w-0 flex-1 truncate">
          {failed.length ? (
            <>
              {tr("部分目录暂不可用", "Some catalogs are unavailable")}
              <button
                type="button"
                className="mx-2 font-medium text-action-text"
                disabled={loading}
                onClick={() => {
                  for (const key of failed) {
                    for (const q of catalog.failures[key]) void q.refetch();
                  }
                  input.current?.focus();
                }}
              >
                {tr("重试", "Retry")}
              </button>
            </>
          ) : loading && groups.length > 0 ? (
            tr("正在读取目录…", "Loading catalogs…")
          ) : (
            tr("选择结果打开对应页面", "Open the selected page")
          )}
        </div>
        <span>
          <kbd>
            <ArrowUp />
          </kbd>
          <kbd>
            <ArrowDown />
          </kbd>
          {tr("选择", "Navigate")}
        </span>
        <span>
          <kbd>
            <CornerDownLeft />
          </kbd>
          {tr("打开", "Open")}
        </span>
      </footer>
    </Command>
  );
}
