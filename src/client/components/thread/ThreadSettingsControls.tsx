import {
  Brain,
  Box,
  ChevronDown,
  ChevronRight,
  Network,
  ShieldCheck,
  SlidersHorizontal,
  Timer,
} from "lucide-react";
import type {
  NormalizedThreadSnapshot,
  SettingDescriptor,
} from "../../../shared/index.js";
import { matchesTouchDensity } from "../../app/use-touch-density.js";
import type { ThreadClientStore } from "../../stores/ThreadClientStore.js";
import { Button } from "@client/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@client/components/ui/dialog";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuValue,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@client/components/ui/dropdown-menu";
import {
  SearchableSelect,
  SearchableSelectList,
  type SearchableSelectOption,
} from "@client/components/ui/searchable-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@client/components/ui/select";
import { useCallback, useEffect, useId, useRef, useState } from "react";

const MODEL_SETTING_ID = "model";
const REASONING_SETTING_ID = "thinking_level";
const REASONING_BAR_COUNTS = new Map([
  ["low", 1],
  ["medium", 2],
  ["high", 3],
  ["xhigh", 4],
  ["max", 5],
]);

function ReasoningIndicator({ value }: { value: string }): React.JSX.Element | null {
  if (value === "ultra" || value === "persistent") {
    const Icon = value === "ultra" ? Network : Timer;
    return (
      <Icon
        className="reasoning-mode-icon"
        data-mode={value}
        strokeWidth={2.4}
        aria-hidden="true"
      />
    );
  }
  const level = REASONING_BAR_COUNTS.get(value);
  if (level === undefined) return null;
  return (
    <span className="reasoning-level-bars" data-level={level} aria-hidden="true">
      {[1, 2, 3, 4, 5].map((bar) => (
        <span key={bar} data-filled={bar <= level || undefined} />
      ))}
    </span>
  );
}

/** The composer pills' shared chrome: a bare pill that washes on hover. */
const PILL_CLASS =
  "gap-1 rounded-full border-transparent bg-transparent px-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-accent hover:text-foreground dark:bg-transparent dark:hover:bg-accent [&_svg:not([class*='size-'])]:size-3";

interface SettingState {
  readonly setting: SettingDescriptor;
  readonly value: string;
  readonly selectedLabel?: string;
  readonly placeholder: string;
}

function settingStates(snapshot: NormalizedThreadSnapshot): SettingState[] {
  return snapshot.capabilities.settings.map((setting) => {
    const desiredValue = snapshot.settings.values.find(
      ({ id }) => id === setting.id,
    )?.desiredValue;
    const value = typeof desiredValue === "string" ? desiredValue : "";
    return {
      setting,
      value,
      selectedLabel: setting.options.find((option) => option.value === value)
        ?.label.text,
      placeholder: setting.requiredForFirstSubmission
        ? `Choose ${setting.label.text.toLocaleLowerCase()}…`
        : "Default",
    };
  });
}

function performSetting(
  store: ThreadClientStore,
  settingId: SettingDescriptor["id"],
  next: string,
): void {
  void store
    .perform({ action: "set_setting", settingId, value: next || null })
    .catch(() => undefined);
}

function modelOptions(setting: SettingDescriptor): SearchableSelectOption[] {
  return setting.options.map((option) => ({
    value: option.value,
    label: option.label.text,
    disabled: !option.available,
  }));
}

