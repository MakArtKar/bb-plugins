import { definePluginApp } from "@get-bb/plugin-sdk/app";
import "./excalidraw.css";
import "./ui/excalidraw-theme.css";
import "./app.css";
import { BoardsPage, useBoardTitle } from "./ui/boards";
import { PROMPTS_TAB, PromptsTab } from "./ui/prompts";
import { blocksOf, openSaveToBoard, SaveToBoard } from "./ui/save-to-board";

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "boards", title: "Boards", icon: "Layers", path: "boards", component: BoardsPage, experimental_usePageTitle: useBoardTitle });
  app.slots.experimental_tab({ ...PROMPTS_TAB, title: "Промпты", icon: "MessageSquare", layout: "flush", component: PromptsTab, useVisible: ({ subPath }) => subPath !== "" });
  app.slots.experimental_appOverlay({ id: "save-to-board", component: SaveToBoard });
  app.slots.messageAction({
    id: "save-to-board",
    title: "На доску",
    icon: "Layers",
    experimental_item: ({ message }) => {
      const blocks = message.experimental_settled && message.role === "assistant" ? blocksOf(message.text) : [];
      return blocks.length === 0 ? null : { label: "На доску", run: () => openSaveToBoard({ threadId: message.threadId, blocks }) };
    },
  });
});
