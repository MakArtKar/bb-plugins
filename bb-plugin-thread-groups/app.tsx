import {
  definePluginApp,
  type ExperimentalSidebarNavigationProps,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { CompactViewportOverrideProvider } from "@/components/ui/hooks/use-compact-viewport";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PreferencesSync } from "./app/preferences/PreferencesSync.js";
import { ProjectList } from "./app/list/ProjectList.js";
import { useSidebarThreadReveal } from "./app/list/useSidebarThreadReveal.js";
import { ThreadGroupsLayout } from "./app/groups/GroupTiles.js";
import { Navigation } from "./app/navigation/Navigation.js";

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

function GroupNavigation(props: ExperimentalSidebarNavigationProps) {
  return (
    <>
      <PreferencesSync />
      <Navigation {...props} />
    </>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_sidebarNavigation({
    id: "navigation",
    title: "Navigation with groups",
    description:
      "bb's sidebar rows; each row can be limited to some thread groups from its menu.",
    component: GroupNavigation,
  });
  app.slots.experimental_threadList({
    id: "thread-groups",
    title: "Thread groups",
    description:
      "bb's thread list with group tiles on top: file projects and threads into groups and switch between them.",
    component: ThreadList,
  });
});
