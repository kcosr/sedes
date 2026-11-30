import type { ComponentType, ReactNode } from "react";
import {
  ContextMenuCheckboxItem,
  ContextMenuEmpty,
  ContextMenuItem,
  ContextMenuItemDescription,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@client/components/ui/context-menu";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuEmpty,
  DropdownMenuItem,
  DropdownMenuItemDescription,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@client/components/ui/dropdown-menu";

/**
 * The menu parts a shared block of rows needs. A block rendered inside a
 * ContextMenu takes the ContextMenu parts and inside a DropdownMenu the
 * DropdownMenu parts, because each Radix part must sit under its own root;
 * both render as sheet rows under `presentation="sheet"`.
 */
export interface MenuParts {
  readonly Item: ComponentType<{
    readonly children?: ReactNode;
    readonly className?: string;
    readonly disabled?: boolean;
    readonly variant?: "default" | "destructive";
    readonly title?: string;
    readonly "aria-describedby"?: string;
    readonly onSelect?: (event: Event) => void;
  }>;
  readonly ItemDescription: ComponentType<{
    readonly children?: ReactNode;
    readonly id?: string;
  }>;
  readonly Label: ComponentType<{
    readonly children?: ReactNode;
    readonly id?: string;
  }>;
  readonly RadioGroup: ComponentType<{
    readonly children?: ReactNode;
    readonly value: string;
    readonly "aria-label"?: string;
    readonly "aria-labelledby"?: string;
    readonly onValueChange?: (value: string) => void;
  }>;
  readonly RadioItem: ComponentType<{
    readonly children?: ReactNode;
    readonly disabled?: boolean;
    readonly "aria-disabled"?: boolean;
    readonly "aria-label"?: string;
    readonly "aria-describedby"?: string;
    readonly value: string;
    readonly onSelect?: (event: Event) => void;
  }>;
  readonly CheckboxItem: ComponentType<{
    readonly children?: ReactNode;
    readonly "aria-disabled"?: boolean;
    readonly checked: boolean;
    readonly onCheckedChange: (checked: boolean) => void;
    readonly onSelect?: (event: Event) => void;
  }>;
  readonly Empty: ComponentType<{
    readonly children?: ReactNode;
    readonly className?: string;
    readonly loading?: boolean;
    readonly role?: "alert" | "status";
  }>;
  readonly Separator: ComponentType<object>;
  readonly Shortcut: ComponentType<{
    readonly children?: ReactNode;
    readonly "aria-hidden"?: boolean | "true" | "false";
  }>;
  readonly Sub: ComponentType<{
    readonly children?: ReactNode;
    readonly onOpenChange?: (open: boolean) => void;
  }>;
  readonly SubTrigger: ComponentType<{
    readonly children?: ReactNode;
    readonly disabled?: boolean;
    readonly textValue?: string;
    readonly "aria-label"?: string;
    readonly "aria-describedby"?: string;
  }>;
  readonly SubContent: ComponentType<{ readonly children?: ReactNode }>;
}

export const contextMenuParts: MenuParts = {
  Item: ContextMenuItem,
  ItemDescription: ContextMenuItemDescription,
  Label: ContextMenuLabel,
  RadioGroup: ContextMenuRadioGroup,
  RadioItem: ContextMenuRadioItem,
  CheckboxItem: ContextMenuCheckboxItem,
  Empty: ContextMenuEmpty,
  Separator: ContextMenuSeparator,
  Shortcut: ContextMenuShortcut,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
};

export const dropdownMenuParts: MenuParts = {
  Item: DropdownMenuItem,
  ItemDescription: DropdownMenuItemDescription,
  Label: DropdownMenuLabel,
  RadioGroup: DropdownMenuRadioGroup,
  RadioItem: DropdownMenuRadioItem,
  CheckboxItem: DropdownMenuCheckboxItem,
  Empty: DropdownMenuEmpty,
  Separator: DropdownMenuSeparator,
  Shortcut: DropdownMenuShortcut,
  Sub: DropdownMenuSub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
};
