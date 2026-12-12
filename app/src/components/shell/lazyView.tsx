import { lazy, Suspense, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { reportFrontendError } from "@/lib/frontendLogger";

type Panel = { open: boolean; onClose: () => void };

function ViewFeedback({ retry, panel }: { retry?: () => void; panel?: Panel }) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  return (
    <div
      className={
        panel
          ? "fixed bottom-5 right-5 z-[70] flex items-center gap-3 rounded-panel border bg-surface p-3 text-sm shadow-v7-lg"
          : "flex flex-1 items-center justify-center gap-3 p-6 text-sm text-fg-2"
      }
    >
      {retry ? (
        <>
          <span role="alert">
            {zh ? "界面加载失败" : "Unable to load this view"}
          </span>
          <Button size="sm" onClick={retry}>
            {zh ? "重试" : "Retry"}
          </Button>
        </>
      ) : (
        <span role="status" className="flex items-center gap-2">
          <Loader2 aria-hidden className="h-4 w-4 motion-safe:animate-spin" />
          {zh ? "正在加载…" : "Loading…"}
        </span>
      )}
      {panel && (
        <Button size="sm" variant="ghost" onClick={panel.onClose}>
          {zh ? "取消" : "Cancel"}
        </Button>
      )}
    </div>
  );
}

// Only the requested view suspends. A failed import can be retried in place
// without reloading the application or discarding drafts elsewhere.
export function lazyView<P extends object | undefined>(
  load: () => Promise<ComponentType<P>>,
  getPanel?: (props: NonNullable<P>) => Panel,
) {
  type Input = { input: NonNullable<P>; retry: () => void };
  let loaded: ComponentType<Input> | undefined;
  function prepare(): ComponentType<Input> {
    if (loaded) return loaded;
    return lazy(async () => {
      try {
        const Screen = await load();
        loaded = ({ input }: Input) => <Screen {...input} />;
        return { default: loaded };
      } catch (error) {
        reportFrontendError("view_import", error);
        return {
          default: ({ input, retry }: Input) => (
            <ViewFeedback panel={getPanel?.(input)} retry={retry} />
          ),
        };
      }
    });
  }

  return function LazyView(props: NonNullable<P>) {
    const [View, setView] = useState(prepare);
    const panel = getPanel?.(props);
    // Before the first open, skip the import. After it, let the real panel
    // receive open=false so it can finish its exit animation and clean up.
    if (panel && !panel.open && !loaded) return null;
    return (
      <Suspense fallback={<ViewFeedback panel={panel} />}>
        <View input={props} retry={() => setView(prepare)} />
      </Suspense>
    );
  };
}
