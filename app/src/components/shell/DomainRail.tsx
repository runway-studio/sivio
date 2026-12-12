import { useTranslation } from "react-i18next";
import { Globe, Layers, LayoutGrid } from "lucide-react";
import type { Domain } from "@/lib/navigation";
import logo from "@/assets/icons/logo.svg";
import { HoverTip } from "@/components/ui/hover-tip";

export function DomainRail({
  domain,
  onSelect,
}: {
  domain: Domain;
  onSelect: (domain: Domain) => void;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const items = [
    { id: "overview", label: zh ? "概览" : "Overview", Icon: LayoutGrid },
    { id: "network", label: zh ? "网络" : "Network", Icon: Globe },
    { id: "model", label: zh ? "模型" : "Models", Icon: Layers },
  ] as const;
  return (
    <nav
      aria-label={zh ? "一级导航" : "Primary navigation"}
      className="sivio-domain-rail z-10 flex h-full w-12 shrink-0 flex-col items-center px-1"
    >
      <img
        src={logo}
        alt="Sivio"
        title="Sivio — Your Shortcut to AI"
        draggable={false}
        className="my-3.5 h-6 w-6"
      />
      <div className="flex w-full flex-col gap-1">
        {items.map(({ id, label, Icon }) => (
          <HoverTip key={id} content={label} side="right">
            <button
              type="button"
              aria-label={label}
              aria-current={domain === id ? "page" : undefined}
              onClick={() => onSelect(id)}
              className="flex h-10 w-full items-center justify-center rounded-xl"
            >
              <span
                className="sivio-domain-icon grid h-8 w-8 place-items-center rounded-[10px] transition-colors"
                aria-hidden
              >
                <Icon size={18} />
              </span>
            </button>
          </HoverTip>
        ))}
      </div>
      <span className="mb-4 mt-auto flex flex-col items-center gap-2 text-caption text-fg-3">
        <span className="h-1.5 w-1.5 rounded-full bg-success" />
        {zh ? "本地" : "Local"}
      </span>
    </nav>
  );
}
