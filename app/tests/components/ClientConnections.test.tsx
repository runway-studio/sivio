import { QueryClientProvider } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ClientConnections } from "@/components/models/ClientConnections";
import type { ModelClientId } from "@/components/models/modelClients";
import { hasUnsavedChanges } from "@/lib/unsavedChanges";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const ipc = vi.mocked(invoke);
const connection = {
  id: "demo-api",
  name: "开发环境",
  endpoint: "https://example.test/v1",
  protocol: "openai-completions",
  models: ["model-a", "model-b"],
  hasKey: true,
  readOnly: false,
};
const catalog = {
  connections: [connection],
  revision: "revision-1",
  location: "~/profiles/desktop/cordis.patch.yml",
  exists: true,
};

function mount(client: ModelClientId = "dsh") {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ClientConnections client={client} />
    </QueryClientProvider>,
  );
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

beforeEach(() => {
  ipc.mockReset().mockResolvedValue(catalog);
});

it.each(["dsh", "kimi", "copilot", "agy", "workbuddy", "omp"] as const)(
  "首次打开 %s 只读取该客户端，不写配置或启动会话",
  async (client) => {
    mount(client);
    await screen.findByText(connection.name);
    expect(ipc).toHaveBeenCalledTimes(1);
    expect(ipc).toHaveBeenCalledWith("read_client_connections", {
      client,
      profile: client === "dsh" ? "desktop" : "",
    });
  },
);

it("WorkBuddy 原生连接仅供查看，不能编辑或移除", async () => {
  ipc.mockResolvedValueOnce({
    ...catalog,
    connections: [{ ...connection, readOnly: true }],
  });
  mount("workbuddy");
  await screen.findByText(connection.name);
  expect(screen.getByText(/只读/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /编辑|移除/ })).toBeNull();
  expect(ipc).toHaveBeenCalledTimes(1);
});

it("读取失败时禁止添加，手动重新读取后恢复可用状态", async () => {
  ipc.mockRejectedValueOnce("配置格式不受支持，请检查原文件。");
  mount("omp");
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("配置格式不受支持");
  expect(screen.getByRole("button", { name: "添加连接" })).toBeDisabled();
  expect(ipc).toHaveBeenCalledTimes(1);
  fireEvent.click(within(alert).getByRole("button", { name: "重新读取" }));
  await screen.findByText(connection.name);
  expect(screen.getByRole("button", { name: "添加连接" })).toBeEnabled();
  expect(ipc).toHaveBeenCalledTimes(2);
  expect(ipc).toHaveBeenLastCalledWith("read_client_connections", {
    client: "omp",
    profile: "",
  });
});

it("更换接口地址必须重新输入密钥，放弃编辑不写入", async () => {
  mount();
  await screen.findByText(connection.name);
  click("编辑");
  fill("接口地址", "https://changed.example.test/v1");
  const save = screen.getByRole("button", { name: "保存连接" });
  expect(save).toBeDisabled();
  expect(screen.getByLabelText("API Key")).toBeRequired();
  fill("API Key", "test-only-replacement");
  expect(save).toBeEnabled();
  click("取消");
  click("放弃更改");
  expect(screen.getByText(connection.endpoint)).toBeInTheDocument();
  expect(hasUnsavedChanges()).toBe(false);
  expect(ipc).toHaveBeenCalledTimes(1);
});

it("切换 DeepSeek Harness 环境后按新版本确认写入，密钥留空时保留原值", async () => {
  const web = { ...connection, name: "网页测试" };
  const saved = { ...web, name: "网页生产" };
  ipc
    .mockResolvedValueOnce(catalog)
    .mockResolvedValueOnce({
      ...catalog,
      revision: "web-1",
      connections: [web],
      location: "~/profiles/web/cordis.patch.yml",
    })
    .mockResolvedValueOnce({
      ...catalog,
      revision: "web-2",
      connections: [saved],
      location: "~/profiles/web/cordis.patch.yml",
    });
  mount();
  await screen.findByText(connection.name);
  fill("环境", "web");
  await screen.findByText(web.name);
  expect(screen.queryByText(connection.name)).toBeNull();
  expect(ipc).toHaveBeenNthCalledWith(2, "read_client_connections", {
    client: "dsh",
    profile: "web",
  });
  click("编辑");
  expect(screen.getByLabelText("环境")).toBeDisabled();
  expect(screen.getByLabelText("供应商 ID")).toBeDisabled();
  const key = screen.getByLabelText("API Key");
  expect(key).toHaveAttribute("type", "password");
  expect(key).toHaveValue("");
  expect(key).toHaveAttribute("placeholder", "留空保留原密钥");
  fill("显示名称", saved.name);
  expect(hasUnsavedChanges()).toBe(true);
  click("保存连接");
  expect(ipc).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("dialog")).toHaveTextContent(
    "DeepSeek Harness / web / demo-api",
  );
  click("确认保存");
  await waitFor(() =>
    expect(ipc).toHaveBeenNthCalledWith(3, "edit_client_connection", {
      client: "dsh",
      profile: "web",
      revision: "web-1",
      edit: {
        action: "update",
        id: saved.id,
        name: saved.name,
        endpoint: saved.endpoint,
        protocol: saved.protocol,
        models: saved.models,
        apiKey: "",
      },
    }),
  );
  await screen.findByText(saved.name);
  expect(hasUnsavedChanges()).toBe(false);
});