function ComposerModelPicker({
  store,
  snapshot,
  model: { setting, value, selectedLabel, placeholder },
  disabled,
  mobile,
  onPickerOpenChange,
}: {
  readonly store: ThreadClientStore;
  readonly snapshot: NormalizedThreadSnapshot;
  readonly model: SettingState;
  readonly disabled: boolean;
  readonly mobile: boolean;
  readonly onPickerOpenChange?: (open: boolean) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [pinnedMobile, setPinnedMobile] = useState<boolean>();
  const pickerActive = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const label = selectedLabel ?? placeholder;
  const mobilePicker = pinnedMobile ?? mobile;
  useEffect(() => {
    if (disabled || !mobilePicker) setOpen(false);
  }, [disabled, mobilePicker]);
  useEffect(() => () => {
    if (pickerActive.current) onPickerOpenChange?.(false);
  }, [onPickerOpenChange]);

  function setPickerActive(active: boolean) {
    pickerActive.current = active;
    if (active) {
      setPinnedMobile(mobilePicker);
    } else if (document.activeElement !== triggerRef.current) {
      setPinnedMobile(undefined);
    }
    onPickerOpenChange?.(active);
  }

  function setSheetOpen(next: boolean) {
    if (next) setPickerActive(true);
    setOpen(next);
  }

  const trigger = (
    <Button
      ref={triggerRef}
      type="button"
      variant="ghost"
      data-slot="model-picker-trigger"
      className={`h-6 max-w-56 justify-between ${PILL_CLASS}`}
      onFocus={() => setPinnedMobile(mobilePicker)}
      onBlur={() => {
        if (!pickerActive.current) setPinnedMobile(undefined);
      }}
      {...(mobilePicker ? {
        role: "combobox",
        "aria-label": setting.label.text,
        title: label,
        disabled,
        onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            setSheetOpen(true);
          }
        },
      } : {})}
    >
      <span data-slot="model-picker-value">{label}</span>
      <ChevronDown className="size-(--icon-md) opacity-50" aria-hidden="true" />
    </Button>
  );
  return mobilePicker ? (
    <ThreadModelPickerDialog
      store={store}
      snapshot={snapshot}
      disabled={disabled}
      open={open && !disabled}
      onOpenChange={setSheetOpen}
      onAfterClose={() => setPickerActive(false)}
      returnFocusRef={triggerRef}
      trigger={trigger}
    />
  ) : (
    <SearchableSelect
      label={setting.label.text}
      searchLabel="Search models"
      emptyLabel="No matching models"
      value={value}
      selectedLabel={label}
      options={modelOptions(setting)}
      disabled={disabled}
      onPickerActiveChange={setPickerActive}
      onValueChange={(next) => performSetting(store, setting.id, next)}
      trigger={trigger}
    />
  );
}

/**
 * The composer's setting pills show the current value and expose the setting
 * name to assistive technology. The Model picker uses a sheet on touch layouts.
 */
