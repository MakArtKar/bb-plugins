// bb-plugin-whiteboard — frontend entry.
// - .excalidraw files open as editable Excalidraw boards (fileOpener).
// - "Whiteboard" in the thread right panel's Actions list opens the boards of
//   the thread's workspace.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { BoardOpener } from "@/components/board-opener";
import { BoardPanel } from "@/components/board-panel";

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "excalidraw",
    title: "Whiteboard",
    extensions: ["excalidraw"],
    component: BoardOpener,
  });
  app.slots.threadPanelAction({
    id: "whiteboard",
    title: "Whiteboard",
    layout: "flush",
    component: BoardPanel,
  });
});