it("新建连接先确认，摘要不显示密钥，写入冲突时保留可修改的草稿", async () => {
  const conflict = "配置已被修改，请先重新读取，核对后再保存。";
  const apiKey = "test-only-placeholder";
  ipc
    .mockResolvedValueOnce({ ...catalog, exists: false, connections: [] })
    .mockRejectedValueOnce(conflict);
  mount();
  fireEvent.click(
    await screen.findByRole("button", { name: "添加第一个连接" }),
  );
  fill("供应商 ID", connection.id);
  fill("显示名称", connection.name);
  fill("接口地址", connection.endpoint);
  fill("模型 ID", connection.models.join("， "));
  expect(screen.getByRole("button", { name: "保存连接" })).toBeDisabled();
  fill("API Key", apiKey);
  click("保存连接");
  expect(ipc).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog")).not.toHaveTextContent(apiKey);
  click("确认保存");
  await screen.findByText(conflict);
  expect(ipc).toHaveBeenCalledTimes(2);
  expect(ipc).toHaveBeenLastCalledWith("edit_client_connection", {
    client: "dsh",
    profile: "desktop",
    revision: catalog.revision,
    edit: {
      action: "create",
      id: connection.id,
      name: connection.name,
      endpoint: connection.endpoint,
      protocol: connection.protocol,
      models: connection.models,
      apiKey,
    },
  });
  expect(screen.getByLabelText("显示名称")).toHaveValue(connection.name);
  expect(screen.getByLabelText("接口地址")).toHaveValue(connection.endpoint);
  expect(hasUnsavedChanges()).toBe(true);
  click("重新读取");
  expect(ipc).toHaveBeenCalledTimes(2);
  click("放弃并重新读取");
  await screen.findByText(connection.name);
  expect(ipc).toHaveBeenCalledTimes(3);
  expect(hasUnsavedChanges()).toBe(false);
});

it("确认移除后仅发送目标连接 ID 和版本，按返回的目录刷新", async () => {
  ipc.mockResolvedValueOnce(catalog).mockResolvedValueOnce({
    ...catalog,
    connections: [],
    revision: "revision-2",
  });
  mount("copilot");
  await screen.findByText(connection.name);
  click("移除");
  expect(screen.getByRole("dialog")).toHaveTextContent(connection.id);
  expect(ipc).toHaveBeenCalledTimes(1);
  click("确认移除");
  await screen.findByText("暂无自定义连接");
  expect(screen.queryByText(connection.name)).toBeNull();
  expect(ipc).toHaveBeenCalledTimes(2);
  expect(ipc).toHaveBeenLastCalledWith("edit_client_connection", {
    client: "copilot",
    profile: "",
    revision: catalog.revision,
    edit: { action: "remove", id: connection.id },
  });
});

it("Antigravity 仅在用户操作后按选定连接和当前版本启动", async () => {
  ipc
    .mockResolvedValueOnce({
      ...catalog,
      connections: [{ ...connection, protocol: "gemini", models: ["Gemini"] }],
    })
    .mockResolvedValueOnce(undefined);
  mount("agy");
  await screen.findByText(connection.name);
  expect(ipc).toHaveBeenCalledTimes(1);
  click("启动");
  await waitFor(() =>
    expect(ipc).toHaveBeenLastCalledWith("launch_client_connection", {
      client: "agy",
      id: connection.id,
      revision: catalog.revision,
    }),
  );
});
