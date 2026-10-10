import { Icon } from "@/components/ui/icon";
import type { GroupFilter } from "./contract.js";

/** Names the thread group that filters the sidebar, so a missing project has a reason. */
export function GroupFilterNotice({
  filter,
  hiddenProjectCount,
}: {
  filter: GroupFilter | undefined;
  hiddenProjectCount: number;
}) {
  const group = filter?.activeGroup;
  if (group === null || group === undefined) return null;
  return (
    <div
      className="mb-1 flex h-6 items-center gap-1.5 px-2 text-xs text-muted-foreground"
      title="Projects linked to bb projects in other thread groups are hidden. Switch to All in the thread list to see every project."
    >
      <Icon name="Folder" className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{group.name}</span>
      {hiddenProjectCount > 0 ? (
        <span className="ml-auto shrink-0 tabular-nums">
          {hiddenProjectCount} hidden
        </span>
      ) : null}
    </div>
  );
}
