import { useAtomValue } from "jotai";
import { Layers } from "lucide-react";
import { Icon } from "@/components/ui/icon";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import type { ActionMenuSurface } from "@/components/ui/action-menu-items";
import {
  groupAssignmentsAtom,
  threadGroupsAtom,
} from "../preferences/atoms.js";
import { ThreadGroupGlyph } from "./group-style.js";
import { useThreadGroupActions } from "./useThreadGroups.js";

const MENU_LABEL = "Move to group";

/**
 * Submenu that files a project under a group. Renders nothing until a group
 * exists. Loose threads use `moveToGroupThreadAction`.
 */
export function GroupMoveMenu({
  surface,
  assignmentKey,
}: {
  surface: ActionMenuSurface;
  assignmentKey: string;
}) {
  const groups = useAtomValue(threadGroupsAtom);
  const assignments = useAtomValue(groupAssignmentsAtom);
  const actions = useThreadGroupActions();
  const isCompactViewport = useIsCompactViewport();
  if (groups.length === 0) return null;

  const stored = assignments[assignmentKey];
  const current = groups.some((group) => group.id === stored) ? stored : null;
  const Item = surface === "context" ? ContextMenuItem : DropdownMenuItem;
  const Separator =
    surface === "context" ? ContextMenuSeparator : DropdownMenuSeparator;
  const items = (
    <>
      {groups.map((group) => (
        <Item
          key={group.id}
          aria-current={group.id === current ? "true" : undefined}
          disabled={group.id === current}
          className="flex items-center gap-2"
          onSelect={() => actions.assign(assignmentKey, group.id)}
        >
          <ThreadGroupGlyph group={group} />
          <span className="min-w-0 flex-1 truncate">{group.name}</span>
          {group.id === current ? (
            <Icon name="Check" className="ml-auto" aria-hidden="true" />
          ) : null}
        </Item>
      ))}
      <Separator />
      <Item
        disabled={current === null}
        className="flex items-center gap-2"
        onSelect={() => actions.assign(assignmentKey, null)}
      >
        <Icon name="CircleX" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">No group</span>
        {current === null ? (
          <Icon name="Check" className="ml-auto" aria-hidden="true" />
        ) : null}
      </Item>
    </>
  );

  if (surface === "dropdown" && isCompactViewport) {
    return (
      <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{MENU_LABEL}</DropdownMenuLabel>
        {items}
      </>
    );
  }

  const Sub = surface === "context" ? ContextMenuSub : DropdownMenuSub;
  const SubTrigger =
    surface === "context" ? ContextMenuSubTrigger : DropdownMenuSubTrigger;
  const SubContent =
    surface === "context" ? ContextMenuSubContent : DropdownMenuSubContent;
  return (
    <Sub>
      <SubTrigger>
        <Layers aria-hidden="true" strokeWidth={1.5} className="size-4" />
        {MENU_LABEL}
      </SubTrigger>
      <SubContent className="max-h-[min(24rem,calc(100vh-2rem))] min-w-44 overflow-y-auto">
        {items}
      </SubContent>
    </Sub>
  );
}
