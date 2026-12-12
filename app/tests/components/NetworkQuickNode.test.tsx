import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { NetworkQuickNode } from "@/components/network/NetworkQuickNode";
import type { NetworkSnapshot } from "@/components/network/networkTypes";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

function mount(initialMode = "rule") {
  const names = Array.from(
    { length: 2000 },
    (_, index) => `Japan · Tokyo · ${index}`,
  );
  let selected = names[1999];
  vi.mocked(invoke).mockImplementation(async (cmd, data: any) => {
    if (cmd !== "network_command" || data.action !== "controller")
      throw new Error("Unexpected API");
    if (data.args.method === "PUT") {
      selected = data.args.body.name;
      return {};
    }
    return {
      proxies: {
        Work: { type: "Selector", now: selected, all: names },
        Auto: { type: "LoadBalance", now: "Seoul", all: ["Seoul", "Taipei"] },
        GLOBAL: { type: "Selector", now: "Global node", all: ["Global node"] },
        [names[0]]: { history: [{ delay: 83 }, { delay: 0 }] },
        [names[1999]]: { history: [{ delay: 180 }, { delay: 48 }] },
      },
    };
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (mode: string, generation: number) => (
    <QueryClientProvider client={client}>
      <NetworkQuickNode
        snapshot={
          {
            runtime: { phase: "running", generation },
            catalog: { settings: { mode } },
          } as NetworkSnapshot
        }
      />
    </QueryClientProvider>
  );
  const view = render(ui(initialMode, 7));
  return (mode: string, generation = 7) => view.rerender(ui(mode, generation));
}

async function openPicker() {
  const trigger = screen.getByRole("button", { name: "切换节点" });
  await waitFor(() => expect(trigger).toBeEnabled());
  fireEvent.click(trigger);
  const input = screen.getByRole("textbox", { name: "搜索节点" });
  expect(input).toHaveFocus();
  return { trigger, input };
}

it("bounds a 2,000-node group, pins the observed node and shows only existing measurements", async () => {
  mount();
  const { input } = await openPicker();
  const rows = within(
    screen.getByRole("group", { name: "当前节点选择" }),
  ).getAllByRole("button");
  expect(rows).toHaveLength(40);
  expect(rows[0]).toHaveAccessibleName("Japan · Tokyo · 1999");
  expect(rows[0]).toHaveAttribute("aria-pressed", "true");
  expect(rows[0]).toHaveTextContent("48 ms");
  expect(rows[1]).toHaveTextContent("超时");
  expect(rows[2]).toHaveTextContent("未测速");
  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(screen.getByText("2 / 50")).toBeInTheDocument();
  fireEvent.change(input, { target: { value: "  1897  jAPan " } });
  expect(screen.getByText("匹配 1 / 2000")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "Japan · Tokyo · 1897" }),
  ).toBeEnabled();
  fireEvent.change(input, { target: { value: "not-a-match" } });
  expect(screen.getByText("没有匹配的节点")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "显示全部节点" }));
  expect(screen.getByText("1 / 50")).toBeInTheDocument();
  expect(input).toHaveFocus();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("supports arrow and Enter selection while protecting input composition and restoring focus", async () => {
  const user = userEvent.setup();
  mount();
  const { trigger, input } = await openPicker();
  fireEvent.change(input, { target: { value: "1287" } });
  fireEvent.keyDown(input, { key: "ArrowDown", isComposing: true });
  expect(input).toHaveFocus();
  await user.keyboard("{ArrowDown}");
  expect(
    screen.getByRole("button", { name: "Japan · Tokyo · 1287" }),
  ).toHaveFocus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(screen.getByText("Japan · Tokyo · 1287")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledWith("network_command", {
    action: "controller",
    args: {
      method: "PUT",
      path: "/proxies/Work",
      body: { name: "Japan · Tokyo · 1287" },
      expectedGeneration: 7,
    },
  });
});

it("clears the filter before closing, prevents selection in automatic groups and drops stale controls", async () => {
  const user = userEvent.setup();
  const update = mount();
  const { trigger, input } = await openPicker();
  fireEvent.change(input, { target: { value: "Tokyo" } });
  await user.keyboard("{Escape}");
  expect(input).toHaveValue("");
  expect(input).toHaveFocus();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(trigger).toHaveFocus());
  await openPicker();
  fireEvent.change(screen.getByRole("combobox", { name: "代理组" }), {
    target: { value: "Auto" },
  });
  expect(screen.getByRole("button", { name: "Taipei" })).toBeDisabled();
  update("rule", 8);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await screen.findByText("Japan · Tokyo · 1999");
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("does not request nodes in direct mode or expose old group metadata when returning to direct mode", async () => {
  const update = mount("direct");
  expect(invoke).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "切换节点" })).toBeDisabled();
  update("global");
  await screen.findByText("Global node");
  update("direct");
  expect(screen.queryByText("Global node")).not.toBeInTheDocument();
  expect(screen.getByText("直连模式")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledTimes(1);
});
