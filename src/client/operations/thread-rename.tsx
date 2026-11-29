import { createContext, useCallback, useContext, useId, useRef, useSyncExternalStore } from "react";
import type { NormalizedApplicationThreadSummary } from "../../shared/index.js";
import { ApiError } from "../api/ApiClient.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { Button } from "@client/components/ui/button";
import {
  Dialog, DialogAlert, DialogBody, DialogContent, DialogDescription,
  DialogFooter, DialogHeader, DialogTitle,
} from "@client/components/ui/dialog";

type Thread = Pick<NormalizedApplicationThreadSummary, "id" | "title">;
type Phase = "editing" | "submitting" | "uncertain" | "rejected";
interface Edit {
  readonly surface: string | null;
  readonly original: string;
  readonly text: string;
  readonly phase: Phase;
  readonly mutationId?: string;
  readonly message?: string;
}

class ThreadRenames {
  private edits = new Map<string, Edit>();
  private listeners = new Map<string, Set<() => void>>();
  constructor(private store: ApplicationClientStore) {}

  subscribe(id: string, listener: () => void) {
    const listeners = this.listeners.get(id) ?? new Set<() => void>();
    this.listeners.set(id, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.listeners.delete(id);
    };
  }
  get(id: string) {
    return this.edits.get(id);
  }
  private set(id: string, edit?: Edit) {
    if (edit) this.edits.set(id, edit);
    else this.edits.delete(id);
    this.listeners.get(id)?.forEach((listener) => listener());
  }
  begin(thread: Thread, surface: string) {
    const edit = this.get(thread.id);
    this.set(
      thread.id,
      edit
        ? { ...edit, surface }
        : {
            surface,
            original: thread.title.text,
            text: thread.title.text,
            phase: "editing",
          },
    );
  }
  update(id: string, surface: string, text: string) {
    const edit = this.get(id);
    if (edit?.surface === surface && edit.phase === "editing")
      this.set(id, { ...edit, text });
  }
  dismiss(id: string, surface: string) {
    const edit = this.get(id);
    if (!edit || edit.surface !== surface) return;
    if (edit.phase === "submitting" || edit.phase === "uncertain") {
      // Leave the row usable while keeping the exact submitted operation for
      // a later status check, including one whose response is still in flight.
      this.set(id, { ...edit, surface: null });
    } else {
      this.set(id);
    }
  }
  restart(thread: Thread, surface: string) {
    const edit = this.get(thread.id);
    if (edit?.surface === surface && edit.phase === "rejected")
      this.set(thread.id, {
        surface: edit.surface,
        original: thread.title.text,
        text: edit.text,
        phase: "editing",
      });
  }
  async submit(id: string, surface: string, check = false) {
    const edit = this.get(id);
    if (
      !edit ||
      edit.surface !== surface ||
      edit.phase !== (check ? "uncertain" : "editing")
    )
      return;
    const text = edit.text.trim();
    if (!text || text === edit.original) {
      this.set(id);
      return;
    }
    const mutationId = edit.mutationId ?? crypto.randomUUID();
    const attempt: Edit = { ...edit, text, mutationId, phase: "submitting" };
    this.set(id, attempt);
    try {
      const result = await this.store.renameThread(id, text, mutationId);
      if (result.status === "accepted" && result.operationId === mutationId) {
        this.set(id);
        return;
      }
      this.set(id, {
        ...(this.get(id) ?? attempt),
        phase: "uncertain",
        message:
          result.status === "recovery_required" && result.diagnostic
            ? result.diagnostic
            : "The submitted title has not been confirmed.",
      });
    } catch (cause) {
      const rejected =
        cause instanceof ApiError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        cause.code !== "operation_outcome_uncertain" &&
        cause.code !== "backend_submission_unknown" &&
        cause.status !== 408;
      this.set(id, {
        ...(this.get(id) ?? attempt),
        phase: rejected ? "rejected" : "uncertain",
        message:
          cause instanceof ApiError
            ? cause.message
            : "The title may have been saved. Check its status to continue.",
      });
    }
  }
}

