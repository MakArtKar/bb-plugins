// bb-plugin-applications — UI.
//
// - Applications page (sidebar): every application with filters, the funnel,
//   openings from career pages, settings.
// - Заявка and Рефералы tabs in an application's thread (server.ts opens them
//   when it creates the thread).
// - A Markdown viewer with comments on selected text ("Markdown + комментарии"
//   in Open with); the Заявка tab opens Markdown documents with it.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { MD_OPENER, PAGE_PATH } from "./src/view/common";
import { MarkdownComments } from "./src/view/md-comments";
import { ApplicationsPage } from "./src/view/page";
import { ApplicationTab, ReferralsTab } from "./src/view/thread";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "applications",
    title: "Applications",
    icon: "FolderOpen",
    path: PAGE_PATH,
    component: ApplicationsPage,
  });
  // Action tabs: in New tab → Actions of any thread; server.ts opens them in
  // an application's thread.
  app.slots.experimental_tab({
    id: "application",
    title: "Заявка",
    icon: "FolderOpen",
    layout: "flush",
    context: { kind: "thread" },
    availability: "action",
    component: ApplicationTab,
  });
  app.slots.experimental_tab({
    id: "referrals",
    title: "Рефералы",
    icon: "UserRound",
    layout: "flush",
    context: { kind: "thread" },
    availability: "action",
    component: ReferralsTab,
  });
  app.slots.fileOpener({
    id: MD_OPENER,
    title: "Markdown + комментарии",
    extensions: ["md", "markdown"],
    component: MarkdownComments,
  });
});
