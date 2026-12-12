import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CommandPalette,
  searchCommands,
  type CommandEntry,
} from "@/components/shell/CommandPalette";
import { networkApi } from "@/components/network/networkApi";
import { sessionsApi } from "@/lib/api/sessions";
import { APP_IDS, PROXY_APP_IDS } from "@/config/appConfig";
import { createTestQueryClient } from "../utils/testQueryClient";
const locale = vi.hoisted(() => ({ language: "en" }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: locale }) }));
vi.mock("@/lib/query", () => ({
  providersQueryOptions: (app: string) => ({
    queryKey: ["providers", app],
    queryFn: async () => ({
      providers: {
        p: {
          id: "p",
          name: `Provider ${app}`,
          settingsConfig: { token: "DO_NOT_INDEX_TOKEN" },
          notes: "DO_NOT_INDEX_NOTE",
        },
      },
    }),
  }),
}));
vi.mock("@/lib/api/model-hub", () => ({
  modelHubApi: {
    catalog: async () => ({
      providers: [
        { id: "p", name: "Provider", models: ["fixture-model"] },
        {
          id: "disabled",
          name: "Unavailable",
          models: ["blocked-model"],
          disabled: "Not supported",
        },
      ],
      mode: "direct",
      revision: "r",
    }),
  },
}));
vi.mock("@/lib/api/sessions", () => ({
  sessionsApi: {
    list: vi.fn(async () => [
      {
        providerId: "claude",
        sessionId: "s",
        title: "Session title",
        summary: "DO_NOT_INDEX_PROMPT",
        sourcePath: "DO_NOT_INDEX_PATH",
        lastActiveAt: 1,
      },
    ]),
  },
}));
vi.mock("@/components/network/networkApi", () => ({
  networkApi: vi.fn(async () => ({
    proxies: { "Fixture node": { password: "DO_NOT_INDEX_NODE" } },
  })),
}));
beforeEach(() => {
  locale.language = "en";
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.classList.remove("dark");
});
function mount(busy = () => false, client = createTestQueryClient()) {
  const select = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <CommandPalette isBusy={busy} onSelect={select} />
    </QueryClientProvider>,
  );
  return select;
}
it("opens with Cmd+K, ignores composition, supports arrows/Enter and restores focus", async () => {
  const select = mount();
  const trigger = screen.getByRole("button", { name: "Search commands ⌘K" });
  trigger.focus();
  fireEvent.keyDown(window, { key: "k", metaKey: true, isComposing: true });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  fireEvent.keyDown(window, { key: "k", metaKey: true });
  const input = await screen.findByRole("combobox");
  fireEvent.change(input, { target: { value: "Settings" } });
  await screen.findByRole("option", { name: "Settings" });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() =>
    expect(select).toHaveBeenCalledWith({ kind: "page", page: "settings" }),
  );
  await waitFor(() => expect(trigger).toHaveFocus());
});
it("IME Enter cannot activate a result and Escape closes after composition", async () => {
  const select = mount();
  fireEvent.click(screen.getByRole("button"));
  const input = await screen.findByRole("combobox");
  fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Escape", isComposing: true });
  expect(select).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
});
it("only observes directories while open and caches title and node metadata alone", async () => {
  const client = createTestQueryClient();
  mount(undefined, client);
  const active = () =>
    client
      .getQueryCache()
      .getAll()
      .filter((q) => q.getObserversCount());
  expect(active()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button"));
  await screen.findByText("Session title");
  await screen.findByText("Fixture node");
  expect(active()).toHaveLength(APP_IDS.length + PROXY_APP_IDS.length + 2);
  for (const key of ["command-session-titles", "command-node-names"]) {
    expect(JSON.stringify(client.getQueryData([key]))).not.toContain(
      "DO_NOT_INDEX",
    );
  }
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(active()).toHaveLength(0);
});
it("redacts prompt-derived titles before display, clipping and indexing", async () => {
  const example = new URL("https://example.test/");
  example.username = "user";
  example.password = "DO_NOT_INDEX_PASS";
  example.searchParams.set("name", "DO_NOT_INDEX_QUERY");
  const sampleKey = "sk-" + "DO_NOT_INDEX_CROSSING";
  const titles = [
    "Check API_KEY＝DO_NOT_INDEX_KEY\nDO_NOT_INDEX_BODY",
    `Review ${example.href}`,
    "Diagnosis Authorization: Bearer DO_NOT_INDEX_AUTH",
    `${"a".repeat(153)} ${sampleKey}`,
    `DO_NOT_INDEX_LONG ${"z".repeat(1_000_000)}`,
  ];
  vi.mocked(sessionsApi.list).mockResolvedValueOnce(
    titles.map((title, i) => ({
      title,
      sessionId: String(i),
      providerId: "codex",
    })),
  );
  const client = createTestQueryClient();
  const select = mount(undefined, client);
  fireEvent.click(screen.getByRole("button"));
  const label = await screen.findByText("Check API_KEY=[REDACTED]");
  const index = client.getQueryData<CommandEntry[]>([
    "command-session-titles",
  ])!;
  expect(index).toHaveLength(titles.length);
  expect(index.every((entry) => entry.label.length <= 160)).toBe(true);
  expect(JSON.stringify(index)).not.toMatch(/DO_NOT_INDEX|sk-DO/i);
  expect(screen.getByRole("listbox").innerHTML).not.toMatch(
    /DO_NOT_INDEX|sk-DO/i,
  );
  expect(searchCommands(index, "do_not_index", 5)).toEqual([]);
  fireEvent.click(label);
  expect(select).toHaveBeenCalledWith({
    kind: "session",
    providerId: "codex",
    sessionId: "0",
  });
});
it("supports mixed-language tokens in any order, scope changes and disabled-model filtering", async () => {
  const select = mount();
  fireEvent.click(screen.getByRole("button"));
  const input = screen.getByRole("combobox");
  await screen.findByText("Session title");
  fireEvent.click(screen.getByRole("button", { name: "Models" }));
  expect(input).toHaveFocus();
  expect(screen.queryByText(/blocked-model/)).not.toBeInTheDocument();
  fireEvent.change(input, { target: { value: "ＦixTure   模型 CODEX" } });
  expect(screen.getAllByRole("option")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Providers" }));
  expect(screen.getByText("No matching results")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "All" }));
  expect(
    screen.getByRole("option", { name: /fixture-model.*Codex/ }),
  ).toHaveAttribute("aria-selected", "true");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(select).toHaveBeenCalledWith({
    kind: "model",
    app: "codex",
    providerId: "p",
    model: "fixture-model",
  });
});
it("opens routing records from the existing navigation path", async () => {
  const select = mount();
  fireEvent.click(screen.getByRole("button"));
  const input = screen.getByRole("combobox");
  fireEvent.change(input, { target: { value: "记录 route" } });
  fireEvent.click(
    await screen.findByRole("option", { name: "Route decisions" }),
  );
  expect(select).toHaveBeenCalledWith({ kind: "page", page: "routeDecisions" });
});
it("expands one group at a time and keeps session results newest first", async () => {
  vi.mocked(sessionsApi.list).mockResolvedValueOnce(
    Array.from({ length: 32 }, (_, i) => ({
      providerId: "codex",
      sessionId: `s${i}`,
      title: `Recent ${i}`,
      lastActiveAt: i,
    })),
  );
  const select = mount();
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(
    await screen.findByRole("option", { name: "View all recent sessions" }),
  );
  expect(
    screen.getByRole("button", { name: "Recent sessions" }),
  ).toHaveAttribute("aria-pressed", "true");
  expect(screen.getAllByRole("option")[0]).toHaveTextContent("Recent 31");
  expect(screen.queryByText("Recent 0")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("option", { name: "Show more results" }));
  fireEvent.click(screen.getByText("Recent 0"));
  expect(select).toHaveBeenCalledWith({
    kind: "session",
    providerId: "codex",
    sessionId: "s0",
  });
});
it("shows loading before empty results and retries a failed directory", async () => {
  let fail!: (reason: Error) => void;
  vi.mocked(networkApi).mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = reject;
      }),
  );
  mount();
  fireEvent.click(screen.getByRole("button"));
  fireEvent.click(screen.getByRole("button", { name: "Nodes" }));
  expect(screen.getByRole("listbox")).toHaveAttribute("aria-busy", "true");
  expect(screen.queryByText("No items available")).not.toBeInTheDocument();
  fail(new Error("network offline"));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByText("Fixture node");
  expect(networkApi).toHaveBeenCalledTimes(2);
});
it("stops scanning after the requested number of matching items", () => {
  const first: CommandEntry = {
    id: "one",
    group: "pages",
    label: "模型选择",
    keywords: "Model picker",
    target: { kind: "page", page: "modelPicker" },
  };
  const second = {
    ...first,
    get label(): string {
      throw new Error("unnecessary scan");
    },
  };
  expect(searchCommands([first, second], "picker 模型", 1)).toEqual([first]);
});
it("indexes metadata only and opens selected model drafts without writes", async () => {
  const select = mount();
  fireEvent.click(screen.getByRole("button"));
  const input = await screen.findByRole("combobox");
  await screen.findByText("Session title");
  for (const secret of [
    "DO_NOT_INDEX_TOKEN",
    "DO_NOT_INDEX_NOTE",
    "DO_NOT_INDEX_PROMPT",
    "DO_NOT_INDEX_PATH",
    "DO_NOT_INDEX_NODE",
  ]) {
    fireEvent.change(input, { target: { value: secret } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  }
  fireEvent.change(input, { target: { value: "fixture-model" } });
  const options = await screen.findAllByRole("option");
  fireEvent.click(options[0]);
  expect(select).toHaveBeenCalledWith({
    kind: "model",
    app: "claude",
    providerId: "p",
    model: "fixture-model",
  });
});
it("busy operations disable navigation and are checked again on selection", async () => {
  let busy = true;
  const select = mount(() => busy);
  fireEvent.click(screen.getByRole("button"));
  await screen.findByText(
    "Configuration is being saved; finish before navigating.",
  );
  expect(
    screen
      .queryAllByRole("option")
      .every((e) => e.getAttribute("data-disabled") === "true"),
  ).toBe(true);
  expect(select).not.toHaveBeenCalled();
  busy = false;
  fireEvent.change(screen.getByRole("combobox"), {
    target: { value: "Settings" },
  });
  await screen.findByRole("option", { name: "Settings" });
  busy = true;
  fireEvent.click(screen.getByRole("option", { name: "Settings" }));
  expect(select).not.toHaveBeenCalled();
});
it.each([
  ["en", 960, false],
  ["zh", 960, true],
  ["en", 1280, true],
  ["zh", 1280, false],
] as const)(
  "supports %s at %i pixels with dark=%s",
  async (language, width, dark) => {
    locale.language = language;
    vi.stubGlobal("innerWidth", width);
    document.documentElement.classList.toggle("dark", dark);
    const select = mount();
    fireEvent.click(screen.getByRole("button"));
    const input = await screen.findByRole("combobox");
    fireEvent.change(input, {
      target: { value: language === "zh" ? "设置" : "Settings" },
    });
    fireEvent.click(
      await screen.findByRole("option", {
        name: language === "zh" ? "设置" : "Settings",
      }),
    );
    expect(select).toHaveBeenCalledWith({ kind: "page", page: "settings" });
  },
);