const connections = new WeakMap<ApplicationClientStore, ThreadRenames>();
// Only the visible sidebar can present its result, including after the drawer
// or row remounts. The workbench has a single chat header per thread.
export const ThreadRenameLocationContext = createContext<"workbench" | "desktop-sidebar" | "drawer" | null>("workbench");

export function useThreadRename(
  store: ApplicationClientStore,
  thread: Thread,
  position: string,
) {
  const location = useContext(ThreadRenameLocationContext);
  const surface = `${location}:${position}`;
  let operations = connections.get(store);
  if (!operations) {
    operations = new ThreadRenames(store);
    connections.set(store, operations);
  }
  const renames = operations;
  const get = useCallback(() => renames.get(thread.id), [renames, thread.id]);
  const subscribe = useCallback(
    (listener: () => void) => renames.subscribe(thread.id, listener),
    [renames, thread.id],
  );
  const edit = useSyncExternalStore(subscribe, get);
  return {
    edit: location !== null && edit?.surface === surface ? edit : undefined,
    begin: () => {
      if (location !== null) renames.begin(thread, surface);
    },
    update: (text: string) => renames.update(thread.id, surface, text),
    submit: () => {
      void renames.submit(thread.id, surface);
    },
    check: () => {
      void renames.submit(thread.id, surface, true);
    },
    dismiss: () => renames.dismiss(thread.id, surface),
    restart: () => renames.restart(thread, surface),
  };
}

export function ThreadRenameEditor({
  rename,
  onKeyboardFinish,
  children,
  className,
  sidebar,
}: {
  readonly rename: ReturnType<typeof useThreadRename>;
  readonly onKeyboardFinish: () => void;
  readonly children?: React.ReactNode;
  readonly className: string;
  readonly sidebar?: boolean;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const edit = rename.edit!;
  // Keep existing feedback visible while checking an uncertain rename.
  const hasFeedback = edit.message !== undefined;
  const dismiss = () => {
    onKeyboardFinish();
    rename.dismiss();
  };
  return (
    <>
      <form
        className={className}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.stopPropagation();
            dismiss();
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (edit.phase !== "editing") return;
          onKeyboardFinish();
          rename.submit();
        }}
      >
        {children}
        <label className="sr-only" htmlFor={inputId}>
          Thread title
        </label>
        <input
          id={inputId}
          ref={inputRef}
          data-testid={sidebar ? "thread-row-rename" : undefined}
          autoFocus={edit.phase === "editing"}
          maxLength={240}
          value={edit.text}
          readOnly={edit.phase !== "editing"}
          aria-busy={edit.phase === "submitting"}
          onChange={(event) => rename.update(event.target.value)}
          onBlur={rename.submit}
        />
      </form>
      {hasFeedback && (
        <Dialog open onOpenChange={(open) => { if (!open) dismiss(); }}>
          <DialogContent layer="over-dialog" showClose={false} returnFocusRef={inputRef}>
            <DialogHeader>
              <DialogTitle>
                {edit.phase === "rejected" ? "Could not rename thread" : "Rename not confirmed"}
              </DialogTitle>
              <DialogDescription className="wrap-anywhere">{edit.text}</DialogDescription>
            </DialogHeader>
            <DialogBody><DialogAlert tone="danger">{edit.message}</DialogAlert></DialogBody>
            <DialogFooter>
              <Button variant="outline" onClick={dismiss}>
                {edit.phase === "rejected" ? "Cancel" : "Dismiss"}
              </Button>
              {edit.phase === "rejected" ? (
                <Button onClick={rename.restart}>Edit again</Button>
              ) : (
                <Button
                  disabled={edit.phase === "submitting"}
                  onClick={() => {
                    onKeyboardFinish();
                    rename.check();
                  }}
                >
                  Check rename status
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