export function ThreadSettingsControls({
  store,
  snapshot,
  disabled,
  mobile = false,
  onPickerOpenChange,
}: {
  store: ThreadClientStore;
  snapshot: NormalizedThreadSnapshot;
  disabled: boolean;
  mobile?: boolean;
  onPickerOpenChange?: (id: SettingDescriptor["id"], open: boolean) => void;
}): React.JSX.Element {
  const reasoningTrigger = useRef<HTMLButtonElement>(null);
  const toolAccessTrigger = useRef<HTMLButtonElement>(null);
  const onModelPickerOpenChange = useCallback((open: boolean) => {
    onPickerOpenChange?.(MODEL_SETTING_ID, open);
  }, [onPickerOpenChange]);
  return (
    <div
      className="desktop-config"
      data-testid="thread-configuration"
      aria-label="Thread configuration"
    >
      {settingStates(snapshot).map(
        (state) => {
          const { setting, value, selectedLabel, placeholder } = state;
          const settingDisabled = disabled || !setting.available;
          const isReasoning = setting.id === REASONING_SETTING_ID;
          const selectTrigger = isReasoning ? reasoningTrigger : toolAccessTrigger;
          const reasoningLabel = isReasoning
            ? `${setting.label.text} ${selectedLabel ?? placeholder}`
            : undefined;
          const control =
            setting.id === MODEL_SETTING_ID ? (
              <ComposerModelPicker
                store={store}
                snapshot={snapshot}
                model={state}
                disabled={settingDisabled}
                mobile={mobile}
                onPickerOpenChange={onModelPickerOpenChange}
              />
            ) : (
              <Select
                value={value}
                disabled={settingDisabled}
                onValueChange={(next) => performSetting(store, setting.id, next)}
                onOpenChange={(open) => {
                  // Keep the trigger mounted through the close animation and
                  // focus restoration, not just while Select's open is true.
                  if (open) onPickerOpenChange?.(setting.id, true);
                }}
              >
                <SelectTrigger
                  ref={selectTrigger}
                  size="sm"
                  aria-label={reasoningLabel ?? setting.label.text}
                  title={reasoningLabel}
                  className={`data-[size=sm]:h-6 ${PILL_CLASS}`}
                >
                  <SelectValue placeholder={placeholder}>
                    {isReasoning ? (
                      <>
                        {selectedLabel && <ReasoningIndicator value={value} />}
                        <span data-slot="composer-reasoning-label">{selectedLabel ?? placeholder}</span>
                      </>
                    ) : selectedLabel}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent
                  side={isReasoning ? "top" : undefined}
                  onCloseAutoFocus={(event) => {
                    if (!onPickerOpenChange) return;
                    event.preventDefault();
                    selectTrigger.current?.focus({ preventScroll: true });
                    onPickerOpenChange(setting.id, false);
                  }}
                >
                  {setting.options.map((option) => (
                    <SelectItem
                      key={option.value}
                      value={option.value}
                      disabled={!option.available}
                    >
                      <span className="inline-flex items-baseline gap-2">
                        {isReasoning && <ReasoningIndicator value={option.value} />}
                        {option.label.text}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            );
          return (
            <span
              key={setting.id}
              className="thread-setting-pill"
              data-setting-id={setting.id}
            >
              {control}
            </span>
          );
        },
      )}
    </div>
  );
}

function SettingIcon({
  id,
}: {
  readonly id: SettingDescriptor["id"];
}): React.JSX.Element {
  if (id === MODEL_SETTING_ID) return <Box aria-hidden="true" />;
  if (id === REASONING_SETTING_ID) return <Brain aria-hidden="true" />;
  if (id === "tool_access") return <ShieldCheck aria-hidden="true" />;
  return <SlidersHorizontal aria-hidden="true" />;
}

/**
 * The settings in Thread actions. Each drills into its choices as radio rows,
 * and the model hands off to the searchable model picker.
 */
export function ThreadSettingsMenuItems({
  store,
  snapshot,
  disabled,
  onChooseModel,
}: {
  readonly store: ThreadClientStore;
  readonly snapshot: NormalizedThreadSnapshot;
  readonly disabled: boolean;
  readonly onChooseModel: () => void;
}): React.JSX.Element {
  const idPrefix = useId();
  return (
    <>
      {settingStates(snapshot).map(
        ({ setting, value, selectedLabel, placeholder }) => {
          const settingDisabled = disabled || !setting.available;
          // The row is named by the setting; its current value describes it.
          const valueId = `${idPrefix}-${setting.id}`;
          const current = (
            <DropdownMenuValue id={valueId} aria-hidden="true">
              {selectedLabel ?? placeholder}
            </DropdownMenuValue>
          );
          if (setting.id === MODEL_SETTING_ID) {
            return (
              <DropdownMenuItem
                key={setting.id}
                disabled={settingDisabled}
                aria-haspopup="dialog"
                aria-describedby={valueId}
                title={setting.unavailableReason?.text}
                onSelect={onChooseModel}
              >
                <SettingIcon id={setting.id} />
                {setting.label.text}
                {current}
                {/* Leads on to the model picker, like the submenu rows. */}
                <ChevronRight aria-hidden="true" />
              </DropdownMenuItem>
            );
          }
          return (
            <DropdownMenuSub key={setting.id}>
              <DropdownMenuSubTrigger
                disabled={settingDisabled}
                aria-describedby={valueId}
                title={setting.unavailableReason?.text}
              >
                <SettingIcon id={setting.id} />
                {setting.label.text}
                {current}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup
                  value={value}
                  onValueChange={(next) => {
                    if (next !== value) performSetting(store, setting.id, next);
                  }}
                >
                  {setting.options.map((option) => (
                    <DropdownMenuRadioItem
                      key={option.value}
                      value={option.value}
                      disabled={!option.available}
                    >
                      {option.label.text}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        },
      )}
    </>
  );
}

/**
 * The searchable model picker for the composer's touch layout and after
 * Thread actions has closed. Focus returns to the control that opened it.
 */
export function ThreadModelPickerDialog({
  store,
  snapshot,
  disabled,
  open,
  onOpenChange,
  onAfterClose,
  returnFocusRef,
  trigger,
}: {
  readonly store: ThreadClientStore;
  readonly snapshot: NormalizedThreadSnapshot;
  readonly disabled: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAfterClose?: () => void;
  readonly returnFocusRef: React.RefObject<HTMLElement | null>;
  readonly trigger?: React.ReactElement;
}): React.JSX.Element | null {
  const model = settingStates(snapshot).find(
    ({ setting }) => setting.id === MODEL_SETTING_ID,
  );
  if (!model) return null;
  const { setting, value } = model;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent
        size="md"
        layout={trigger ? "sheet" : undefined}
        className="searchable-select-sheet"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          if (!matchesTouchDensity()) return;
          // Open the sheet for browsing. Focusing the search opens the OS keyboard.
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={onAfterClose ? () => queueMicrotask(onAfterClose) : undefined}
        returnFocusRef={returnFocusRef}
      >
        <DialogHeader>
          <DialogTitle>Choose {setting.label.text.toLocaleLowerCase()}</DialogTitle>
        </DialogHeader>
        <SearchableSelectList
          label={setting.label.text}
          searchLabel="Search models"
          emptyLabel="No matching models"
          value={value}
          options={modelOptions(setting)}
          disabled={disabled || !setting.available}
          onValueChange={(next) => {
            performSetting(store, setting.id, next);
            onOpenChange(false);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
