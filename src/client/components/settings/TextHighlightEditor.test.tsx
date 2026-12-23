// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TextHighlightSettings, UpdateTextHighlightsRequest } from "../../../shared/protocol/text-highlights.js";
import { navigate } from "../../app/router.js";
import { TextHighlightStore } from "../../stores/TextHighlightStore.js";
import { TextHighlightEditor } from "./TextHighlightEditor.js";

function fixture() {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  let saved: TextHighlightSettings = { enabled: true, revision: 3, rules: [] };
  const api = {
    readTextHighlights: vi.fn(async () => saved),
    updateTextHighlights: vi.fn(async ({ enabled, rules }: UpdateTextHighlightsRequest) => {
      saved = { enabled, rules, revision: saved.revision + 1 };
      return saved;
    }),
  };
  const store = new TextHighlightStore(api);
  render(<TextHighlightEditor store={store} />);
  const changeElsewhere = async (terms: string[]) => {
    saved = { ...saved, revision: saved.revision + 1, rules: [{ enabled: true, color: "cyan", bold: false, terms }] };
    await act(() => store.refresh());
  };
  return { store, api, changeElsewhere };
}

const button = (name: string) => screen.getByRole("button", { name });
const type = (name: string, value: string) => fireEvent.change(screen.getByRole("textbox", { name }), { target: { value } });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TextHighlightEditor", () => {
  it("edits, reorders and toggles rules locally until Save and restores them on Cancel", async () => {
    const { api, store } = fixture();
    await act(() => store.refresh());
    fireEvent.click(button("Add rule"));
    type("Terms for rule 1", "  ready, ABC-* ");
    expect(button("Bold for rule 1")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button("Bold for rule 1"));
    fireEvent.change(screen.getByRole("combobox", { name: "Color for rule 1" }), { target: { value: "amber" } });
    fireEvent.click(button("Add rule"));
    type("Terms for rule 2", "ready for review");
    fireEvent.click(button("Move rule 2 up"));
    expect(screen.getByLabelText("Terms for rule 1")).toHaveValue("ready for review");
    expect(screen.getByLabelText("Color for rule 2")).toHaveValue("amber");
    expect(button("Bold for rule 2")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("switch", { name: "Enable rule 2" }));
    expect(store.getSnapshot().settings?.rules).toEqual([]);
    expect(api.updateTextHighlights).not.toHaveBeenCalled();
    fireEvent.click(button("Save highlights"));
    await screen.findByText("Saved");
    expect(api.updateTextHighlights).toHaveBeenCalledWith({
      expectedRevision: 3,
      enabled: true,
      rules: [
        { color: "blue", enabled: true, bold: false, terms: ["ready for review"] },
        { color: "amber", enabled: false, bold: true, terms: ["ready", "ABC-*"] },
      ],
    });
    fireEvent.click(screen.getByRole("switch", { name: "Text highlights" }));
    expect(screen.getByRole("switch", { name: "Text highlights" })).not.toBeChecked();
    fireEvent.click(button("Remove rule 2"));
    fireEvent.click(button("Cancel"));
    expect(screen.getByRole("switch", { name: "Text highlights" })).toBeChecked();
    expect(screen.getByLabelText("Terms for rule 2")).toHaveValue("ready, ABC-*");
  });

  it("saves and cancels a change to just the weight of one rule", async () => {
    const { api, changeElsewhere } = fixture();
    await changeElsewhere(["ready"]);
    fireEvent.click(button("Bold for rule 1"));
    expect(button("Save highlights")).toBeEnabled();
    fireEvent.click(button("Cancel"));
    expect(button("Bold for rule 1")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button("Bold for rule 1"));
    fireEvent.click(button("Save highlights"));
    await screen.findByText("Saved");
    expect(api.updateTextHighlights).toHaveBeenCalledWith({
      expectedRevision: 4, enabled: true, rules: [{ enabled: true, color: "cyan", bold: true, terms: ["ready"] }],
    });
    expect(button("Bold for rule 1")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button("Bold for rule 1"));
    fireEvent.click(button("Save highlights"));
    await screen.findByText("Saved");
    expect(button("Bold for rule 1")).toHaveAttribute("aria-pressed", "false");
  });

  it("marks invalid terms and blocks saving until they are fixed", async () => {
    const { store } = fixture();
    await act(() => store.refresh());
    fireEvent.click(button("Add rule"));
    type("Terms for rule 1", "a*b*");
    expect(screen.getByRole("alert")).toHaveTextContent("Use at most one * per term");
    expect(screen.getByLabelText("Terms for rule 1")).toHaveAttribute("aria-invalid", "true");
    expect(button("Save highlights")).toBeDisabled();
    type("Terms for rule 1", "a*b");
    expect(button("Save highlights")).toBeEnabled();
  });

  it("follows saved rules until editing and protects a draft through failed saves and conflicts", async () => {
    const { api, changeElsewhere } = fixture();
    await changeElsewhere(["saved"]);
    expect(screen.getByLabelText("Terms for rule 1")).toHaveValue("saved");
    type("Terms for rule 1", "mine");
    api.updateTextHighlights.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(button("Save highlights"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save");
    expect(screen.getByLabelText("Terms for rule 1")).toHaveValue("mine");
    await changeElsewhere(["another", "device"]);
    expect(screen.getByRole("alert")).toHaveTextContent("changed on another device");
    expect(screen.getByLabelText("Terms for rule 1")).toHaveValue("mine");
    expect(button("Save highlights")).toBeDisabled();
    fireEvent.click(button("Discard and reload"));
    expect(screen.getByLabelText("Terms for rule 1")).toHaveValue("another, device");
    expect(button("Save highlights")).toBeDisabled();
  });

  it("never announces a conflict during a successful save", async () => {
    const { changeElsewhere } = fixture();
    await changeElsewhere(["old"]);
    type("Terms for rule 1", "one,two");
    const alerts: string[] = [];
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.oldValue === "alert" || (record.target as Element).getAttribute("role") === "alert") {
          alerts.push(record.target.textContent!);
        }
      }
    });
    observer.observe(screen.getByText("Unsaved changes").parentElement!, {
      attributes: true, attributeFilter: ["role"], attributeOldValue: true, subtree: true,
    });
    try {
      // Observe intermediate DOM updates without batching the whole save in act().
      const saved = screen.findByText("Saved");
      button("Save highlights").click();
      await saved;
      expect(alerts).toEqual([]);
    } finally {
      observer.disconnect();
    }
  });

  it("recognizes a committed save after a lost response even if comma spacing differs", async () => {
    const { api, changeElsewhere } = fixture();
    await changeElsewhere(["old"]);
    type("Terms for rule 1", "one,two");
    api.updateTextHighlights.mockRejectedValueOnce(new Error("response lost"));
    fireEvent.click(button("Save highlights"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save");
    await changeElsewhere(["one", "two"]);
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(screen.getByLabelText("Terms for rule 1")).toHaveValue("one, two");
    expect(button("Save highlights")).toBeDisabled();
    expect(api.updateTextHighlights).toHaveBeenCalledOnce();
  });

  it("keeps new edits on top of the revision recovered after a lost save response", async () => {
    const { api, changeElsewhere } = fixture();
    await changeElsewhere(["old"]);
    type("Terms for rule 1", "one,two");
    api.updateTextHighlights.mockRejectedValueOnce(new Error("response lost"));
    fireEvent.click(button("Save highlights"));
    await screen.findByRole("alert");
    type("Terms for rule 1", "one,two,three");
    await changeElsewhere(["one", "two"]);
    expect(screen.getByLabelText("Terms for rule 1")).toHaveValue("one,two,three");
    fireEvent.click(button("Save highlights"));
    await screen.findByText("Saved");
    expect(api.updateTextHighlights).toHaveBeenLastCalledWith({
      expectedRevision: 5, enabled: true, rules: [{ enabled: true, color: "cyan", bold: false, terms: ["one", "two", "three"] }],
    });
  });

  it("protects edits through a pending save and resumes navigation only after a successful retry", async () => {
    navigate("/settings/appearance", { replace: true });
    const { api, store } = fixture();
    await act(() => store.refresh());
    let rejectSave!: (error: Error) => void;
    api.updateTextHighlights.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSave = reject; }));
    fireEvent.click(button("Add rule"));
    type("Terms for rule 1", "mine");
    fireEvent.click(button("Save highlights"));
    act(() => navigate("/settings/general"));
    expect(window.location.pathname).toBe("/settings/appearance");
    expect(button("Discard and leave")).toBeDisabled();

    await act(async () => rejectSave(new Error("offline")));
    expect(button("Discard and leave")).toBeEnabled();
    fireEvent.click(button("Keep editing"));
    expect(window.location.pathname).toBe("/settings/appearance");
    expect(screen.getByLabelText("Terms for rule 1")).toHaveValue("mine");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save");

    fireEvent.click(button("Save highlights"));
    act(() => navigate("/settings/general"));
    expect(window.location.pathname).toBe("/settings/appearance");
    await waitFor(() => expect(window.location.pathname).toBe("/settings/general"));
    expect(store.getSnapshot().settings?.rules[0]?.terms).toEqual(["mine"]);
  });

  it("retries a failed load and guards navigation away from edits", async () => {
    navigate("/settings/appearance", { replace: true });
    const { api, store } = fixture();
    api.readTextHighlights.mockRejectedValueOnce(new Error("offline"));
    await act(() => store.refresh());
    fireEvent.click(button("Retry"));
    fireEvent.click(await screen.findByRole("button", { name: "Add rule" }));
    act(() => navigate("/settings/general"));
    expect(window.location.pathname).toBe("/settings/appearance");
    fireEvent.click(await screen.findByRole("button", { name: "Discard and leave" }));
    await waitFor(() => expect(window.location.pathname).toBe("/settings/general"));
  });
});
