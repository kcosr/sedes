import {
  Brain,
  Box,
  ChevronDown,
  ChevronRight,
  ShieldCheck,
  SlidersHorizontal,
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
import { useEffect, useId, useRef, useState } from "react";

const MODEL_SETTING_ID = "model";
const REASONING_SETTING_ID = "thinking_level";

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
}: {
  readonly store: ThreadClientStore;
  readonly snapshot: NormalizedThreadSnapshot;
  readonly model: SettingState;
  readonly disabled: boolean;
  readonly mobile: boolean;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const label = selectedLabel ?? placeholder;
  useEffect(() => {
    if (disabled || !mobile) setOpen(false);
  }, [disabled, mobile]);
  const trigger = (
    <Button
      ref={triggerRef}
      type="button"
      variant="outline"
      data-slot="model-picker-trigger"
      className={`h-6 max-w-56 justify-between ${PILL_CLASS}`}
      {...(mobile ? {
        role: "combobox",
        "aria-label": setting.label.text,
        title: label,
        disabled,
        onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
          if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
          }
        },
      } : {})}
    >
      <span data-slot="model-picker-value">{label}</span>
      <ChevronDown aria-hidden="true" />
    </Button>
  );
  return mobile ? (
    <ThreadModelPickerDialog
      store={store}
      snapshot={snapshot}
      disabled={disabled}
      open={open && !disabled}
      onOpenChange={setOpen}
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
      onValueChange={(next) => performSetting(store, setting.id, next)}
      trigger={trigger}
    />
  );
}

/**
 * The composer's setting pills show the current value and expose the setting
 * name to assistive technology. Touch layouts keep model and reasoning on
 * the composer, with the remaining settings in Thread actions.
 */
export function ThreadSettingsControls({
  store,
  snapshot,
  disabled,
  mobile = false,
  onReasoningPickerOpenChange,
}: {
  store: ThreadClientStore;
  snapshot: NormalizedThreadSnapshot;
  disabled: boolean;
  mobile?: boolean;
  onReasoningPickerOpenChange?: (open: boolean) => void;
}): React.JSX.Element {
  const reasoningTrigger = useRef<HTMLButtonElement>(null);
  const settings = settingStates(snapshot);
  const visibleSettings = mobile
    ? settings.filter(({ setting }) =>
        setting.id === MODEL_SETTING_ID || setting.id === REASONING_SETTING_ID,
      )
    : settings;
  return (
    <div
      className="desktop-config"
      data-testid="thread-configuration"
      aria-label="Thread configuration"
    >
      {visibleSettings.map(
        (state) => {
          const { setting, value, selectedLabel, placeholder } = state;
          const settingDisabled = disabled || !setting.available;
          const isReasoning = setting.id === REASONING_SETTING_ID;
          const control =
            setting.id === MODEL_SETTING_ID ? (
              <ComposerModelPicker
                store={store}
                snapshot={snapshot}
                model={state}
                disabled={settingDisabled}
                mobile={mobile}
              />
            ) : (
              <Select
                value={value}
                disabled={settingDisabled}
                onValueChange={(next) => performSetting(store, setting.id, next)}
                onOpenChange={(open) => {
                  // Keep the trigger mounted through the close animation and
                  // focus restoration, not just while Select's open is true.
                  if (isReasoning && open) {
                    onReasoningPickerOpenChange?.(true);
                  }
                }}
              >
                <SelectTrigger
                  ref={isReasoning ? reasoningTrigger : undefined}
                  size="sm"
                  aria-label={setting.label.text}
                  className={`data-[size=sm]:h-6 ${PILL_CLASS}`}
                >
                  <SelectValue placeholder={placeholder}>
                    {value && selectedLabel ? selectedLabel : undefined}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent
                  side={isReasoning ? "top" : undefined}
                  onCloseAutoFocus={(event) => {
                    if (!isReasoning || !onReasoningPickerOpenChange) return;
                    event.preventDefault();
                    reasoningTrigger.current?.focus({ preventScroll: true });
                    onReasoningPickerOpenChange(false);
                  }}
                >
                  {setting.options.map((option) => (
                    <SelectItem
                      key={option.value}
                      value={option.value}
                      disabled={!option.available}
                    >
                      {option.label.text}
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
  returnFocusRef,
  trigger,
}: {
  readonly store: ThreadClientStore;
  readonly snapshot: NormalizedThreadSnapshot;
  readonly disabled: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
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
        className="searchable-select-sheet"
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          if (!matchesTouchDensity()) return;
          // Open the sheet for browsing. Focusing the search opens the OS keyboard.
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
        }}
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
