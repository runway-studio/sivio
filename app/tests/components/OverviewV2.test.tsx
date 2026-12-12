import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { Overview } from "@/components/overview/Overview";
import {
  MODEL_CLIENT_IDS,
  MODEL_CLIENTS,
  setModelClientVisible,
  type ModelClientId,
} from "@/components/models/modelClients";
import { defaultDesktopPreferences } from "@/lib/desktopPreferencesModel";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
beforeEach(() => {
  vi.mocked(invoke)
    .mockReset()
    .mockImplementation(async (command, payload: any) => {
      if (command === "network_command") {
        if (payload.action === "desktop.get")
          return { preferences: defaultDesktopPreferences };
        if (payload.action === "snapshot")
          return {
            settingsRevision: "r1",
            runtime: { phase: "stopped", generation: 1, error: null },
            catalog: {
              active: null,
              profiles: [],
              settings: { mode: "rule" },
              outbound: "direct",
            },
          };
      }
      if (command === "get_providers")
        return { a: { id: "a", name: "Provider", settingsConfig: {} } };
      if (command === "get_current_provider") return "a";
      if (command === "get_model_picker_catalog")
        return {
          providers: [{ id: "a", name: "Provider", models: ["m1"] }],
          providerId: "a",
          model: "m1",
          mode: "route",
          revision: "r1",
        };
      if (command === "get_workspace_readiness")
        return {
          checks: [
            { id: "model", state: "unknown", reasonCode: "model_unverified" },
            {
              id: "client_read",
              state: "unknown",
              reasonCode: "client_reload_unobserved",
            },
          ],
        };
      if (command === "get_usage_summary")
        return { totalRequests: 0, realTotalTokens: 0 };
      if (command === "get_proxy_status") return { running: false };
      return {};
    });
});
function mount(onSelectClient?: (client: ModelClientId) => void) {
  const onModel = vi.fn();
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Overview
        onOpen={vi.fn()}
        onApp={vi.fn()}
        onModel={onModel}
        onSelectClient={onSelectClient}
      />
    </QueryClientProvider>,
  );
  return { ...view, onModel };
}
it("lists visible model clients on expansion without querying their configuration", async () => {
  const select = vi.fn();
  const view = mount(select);
  await screen.findAllByText("Provider · m1");
  expect(view.container.querySelectorAll(".workspace-client")).toHaveLength(4);
  fireEvent.click(screen.getByRole("button", { name: "展开其余 12 个工具" }));
  expect(view.container.querySelectorAll(".workspace-client")).toHaveLength(16);
  for (const client of MODEL_CLIENT_IDS) {
    const { name } = MODEL_CLIENTS[client];
    const manage = screen.getByRole("button", { name: `管理 ${name} 的连接` });
    const row = within(manage.closest(".workspace-client") as HTMLElement);
    expect(row.getByText(name)).toBeVisible();
    expect(row.queryByRole("status")).toBeNull();
    expect(row.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(manage);
    expect(select).toHaveBeenLastCalledWith(client);
  }
  try {
    act(() => setModelClientVisible("kimi", false));
    expect(screen.queryByText("Kimi Code")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起工具列表" }));
    expect(
      screen.getByRole("button", { name: "展开其余 11 个工具" }),
    ).toBeEnabled();
  } finally {
    act(() => setModelClientVisible("kimi", true));
  }
  expect(
    vi
      .mocked(invoke)
      .mock.calls.some(([key]) => key.includes("client_connection")),
  ).toBe(false);
});

it("retains all configured tools behind expansion and routes the selected client to model selection", async () => {
  const view = mount();
  await screen.findAllByText("Provider · m1");
  expect(view.container.querySelectorAll(".workspace-client")).toHaveLength(4);
  fireEvent.click(screen.getByRole("button", { name: "展开其余 6 个工具" }));
  expect(view.container.querySelectorAll(".workspace-client")).toHaveLength(10);
  const row = Array.from(
    view.container.querySelectorAll(".workspace-client"),
  ).find((item) =>
    within(item as HTMLElement).queryByText("Codex", { exact: true }),
  ) as HTMLElement;
  fireEvent.click(within(row).getByRole("button", { name: "切换模型" }));
  expect(view.onModel).toHaveBeenCalledWith("codex");
  fireEvent.click(screen.getByRole("button", { name: "收起工具列表" }));
  expect(view.container.querySelectorAll(".workspace-client")).toHaveLength(4);
});
it("shows an unavailable network instead of inventing active connection state", async () => {
  const original = vi.mocked(invoke).getMockImplementation()!;
  vi.mocked(invoke).mockImplementation((command, payload: any) =>
    command === "network_command" && payload.action === "snapshot"
      ? Promise.reject(new Error("Unavailable"))
      : original(command, payload),
  );
  mount();
  expect(await screen.findByText("网络状态暂不可用")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "重试读取" })).toBeEnabled();
  expect(
    screen.queryByRole("button", { name: "切换节点" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByText("由 Sivio 管理")).not.toBeInTheDocument();
});

it("opens the selected client's diagnostic without starting a paid check", async () => {
  mount();
  await screen.findAllByText("Provider · m1");
  fireEvent.click(screen.getByRole("button", { name: "诊断 Codex" }));
  const selected = await screen.findByRole("combobox", { name: "客户端" });
  expect(selected).toHaveValue("codex");
  expect(screen.getByText("客户端诊断与详细状态")).toHaveFocus();
  fireEvent.change(selected, { target: { value: "gemini" } });
  expect(selected).toHaveValue("gemini");
  fireEvent.click(screen.getByRole("button", { name: "诊断 Codex" }));
  expect(selected).toHaveValue("codex");
  expect(
    vi
      .mocked(invoke)
      .mock.calls.some(([key]) => key === "start_client_diagnostic"),
  ).toBe(false);
});

it("skips hidden summary reads and limits refresh to local status", async () => {
  const original = vi.mocked(invoke).getMockImplementation()!;
  vi.mocked(invoke).mockImplementation((command, payload: any) =>
    command === "network_command" && payload.action === "desktop.get"
      ? Promise.resolve({
          preferences: { ...defaultDesktopPreferences, homeCards: ["network"] },
        })
      : original(command, payload),
  );
  mount();
  await screen.findByRole("button", { name: /网络内核.*已停止/ });
  await screen.findAllByText("Provider · m1");
  fireEvent.click(screen.getByRole("button", { name: "刷新工作台状态" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "刷新工作台状态" }),
    ).toBeEnabled(),
  );
  const calls = vi.mocked(invoke).mock.calls;
  expect(
    calls.filter(
      ([key, p]: any) => key === "network_command" && p.action === "snapshot",
    ),
  ).toHaveLength(2);
  expect(
    calls.some(([key]) =>
      [
        "get_usage_summary",
        "get_proxy_status",
        "start_client_diagnostic",
      ].includes(key),
    ),
  ).toBe(false);
  expect(
    calls.some(
      ([key, p]: any) => key === "network_command" && p.action === "home.probe",
    ),
  ).toBe(false);
});
