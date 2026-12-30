// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { connectionScope, ConnectionScopeProvider } from "../../app/connection-scope.js";
import { usePreviewHeaders } from "./preview-headers.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

function panelHost() {
  return {
    close: vi.fn(), consumeIntent: vi.fn(), setDirty: vi.fn(), setBusy: vi.fn(),
    setSubtitle: vi.fn(), setChromeHidden: vi.fn(),
  };
}

function Viewer(props: {
  host: ReturnType<typeof panelHost>;
  viewKey: string;
  enabled: boolean;
}) {
  const { hidden, action } = usePreviewHeaders(props);
  return (
    <section aria-label={props.viewKey}>
      {!hidden && <h2>File controls</h2>}
      {action}
    </section>
  );
}

it("applies the saved choice to the next view and leaves other open viewers steady", () => {
  const files = panelHost();
  const pages = panelHost();
  const views = (page: string, enabled = true) => (
    <ConnectionScopeProvider scope={connectionScope("local", "host", "alice")}>
      <Viewer host={files} viewKey="Files" enabled={enabled} />
      <Viewer host={pages} viewKey={page} enabled />
    </ConnectionScopeProvider>
  );
  const view = render(views("Page 1"));
  const filePanel = within(screen.getByRole("region", { name: "Files" }));
  const toggle = filePanel.getByRole("button", { name: "Show headers" });
  expect(files.setChromeHidden).toHaveBeenLastCalledWith(true);
  expect(pages.setChromeHidden).toHaveBeenLastCalledWith(true);
  toggle.focus();
  fireEvent.click(toggle);
  expect(filePanel.getByRole("button", { name: "Hide headers" })).toHaveFocus();
  expect(files.setChromeHidden).toHaveBeenLastCalledWith(false);
  expect(pages.setChromeHidden).toHaveBeenLastCalledWith(true);
  view.rerender(views("Page 2"));
  expect(screen.getAllByRole("heading")).toHaveLength(2);
  expect(pages.setChromeHidden).toHaveBeenLastCalledWith(false);
  fireEvent.click(toggle);
  view.rerender(views("Page 2", false));
  expect(files.setChromeHidden).toHaveBeenLastCalledWith(false);
  expect(filePanel.getByRole("heading")).toBeVisible();
  view.rerender(views("Page 3"));
  expect(screen.getAllByRole("button", { name: "Show headers" })).toHaveLength(2);
  view.unmount();
  expect(files.setChromeHidden).toHaveBeenLastCalledWith(false);
  expect(pages.setChromeHidden).toHaveBeenLastCalledWith(false);
});

it("persists explicit Show across mounts, scoped to the connection and identity", () => {
  const host = panelHost();
  const panel = (id = "alice", profile = "work") => (
    <ConnectionScopeProvider scope={connectionScope(profile, "host", id)}>
      <Viewer host={host} viewKey="document" enabled />
    </ConnectionScopeProvider>
  );
  const view = render(panel());
  fireEvent.click(screen.getByRole("button", { name: "Show headers" }));
  view.unmount();
  const next = render(panel());
  expect(screen.getByRole("heading")).toBeVisible();
  next.rerender(panel("bob"));
  expect(screen.getByRole("button", { name: "Show headers" })).toBeVisible();
  next.rerender(panel("alice", "home"));
  expect(screen.getByRole("button", { name: "Show headers" })).toBeVisible();
  localStorage.setItem(localStorage.key(0)!, "malformed");
  next.rerender(panel());
  expect(screen.getByRole("button", { name: "Show headers" })).toBeVisible();
});

it("keeps the choice in memory for later opens when storage fails", () => {
  const denied = () => { throw new Error("storage denied"); };
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(denied);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(denied);
  const host = panelHost();
  const panel = (viewKey: string) => (
    <ConnectionScopeProvider scope={connectionScope("private", "host", "alice")}>
      <Viewer host={host} viewKey={viewKey} enabled />
    </ConnectionScopeProvider>
  );
  const view = render(panel("first"));
  fireEvent.click(screen.getByRole("button", { name: "Show headers" }));
  view.rerender(panel("second"));
  expect(screen.getByRole("heading")).toBeVisible();
});
