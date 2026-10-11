import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import {
  useActiveTasks,
  useFolders,
  usePresets,
  useProjects,
  useSidebarSummary,
} from "./data.js";
import { TasksRefreshProvider } from "./refresh.js";
import { parseTasksRoute, useTasksNavigation } from "./routes.js";
import { TasksSidebar } from "./sidebar.js";
import { NewProjectDialog } from "../views/manage/new-project-dialog.js";
import { useGroupFilter } from "../groups/use-group-filter.js";
import { GroupFilterNotice } from "../groups/notice.js";
import { useMemo, useState } from "react";

function isAwaitingFirstResult(query: {
  data: unknown;
  error: string | null;
}): boolean {
  return query.data === undefined && query.error === null;
}

function TasksNavigationPanelContent({ subPath }: PluginNavPanelProps) {
  const route = parseTasksRoute(subPath);
  const navigation = useTasksNavigation();
  const folders = useFolders();
  const projects = useProjects();
  const summaries = useSidebarSummary();
  const presets = usePresets();
  const activeTasks = useActiveTasks();
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const groupFilter = useGroupFilter();
  const { isVisible } = groupFilter;
  const visibleProjects = useMemo(
    () => projects.data?.filter(isVisible),
    [projects.data, isVisible],
  );
  const visibleSummaries = useMemo(() => {
    if (summaries.data === undefined || visibleProjects === undefined) {
      return summaries.data;
    }
    const visibleIds = new Set(visibleProjects.map((project) => project.id));
    return summaries.data.filter((entry) => visibleIds.has(entry.projectId));
  }, [summaries.data, visibleProjects]);
  const visibleActiveTasks = useMemo(() => {
    if (activeTasks.data === undefined || visibleProjects === undefined) {
      return activeTasks.data;
    }
    const visibleIds = new Set(visibleProjects.map((project) => project.id));
    return activeTasks.data.filter((task) => visibleIds.has(task.projectId));
  }, [activeTasks.data, visibleProjects]);

  return (
    <>
      <TasksSidebar
        route={route}
        folders={folders.data}
        projects={visibleProjects}
        summaries={visibleSummaries}
        presets={presets.data}
        activeTasks={visibleActiveTasks}
        isLoading={
          isAwaitingFirstResult(folders) ||
          isAwaitingFirstResult(projects) ||
          isAwaitingFirstResult(summaries) ||
          groupFilter.filter === undefined
        }
        notice={
          <GroupFilterNotice
            filter={groupFilter.filter}
            hiddenProjectCount={
              (projects.data?.length ?? 0) - (visibleProjects?.length ?? 0)
            }
          />
        }
        hasProjects={(projects.data?.length ?? 0) > 0}
        onNavigate={navigation.go}
        onNewProject={() => setNewProjectOpen(true)}
      />
      {newProjectOpen ? (
        <NewProjectDialog open onOpenChange={setNewProjectOpen} />
      ) : null}
    </>
  );
}

export function TasksNavigationPanel(props: PluginNavPanelProps) {
  return (
    <TasksRefreshProvider>
      <TasksNavigationPanelContent {...props} />
    </TasksRefreshProvider>
  );
}
