import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { lazyView } from "@/components/shell/lazyView";
import { reportFrontendError } from "@/lib/frontendLogger";

vi.mock("@/lib/frontendLogger", () => ({ reportFrontendError: vi.fn() }));

describe("lazyView", () => {
  it("keeps the surrounding UI mounted and retries a failed import in place", async () => {
    const error = new Error("missing chunk");
    const load = vi.fn(async () => ({ label }: { label: string }) => (
      <span>{label}</span>
    ));
    load.mockRejectedValueOnce(error);
    const Page = lazyView(load);
    const shell = (label: string) => (
      <>
        <input aria-label="draft" />
        <Page label={label} />
      </>
    );
    const { rerender } = render(shell("first"));
    expect(screen.getByRole("status")).toHaveTextContent("正在加载");
    fireEvent.change(screen.getByLabelText("draft"), {
      target: { value: "keep" },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("加载失败");
    expect(reportFrontendError).toHaveBeenCalledWith("view_import", error);
    rerender(shell("latest"));
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("latest")).toBeInTheDocument();
    expect(screen.getByLabelText("draft")).toHaveValue("keep");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("waits for a first open and keeps the loaded panel mounted through close", async () => {
    const load = vi.fn(async () => ({ open }: { open: boolean }) => (
      <span>{open ? "open" : "closing"}</span>
    ));
    const Panel = lazyView(load, ({ open }) => ({ open, onClose: vi.fn() }));
    const { rerender } = render(<Panel open={false} />);
    expect(load).not.toHaveBeenCalled();
    rerender(<Panel open />);
    expect(await screen.findByText("open")).toBeInTheDocument();
    rerender(<Panel open={false} />);
    expect(screen.getByText("closing")).toBeInTheDocument();
    rerender(<Panel open />);
    expect(screen.getByText("open")).toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("cannot open a late editor after navigation closed it", async () => {
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    const Panel = lazyView(
      async () => {
        await pending;
        return ({ open }: { open: boolean }) =>
          open ? <span>editor</span> : null;
      },
      ({ open }) => ({ open, onClose: vi.fn() }),
    );
    const { rerender } = render(<Panel open />);
    expect(screen.getByRole("status")).toBeInTheDocument();
    rerender(<Panel open={false} />);
    await act(async () => resolve());
    expect(screen.queryByText("editor")).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
