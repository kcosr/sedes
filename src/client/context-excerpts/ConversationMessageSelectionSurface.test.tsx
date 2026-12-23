// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect } from "react";
import { getHighlightQuestions, setHighlightQuestions } from "../app/settings.js";
import { MarkdownContent } from "../components/conversation/MarkdownContent.js";
import { rehypeAssistantQuestions } from "../components/conversation/assistant-questions.js";
import { compileTextHighlights, TextHighlightContext } from "../components/conversation/text-highlights.js";
import { TurnSummaryRow } from "../components/thread/TurnSummaryRow.js";
import { ComposerDraftProvider, useComposerDraftCoordinator, type ContextExcerptStagingTarget } from "./coordinator.js";
import {
  ConversationMessageSelectionSurface,
  conversationMessageSelectableTextProps,
} from "./ConversationMessageSelectionSurface.js";

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.restoreAllMocks();
});

describe("ConversationMessageSelectionSurface", () => {
  it("captures multiline summary text across a question and retires a pending note when the summary changes", async ({ onTestFinished }) => {
    const highlightQuestions = getHighlightQuestions();
    setHighlightQuestions(true);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    onTestFinished(() => {
      act(() => setHighlightQuestions(highlightQuestions));
      vi.unstubAllGlobals();
    });

    const target = stagingTarget();
    const source = { kind: "turn_summary", threadId: crypto.randomUUID(), turnId: "first-turn" } as const;
    function StagingConsumer() {
      const coordinator = useComposerDraftCoordinator();
      useLayoutEffect(() => coordinator?.registerConsumer({
        ...target,
        stageTaskReference: () => ({ ok: true }),
      }), [coordinator]);
      return null;
    }
    const highlights = compileTextHighlights({
      enabled: true,
      rules: [{ enabled: true, color: "violet", bold: true, terms: ["region"] }],
    });
    const body = (revision: number, ending: string) => (
      <ComposerDraftProvider threadId={source.threadId}>
        <StagingConsumer />
        <TextHighlightContext.Provider value={highlights}>
          <TurnSummaryRow
            threadId={source.threadId}
            turnId={source.turnId}
            revision={revision}
            text={`# Deployment\n\n**Before.**\n\nWhich region?\n\n${ending}`}
          />
        </TextHighlightContext.Provider>
      </ComposerDraftProvider>
    );
    const { rerender } = render(body(1, "After."));
    const keyword = screen.getByText("region");
    expect(keyword).toHaveAttribute("data-text-highlight", "violet");
    fireEvent.click(keyword);
    const editor = await screen.findByRole("toolbar");
    expect(within(editor).getByRole("blockquote").textContent).toBe("Which region?");
    fireEvent.change(within(editor).getByRole("textbox"), { target: { value: "Stale note" } });
    rerender(body(2, "After the update."));
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(target.stage).not.toHaveBeenCalled();

    selectAcross(screen.getByText("Before.").firstChild!, screen.getByText("After the update.").firstChild!);
    fireEvent(document, new Event("selectionchange"));
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    expect(target.stage).toHaveBeenCalledWith(expect.objectContaining({
      excerpt: "Before.\nWhich region?\nAfter the update.",
      source: { ...source, summaryRevision: 2 },
      locator: {
        kind: "text_quote",
        headingTrail: ["Deployment"],
        sourceStartLine: 3,
        sourceEndLine: 7,
      },
    }));
  });

  it("stages exact settled plain text with normalized item provenance", async () => {
    const target = stagingTarget({
      stage: vi.fn(() => ({ ok: true as const })),
    });
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "normalized-user-item-1", itemRevision: 7 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>
          Before selected after
        </span>
      </ConversationMessageSelectionSurface>,
    );

    selectText(screen.getByText("Before selected after").firstChild!, 7, 15);
    expect(document.getSelection()?.toString()).toBe("selected");
    fireEvent(document, new Event("selectionchange"));
    const editor = await screen.findByRole("toolbar", {
      name: "Selected message text actions",
    });
    expect(within(editor).getByRole("blockquote")).toHaveTextContent("selected");
    expect(editor.firstElementChild).toHaveAttribute("data-quote-kind", "selection");
    expect(within(editor).queryByText("Selected message text", { exact: true })).not.toBeInTheDocument();
    expect(within(editor).queryByText("Add an optional note", { exact: true })).not.toBeInTheDocument();
    expect(within(editor).queryByText("Note about selected text", { exact: true })).not.toBeInTheDocument();
    expect(within(editor).getByRole("textbox", { name: "Note about selected message text" })).toBeVisible();
    expect(within(editor).getByRole("textbox")).toHaveFocus();
    expect(within(editor).queryByRole("button", { name: "Add note…" })).not.toBeInTheDocument();
    fireEvent.click(within(editor).getByRole("button", { name: "Add" }));

    expect(target.stage).toHaveBeenCalledWith({
      id: expect.any(String),
      excerpt: "selected",
      source: {
        kind: "conversation_message",
        itemId: "normalized-user-item-1",
        itemRevision: 7,
      },
      locator: {
        kind: "text_quote",
        prefix: "Before ",
        suffix: " after",
      },
    });
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("uses existing Markdown source hints for settled assistant text", async () => {
    const target = stagingTarget();
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "normalized-assistant-item-1", itemRevision: 9 }}
        selectionKind="markdown"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <MarkdownContent sourcePositionMetadata>
          {"# Guide\n\nBefore **selected** after"}
        </MarkdownContent>
      </ConversationMessageSelectionSurface>,
    );

    selectText(screen.getByText("selected").firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await screen.findByRole("toolbar");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(target.stage).toHaveBeenCalledWith(
      expect.objectContaining({
        excerpt: "selected",
        source: {
          kind: "conversation_message",
          itemId: "normalized-assistant-item-1",
          itemRevision: 9,
        },
        locator: {
          kind: "text_quote",
          prefix: "Before ",
          suffix: " after",
          headingTrail: ["Guide"],
          sourceStartLine: 3,
          sourceEndLine: 3,
        },
      }),
    );
  });

  it("keeps the edited quote open when touching the source and when delivery fails", async () => {
    const attachAndSubmit = vi.fn(() => ({
      ok: false as const,
      reason: "Wait for attachment uploads to finish before sending.",
    }));
    const target = stagingTarget({ attachAndSubmit });
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "normalized-user-item-1", itemRevision: 7 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>Select this text</span>
      </ConversationMessageSelectionSurface>,
    );

    const source = screen.getByText("Select this text");
    selectText(source.firstChild!, 0, 6);
    fireEvent(document, new Event("selectionchange"));
    const toolbar = await screen.findByRole("toolbar");
    const note = within(toolbar).getByRole("textbox");
    expect(note).toHaveFocus();
    document.getSelection()?.removeAllRanges();
    fireEvent(document, new Event("selectionchange"));
    await delay(20);
    expect(within(toolbar).getByRole("blockquote")).toHaveTextContent("Select");
    fireEvent.change(note, {
      target: { value: "Explain this." },
    });
    selectText(source.firstChild!, 0, 6);
    expect(fireEvent.copy(source)).toBe(true);
    expect(screen.getByRole("toolbar")).toBe(toolbar);
    fireEvent.touchStart(source, { touches: [{ identifier: 1, target: source }] });
    fireEvent.touchEnd(source, { touches: [] });
    await delay(20);
    expect(note).toBeVisible();
    expect(note).toHaveValue("Explain this.");
    expect(within(toolbar).getByRole("blockquote")).toHaveTextContent("Select");
    fireEvent.keyDown(note, { key: "Enter", metaKey: true, shiftKey: true });

    expect(attachAndSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ excerpt: "Select", note: "Explain this." }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Wait for attachment uploads to finish before sending.",
    );
    expect(screen.getByRole("toolbar")).toBeInTheDocument();
    expect(note).toHaveValue("Explain this.");
  });

  it("opens Add note directly for the whole question and keeps its source hints", async () => {
    const user = userEvent.setup();
    const target = stagingTarget();
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "assistant-question", itemRevision: 3 }}
        selectionKind="markdown"
        questionNotes
        stagingTarget={target}
      >
        <MarkdownContent sourcePositionMetadata rehypePlugins={[rehypeAssistantQuestions]}>
          {"# Guide\n\nTests passed. Should I run the **full suite**? The build is ready."}
        </MarkdownContent>
      </ConversationMessageSelectionSurface>,
    );

    const trigger = screen.getByRole("button", { name: "Add note to question “Should I run the full suite?”" });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("blockquote")).toHaveTextContent("Should I run the full suite?");
    expect(screen.getByRole("textbox", { name: "Note about selected message text" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();

    const writeText = vi.fn(async () => undefined);
    setClipboard(writeText);
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(writeText).toHaveBeenCalledWith("Should I run the full suite?");
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("full suite"));
    expect(screen.getByRole("blockquote")).toHaveTextContent("Should I run the full suite?");
    const note = screen.getByRole("textbox", { name: "Note about selected message text" });
    expect(note).toHaveFocus();
    expect(note).toHaveAttribute("rows", "2");
    expect(screen.getByRole("button", { name: "Copy" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add & send" })).toBeEnabled();
    fireEvent.change(note, { target: { value: "Yes, please." } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    expect(target.stage).toHaveBeenCalledWith(expect.objectContaining({
      excerpt: "Should I run the full suite?",
      note: "Yes, please.",
      source: {
        kind: "conversation_message",
        itemId: "assistant-question",
        itemRevision: 3,
        quoteKind: "question",
      },
      locator: {
        kind: "text_quote",
        prefix: "Tests passed. ",
        suffix: " The build is ready.",
        headingTrail: ["Guide"],
        sourceStartLine: 3,
        sourceEndLine: 3,
      },
    }));
    expect(target.attachAndSubmit).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  });

  it.each(["selection", "question"] as const)("dismisses a %s editor on an outside click and keeps it open during a touch scroll", async (opening) => {
    const user = userEvent.setup();
    const target = stagingTarget();
    render(
      <>
        <ConversationMessageSelectionSurface
          enabled
          source={{ kind: "conversation_message", itemId: "assistant-question", itemRevision: 1 }}
          selectionKind="markdown"
          selectionDebounceMilliseconds={0}
          questionNotes
          stagingTarget={target}
        >
          <MarkdownContent sourcePositionMetadata rehypePlugins={[rehypeAssistantQuestions]}>
            {"Should I run the tests?\n\nIt may take a minute."}
          </MarkdownContent>
        </ConversationMessageSelectionSurface>
        <button type="button">Outside action</button>
      </>,
    );

    const source = screen.getByText("It may take a minute.");
    const outside = screen.getByRole("button", { name: "Outside action" });
    const openEditor = async () => {
      if (opening === "question") {
        await user.click(screen.getByText("Should I run the tests?"));
      } else {
        selectText(source.firstChild!);
        fireEvent(document, new Event("selectionchange"));
      }
      const note = await screen.findByRole("textbox");
      expect(note).toHaveFocus();
      return note;
    };
    const note = await openEditor();
    await user.type(note, "Run them.");
    document.getSelection()?.removeAllRanges();
    fireEvent(document, new Event("selectionchange"));
    fireEvent.touchStart(source, { touches: [{ identifier: 1, target: source, clientY: 300 }] });
    fireEvent.touchMove(source, { touches: [{ identifier: 1, target: source, clientY: 240 }] });
    fireEvent.touchEnd(source, { touches: [] });
    await delay(20);
    expect(note).toHaveValue("Run them.");

    await user.click(outside);
    expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
    expect(outside).toHaveFocus();
    expect(target.stage).not.toHaveBeenCalled();
    expect(await openEditor()).toHaveValue("");
  });

  it.each([
    { detail: 2 },
    { detail: 1, shiftKey: true },
    { detail: 1 },
  ])("preserves native text selection for a highlighted question with %o", async (click) => {
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "assistant-question", itemRevision: 1 }}
        selectionKind="markdown"
        questionNotes
        selectionDebounceMilliseconds={0}
        stagingTarget={stagingTarget()}
      >
        <MarkdownContent sourcePositionMetadata rehypePlugins={[rehypeAssistantQuestions]}>
          {"Should I run the **full suite**?"}
        </MarkdownContent>
      </ConversationMessageSelectionSurface>,
    );

    const words = screen.getByText("full suite");
    selectText(words.firstChild!);
    fireEvent.click(words, click);
    expect(document.getSelection()?.toString()).toBe("full suite");
    fireEvent(document, new Event("selectionchange"));
    const actions = await screen.findByRole("toolbar");
    expect(within(actions).getByRole("button", { name: "Add" })).toBeEnabled();
    expect(within(actions).getByRole("blockquote")).toHaveTextContent("full suite");
    expect(within(actions).getByRole("blockquote")).toHaveAttribute("data-quote-kind", "selection");
    expect(within(actions).getByRole("textbox")).toHaveFocus();
  });

  it("replaces an empty quote on reselection and preserves a typed note through a selection drag", async () => {
    const target = stagingTarget();
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "assistant-question", itemRevision: 1 }}
        selectionKind="markdown"
        questionNotes
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <MarkdownContent sourcePositionMetadata rehypePlugins={[rehypeAssistantQuestions]}>
          {"Should I send it?\n\nAnother sentence to select."}
        </MarkdownContent>
      </ConversationMessageSelectionSurface>,
    );

    const question = screen.getByText("Should I send it?");
    const sentence = screen.getByText("Another sentence to select.");
    const editor = () => within(screen.getByRole("toolbar"));
    fireEvent.click(question);
    expect(editor().getByRole("blockquote")).toHaveTextContent("Should I send it?");
    expect(editor().getByRole("textbox")).toHaveFocus();

    fireEvent.pointerDown(sentence, { button: 0, isPrimary: true, pointerType: "mouse" });
    selectText(sentence.firstChild!);
    fireEvent(document, new Event("selectionchange"));
    fireEvent.pointerUp(sentence, { button: 0, isPrimary: true, pointerType: "mouse" });
    fireEvent.click(sentence);
    await waitFor(() => expect(editor().getByRole("blockquote")).toHaveTextContent(sentence.textContent!));

    expect(editor().getByRole("textbox")).toHaveFocus();
    selectText(sentence.firstChild!, 0, 7);
    fireEvent(document, new Event("selectionchange"));
    await waitFor(() => expect(editor().getByRole("blockquote").textContent).toBe("Another"));

    const note = editor().getByRole("textbox");
    expect(note).toHaveFocus();
    fireEvent.change(note, { target: { value: "Keep this note." } });
    fireEvent.pointerDown(question, { button: 0, isPrimary: true, pointerType: "mouse" });
    selectText(question.firstChild!);
    fireEvent(document, new Event("selectionchange"));
    fireEvent.pointerUp(question, { button: 0, isPrimary: true, pointerType: "mouse" });
    fireEvent.click(question);
    await delay(20);
    expect(editor().getByRole("blockquote").textContent).toBe("Another");
    expect(editor().getByRole("textbox")).toHaveValue("Keep this note.");
    fireEvent.click(editor().getByRole("button", { name: "Add" }));
    expect(target.stage).toHaveBeenCalledWith(expect.objectContaining({
      excerpt: "Another", note: "Keep this note.",
    }));
  });

  it("rejects cross-message and control-spanning selections", async () => {
    const target = stagingTarget();
    const { rerender } = render(
      <>
        <ConversationMessageSelectionSurface
          enabled
          source={{ kind: "conversation_message", itemId: "item-one", itemRevision: 1 }}
          selectionKind="plain_text"
          selectionDebounceMilliseconds={0}
          stagingTarget={target}
        >
          <span {...conversationMessageSelectableTextProps}>First message</span>
        </ConversationMessageSelectionSurface>
        <ConversationMessageSelectionSurface
          enabled
          source={{ kind: "conversation_message", itemId: "item-two", itemRevision: 1 }}
          selectionKind="plain_text"
          selectionDebounceMilliseconds={0}
          stagingTarget={target}
        >
          <span {...conversationMessageSelectableTextProps}>Second message</span>
        </ConversationMessageSelectionSurface>
      </>,
    );
    selectAcross(
      screen.getByText("First message").firstChild!,
      screen.getByText("Second message").firstChild!,
    );
    fireEvent(document, new Event("selectionchange"));
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());

    rerender(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "item-one", itemRevision: 1 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>Ordinary text</span>
        <button type="button">Message control</button>
      </ConversationMessageSelectionSurface>,
    );
    selectAcross(
      screen.getByText("Ordinary text").firstChild!,
      screen.getByText("Message control").firstChild!,
    );
    fireEvent(document, new Event("selectionchange"));
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    expect(target.stage).not.toHaveBeenCalled();
  });

  it("rejects streaming, whitespace-only, and oversized text", async () => {
    const target = stagingTarget();
    const { rerender } = render(
      <ConversationMessageSelectionSurface
        enabled={false}
        source={{ kind: "conversation_message", itemId: "streaming-item", itemRevision: 2 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>Streaming text</span>
      </ConversationMessageSelectionSurface>,
    );
    selectText(screen.getByText("Streaming text").firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());

    rerender(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "settled-item", itemRevision: 3 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>     </span>
      </ConversationMessageSelectionSurface>,
    );
    selectText(
      document.querySelector<HTMLElement>(
        "[data-conversation-message-text]",
      )!.firstChild!,
    );
    fireEvent(document, new Event("selectionchange"));
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());

    const oversized = "x".repeat(16 * 1_024 + 1);
    rerender(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "settled-item", itemRevision: 4 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>{oversized}</span>
      </ConversationMessageSelectionSurface>,
    );
    selectText(screen.getByText(oversized).firstChild!);
    fireEvent(document, new Event("selectionchange"));
    expect(
      await screen.findByText("The selected text is too large to attach."),
    ).toHaveAttribute("role", "alert");
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("invalidates pending selection when the normalized item revision changes", async () => {
    const target = stagingTarget();
    const view = render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "stable-item", itemRevision: 1 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>Selected text</span>
      </ConversationMessageSelectionSurface>,
    );
    selectText(screen.getByText("Selected text").firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await screen.findByRole("toolbar");

    view.rerender(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "stable-item", itemRevision: 2 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>Selected text</span>
      </ConversationMessageSelectionSurface>,
    );
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
  });

  it("dismisses the pending action when native selection moves outside the message", async () => {
    const target = stagingTarget();
    render(
      <>
        <ConversationMessageSelectionSurface
          enabled
          source={{ kind: "conversation_message", itemId: "stable-item", itemRevision: 1 }}
          selectionKind="plain_text"
          selectionDebounceMilliseconds={0}
          stagingTarget={target}
        >
          <span {...conversationMessageSelectableTextProps}>Selected text</span>
        </ConversationMessageSelectionSurface>
        <p>Outside text</p>
      </>,
    );
    selectText(screen.getByText("Selected text").firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await screen.findByRole("toolbar");

    selectText(screen.getByText("Outside text").firstChild!);
    fireEvent(document, new Event("selectionchange"));

    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    expect(target.stage).not.toHaveBeenCalled();
  });

  it("invalidates pending selection when the active staging thread changes", async () => {
    const firstTarget = stagingTarget();
    const secondTarget = stagingTarget({ threadId: "thread-2" });
    const view = render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "stable-item", itemRevision: 1 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={firstTarget}
      >
        <span {...conversationMessageSelectableTextProps}>Selected text</span>
      </ConversationMessageSelectionSurface>,
    );
    selectText(screen.getByText("Selected text").firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await screen.findByRole("toolbar");

    view.rerender(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "stable-item", itemRevision: 1 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={secondTarget}
      >
        <span {...conversationMessageSelectableTextProps}>Selected text</span>
      </ConversationMessageSelectionSurface>,
    );

    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    expect(firstTarget.stage).not.toHaveBeenCalled();
    expect(secondTarget.stage).not.toHaveBeenCalled();
  });

  it.each(["a new range", "changed boundaries"] as const)("skips the quote editor after native copy and opens it for %s", (selectionChange) => {
    vi.useFakeTimers();
    try {
      render(
        <ConversationMessageSelectionSurface
          enabled
          source={{ kind: "conversation_message", itemId: "copy-item", itemRevision: 1 }}
          selectionKind="plain_text"
          selectionDebounceMilliseconds={50}
          stagingTarget={stagingTarget()}
        >
          <span {...conversationMessageSelectableTextProps}>Copy exactly</span>
        </ConversationMessageSelectionSurface>,
      );
      const source = screen.getByText("Copy exactly");
      selectText(source.firstChild!);
      fireEvent(document, new Event("selectionchange"));
      expect(fireEvent.copy(source)).toBe(true);
      fireEvent(document, new Event("selectionchange"));
      act(() => vi.advanceTimersByTime(50));

      expect(screen.queryByRole("toolbar")).toBeNull();
      expect(document.getSelection()?.toString()).toBe("Copy exactly");

      fireEvent.touchStart(document.body, {
        touches: [{ identifier: 1, target: document.body }],
      });
      fireEvent.touchEnd(document.body, { touches: [] });
      act(() => vi.advanceTimersByTime(50));
      expect(screen.queryByRole("toolbar")).toBeNull();

      fireEvent.pointerDown(source, { isPrimary: true, pointerType: "mouse", button: 0 });
      if (selectionChange === "a new range") {
        selectText(source.firstChild!);
      } else {
        document.getSelection()!.getRangeAt(0).setEnd(source.firstChild!, 4);
      }
      fireEvent(document, new Event("selectionchange"));
      fireEvent.pointerUp(source, { isPrimary: true, pointerType: "mouse" });
      act(() => vi.advanceTimersByTime(50));

      expect(screen.getByRole("blockquote").textContent).toBe(
        selectionChange === "a new range" ? "Copy exactly" : "Copy",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["cleared", "retained"] as const)("copies without staging when the native selection is %s", async (nativeSelection) => {
    const writeText = vi.fn(async () => undefined);
    setClipboard(writeText);
    const target = stagingTarget();
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "copy-item", itemRevision: 1 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>Copy exactly</span>
      </ConversationMessageSelectionSurface>,
    );
    const source = screen.getByText("Copy exactly").firstChild!;
    selectText(source);
    fireEvent(document, new Event("selectionchange"));
    const editor = await screen.findByRole("toolbar");
    if (nativeSelection === "retained") {
      selectText(source);
      fireEvent(document, new Event("selectionchange"));
      await delay(20);
      expect(fireEvent.copy(within(editor).getByRole("textbox"))).toBe(true);
      expect(screen.getByRole("toolbar")).toBe(editor);
    }
    expect(document.getSelection()?.toString()).toBe(nativeSelection === "retained" ? "Copy exactly" : "");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Copy exactly"));
    expect(target.stage).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    expect(screen.getByRole("status")).toHaveTextContent(
      "Copied selected message text.",
    );
    expect(screen.getByLabelText("Selectable conversation message")).toHaveFocus();
  });

  it.each(["dismissed", "replaced"] as const)(
    "keeps focus when a clipboard write completes after the editor is %s",
    async (editorChange) => {
      const user = userEvent.setup();
      let finishCopy!: () => void;
      const copy = new Promise<void>((resolve) => {
        finishCopy = resolve;
      });
      setClipboard(vi.fn(() => copy));
      render(
        <>
          <ConversationMessageSelectionSurface
            enabled
            source={{ kind: "conversation_message", itemId: "copy-item", itemRevision: 1 }}
            selectionKind="plain_text"
            selectionDebounceMilliseconds={0}
            stagingTarget={stagingTarget()}
          >
            <span {...conversationMessageSelectableTextProps}>Copy exactly</span>
          </ConversationMessageSelectionSurface>
          <button type="button">Outside action</button>
        </>,
      );
      const source = screen.getByText("Copy exactly").firstChild!;
      selectText(source);
      fireEvent(document, new Event("selectionchange"));
      await user.click(await screen.findByRole("button", { name: "Copy" }));

      let focusTarget: HTMLElement;
      if (editorChange === "dismissed") {
        focusTarget = screen.getByRole("button", { name: "Outside action" });
        await user.click(focusTarget);
        expect(screen.queryByRole("toolbar")).not.toBeInTheDocument();
      } else {
        selectText(source, 5);
        fireEvent(document, new Event("selectionchange"));
        await waitFor(() => expect(screen.getByRole("blockquote").textContent).toBe("exactly"));
        focusTarget = screen.getByRole("textbox");
      }

      await act(async () => finishCopy());
      expect(focusTarget).toHaveFocus();
      expect(screen.getByRole("status")).toBeEmptyDOMElement();
    },
  );

  it("keeps the captured quote available when Copy fails", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    setClipboard(writeText);
    const target = stagingTarget();
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "copy-item", itemRevision: 1 }}
        selectionKind="plain_text"
        selectionDebounceMilliseconds={0}
        stagingTarget={target}
      >
        <span {...conversationMessageSelectableTextProps}>Keep selected</span>
      </ConversationMessageSelectionSurface>,
    );
    selectText(screen.getByText("Keep selected").firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await screen.findByRole("toolbar");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    expect(
      await screen.findByText("Copy failed. The selection is still available."),
    ).toHaveAttribute("role", "alert");
    const toolbar = screen.getByRole("toolbar");
    expect(within(toolbar).getByRole("blockquote")).toHaveTextContent("Keep selected");
    expect(within(toolbar).getByRole("textbox")).toHaveFocus();
    expect(target.stage).not.toHaveBeenCalled();
  });

  it("waits for mouse release before copying a selection across Markdown lines", async () => {
    const writeText = vi.fn(async () => undefined);
    setClipboard(writeText);
    const target = stagingTarget();
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "multiline-item", itemRevision: 1 }}
        selectionKind="markdown"
        selectionDebounceMilliseconds={5}
        stagingTarget={target}
      >
        <MarkdownContent sourcePositionMetadata>
          {"First selected line.\n\nSecond selected line."}
        </MarkdownContent>
      </ConversationMessageSelectionSurface>,
    );
    const first = screen.getByText("First selected line.");
    const second = screen.getByText("Second selected line.");

    fireEvent.pointerDown(first, {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
    });
    selectAcross(first.firstChild!, second.firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await delay(20);
    expect(screen.queryByRole("toolbar")).toBeNull();

    const exactSelection = document.getSelection()?.toString() ?? "";
    expect(exactSelection).toContain("First selected line.");
    expect(exactSelection).toContain("Second selected line.");
    fireEvent.pointerUp(second, {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
    });
    const toolbar = await screen.findByRole("toolbar");
    expect(within(toolbar).getByRole("blockquote").textContent).toBe(exactSelection);
    const copyButton = within(toolbar).getByRole("button", { name: "Copy" });
    fireEvent.pointerDown(copyButton, {
      button: 0,
      isPrimary: true,
      pointerId: 2,
      pointerType: "mouse",
    });
    fireEvent.pointerUp(copyButton, {
      button: 0,
      isPrimary: true,
      pointerId: 2,
      pointerType: "mouse",
    });
    fireEvent.click(copyButton);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(exactSelection));
    await delay(20);
    expect(screen.queryByRole("toolbar")).toBeNull();
    expect(target.stage).not.toHaveBeenCalled();
  });

  it("waits for Android-style touch release before opening multi-line actions", async () => {
    const target = stagingTarget();
    render(
      <ConversationMessageSelectionSurface
        enabled
        source={{ kind: "conversation_message", itemId: "touch-item", itemRevision: 1 }}
        selectionKind="markdown"
        selectionDebounceMilliseconds={5}
        stagingTarget={target}
      >
        <MarkdownContent sourcePositionMetadata>
          {"Touch first line.\n\nTouch second line."}
        </MarkdownContent>
      </ConversationMessageSelectionSurface>,
    );
    const first = screen.getByText("Touch first line.");
    const second = screen.getByText("Touch second line.");

    fireEvent.touchStart(first, {
      touches: [{ identifier: 1, target: first }],
    });
    selectAcross(first.firstChild!, second.firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await delay(20);
    expect(screen.queryByRole("toolbar")).toBeNull();

    fireEvent.touchEnd(second, { touches: [] });
    const editor = await screen.findByRole("toolbar", {
      name: "Selected message text actions",
    });
    const originalQuote = within(editor).getByRole("blockquote").textContent;
    expect(originalQuote).toContain("Touch first line.");
    expect(originalQuote).toContain("Touch second line.");

    // Android's native selection handles can target the document rather than
    // the selected text. Wait for release before replacing the captured quote.
    fireEvent.touchStart(document.body, {
      touches: [{ identifier: 2, target: document.body }],
    });
    selectText(second.firstChild!);
    fireEvent(document, new Event("selectionchange"));
    await delay(20);
    expect(within(editor).getByRole("blockquote").textContent).toBe(originalQuote);
    fireEvent.touchEnd(document.body, { touches: [] });
    await waitFor(() => expect(screen.getByRole("blockquote").textContent).toBe("Touch second line."));
    expect(screen.getByRole("textbox")).toHaveFocus();
  });

  it("waits one second from the last mobile selection change after native handles take over", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
    try {
      render(
        <ConversationMessageSelectionSurface
          enabled
          source={{ kind: "conversation_message", itemId: "touch-item", itemRevision: 1 }}
          selectionKind="plain_text"
          stagingTarget={stagingTarget()}
        >
          <span {...conversationMessageSelectableTextProps}>Select the whole message</span>
        </ConversationMessageSelectionSurface>,
      );
      const text = screen.getByText("Select the whole message");
      fireEvent.pointerDown(text, { isPrimary: true, pointerType: "touch" });
      fireEvent.touchStart(text, { touches: [{ identifier: 1, target: text }] });
      selectText(text.firstChild!, 0, 6);
      fireEvent(document, new Event("selectionchange"));
      fireEvent.pointerCancel(text, { isPrimary: true, pointerType: "touch" });
      act(() => vi.advanceTimersByTime(1_000));
      expect(screen.queryByRole("toolbar")).toBeNull();

      fireEvent.touchCancel(text, { touches: [] });
      act(() => vi.advanceTimersByTime(900));
      expect(screen.queryByRole("toolbar")).toBeNull();

      // The native handle can extend the range without another DOM touch event.
      selectText(text.firstChild!);
      fireEvent(document, new Event("selectionchange"));
      act(() => vi.advanceTimersByTime(999));
      expect(screen.queryByRole("toolbar")).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(screen.getByRole("blockquote")).toHaveTextContent("Select the whole message");
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

function stagingTarget(
  overrides: Partial<ContextExcerptStagingTarget> = {},
): ContextExcerptStagingTarget {
  const snapshot = { available: true } as const;
  return {
    threadId: "thread-1",
    workspaceId: "workspace-1",
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    stage: vi.fn(() => ({ ok: true as const })),
    attachAndSubmit: vi.fn(() => ({ ok: true as const })),
    ...overrides,
  };
}

function selectText(node: Node, start = 0, end?: number): void {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end ?? node.textContent?.length ?? 0);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

function selectAcross(start: Node, end: Node): void {
  const range = document.createRange();
  range.setStart(start, 0);
  range.setEnd(end, end.textContent?.length ?? 0);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

function setClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds));
}
