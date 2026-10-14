import { definePluginApp, type PluginThreadListProps } from "@get-bb/plugin-sdk/app";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PreferencesSync } from "./app/preferences/PreferencesSync.js";
import { ProjectList } from "./app/list/ProjectList.js";
import { useSidebarThreadReveal } from "./app/list/useSidebarThreadReveal.js";
import { ThreadGroupsLayout } from "./app/groups/GroupTiles.js";
import { NavRailLabels } from "./app/groups/NavRailLabels.js";
import { RailItemGroupsMenu } from "./app/groups/RailItemGroupsMenu.js";
import {
  moveToGroupIcon,
  moveToGroupThreadAction,
} from "./app/groups/moveToGroupThreadAction.js";
import { moveThreadAction } from "./app/rows/moveThreadAction.js";

function ThreadList({
  activeThreadId,
  isCompactViewport,
  onNavigate,
}: PluginThreadListProps) {
  useSidebarThreadReveal();
  return (
    <CompactViewportOverrideProvider isCompactViewport={isCompactViewport}>
      <TooltipProvider>
        <PreferencesSync />
        <NavRailLabels />
        <RailItemGroupsMenu />
        <ThreadGroupsLayout activeThreadId={activeThreadId}>
          <ProjectList
            activeThreadId={activeThreadId}
            onProjectSelect={onNavigate}
          />
        </ThreadGroupsLayout>
      </TooltipProvider>
    </CompactViewportOverrideProvider>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadList({
    id: "thread-groups",
    title: "Thread groups",
    description:
      "bb's thread list with group tiles on top: file projects and threads into groups and switch between them.",
    component: ThreadList,
  });
  app.slots.experimental_threadAction(moveThreadAction);
  app.experimental_icons.register(moveToGroupIcon);
  app.slots.experimental_threadAction(moveToGroupThreadAction);
});
