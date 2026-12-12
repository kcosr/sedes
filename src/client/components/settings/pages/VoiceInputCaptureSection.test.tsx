// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const capture = vi.hoisted(() => ({
  status: vi.fn(), setEnabled: vi.fn(), clear: vi.fn(), exportZip: vi.fn(), available: true,
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isPluginAvailable: (name: string) => capture.available && name === "VoiceInputCapture" },
  registerPlugin: () => capture,
}));
vi.mock("../../../app/client-platform.js", () => ({ isAndroidClient: () => true }));
import { VoiceInputCaptureSection } from "./VoiceInputCaptureSection.js";

afterEach(() => { cleanup(); vi.resetAllMocks(); capture.available = true; });

it("only offers sensitive capture when the diagnostic plugin is installed", () => {
  capture.available = false;
  const { container } = render(<VoiceInputCaptureSection />);
  expect(container).toBeEmptyDOMElement();
  expect(capture.status).not.toHaveBeenCalled();
});

it.each([
  { enabled: true, count: 0, message: "Capture turned off." },
  { enabled: false, count: 1, message: "Recordings cleared." },
])("clears capture with enabled=$enabled and count=$count", async ({ enabled, count, message }) => {
  let state = { enabled, count };
  capture.status.mockImplementation(async () => state);
  capture.clear.mockImplementation(async () => (state = { enabled: false, count: 0 }));
  render(<VoiceInputCaptureSection />);
  const clear = screen.getByRole("button", { name: "Clear recordings" });
  await waitFor(() => expect(clear).toBeEnabled());
  fireEvent.click(clear);
  await screen.findByText(message);
  expect(clear).toBeDisabled();
  expect(screen.getByRole("switch", { name: "Voice input capture" })).toHaveAttribute("data-state", "unchecked");
});

it("opts in separately and handles cancellation, save and clear", async () => {
  let state = { enabled: false, count: 0 };
  capture.status.mockImplementation(async () => state);
  capture.setEnabled.mockImplementation(async () => (state = { enabled: true, count: 1 }));
  capture.exportZip.mockResolvedValueOnce({ saved: false }).mockResolvedValueOnce({ saved: true });
  capture.clear.mockImplementation(async () => (state = { enabled: false, count: 0 }));
  render(<VoiceInputCaptureSection />);
  const toggle = screen.getByRole("switch", { name: "Voice input capture" });
  const save = screen.getByRole("button", { name: "Export voice diagnostics" });
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(save).toBeDisabled();
  fireEvent.click(toggle);
  await waitFor(() => expect(save).toBeEnabled());
  expect(capture.setEnabled).toHaveBeenCalledWith({ enabled: true });
  fireEvent.click(save);
  await screen.findByText("Export canceled.");
  fireEvent.click(save);
  await screen.findByText("Voice diagnostics ZIP saved.");
  fireEvent.click(screen.getByRole("button", { name: "Clear recordings" }));
  await screen.findByText("Recordings cleared and capture turned off.");
  expect(save).toBeDisabled();
  expect(toggle).toHaveAttribute("data-state", "unchecked");
});
