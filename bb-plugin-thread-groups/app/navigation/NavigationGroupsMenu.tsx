import { useAtom, useAtomValue } from "jotai";
import { Layers } from "lucide-react";
import {
  ContextMenuCheckboxItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import {
  toggleNavigationItemAllGroups,
  toggleNavigationItemGroup,
} from "../../shared/groups.js";
import {
  navigationGroupsAtom,
  threadGroupsAtom,
} from "../preferences/atoms.js";
import { ThreadGroupGlyph } from "../groups/group-style.js";

const MENU_LABEL = "Show in groups";

/** Multi-select of the groups a navigation item shows in. */
export function NavigationGroupsMenu({
  itemId,
  surface,
}: {
  itemId: string;
  surface: "context" | "dropdown";
}) {
  const groups = useAtomValue(threadGroupsAtom);
  const [navigationGroups, setNavigationGroups] = useAtom(navigationGroupsAtom);
  const isCompactViewport = useIsCompactViewport();
  if (groups.length === 0) return null;

  const selected = navigationGroups[itemId];
  const showsEverywhere = selected === undefined;
  const allGroupIds = groups.map((group) => group.id);
  const CheckboxItem =
    surface === "context" ? ContextMenuCheckboxItem : DropdownMenuCheckboxItem;
  const Separator =
    surface === "context" ? ContextMenuSeparator : DropdownMenuSeparator;
  const items = (
    <>
      <CheckboxItem
        checked={showsEverywhere}
        onSelect={(event) => {
          event.preventDefault();
          setNavigationGroups((current) =>
            toggleNavigationItemAllGroups(current, itemId),
          );
        }}
      >
        All groups
      </CheckboxItem>
      <Separator />
      {groups.map((group) => (
        <CheckboxItem
          key={group.id}
          checked={showsEverywhere || selected.includes(group.id)}
          onSelect={(event) => {
            event.preventDefault();
            setNavigationGroups((current) =>
              toggleNavigationItemGroup(current, itemId, group.id, allGroupIds),
            );
          }}
        >
          <span className="flex min-w-0 items-center gap-2">
            <ThreadGroupGlyph group={group} />
            <span className="truncate">{group.name}</span>
          </span>
        </CheckboxItem>
      ))}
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
      <SubContent className="max-h-[min(24rem,calc(100vh-2rem))] min-w-48 overflow-y-auto">
        {items}
      </SubContent>
    </Sub>
  );
}
