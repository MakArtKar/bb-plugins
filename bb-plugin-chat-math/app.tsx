// bb-plugin-chat-math — renders inline `$...$` LaTeX in thread messages.
// bb's markdown already renders `$$...$$`; see lib/math-overlay.ts for how the
// single-dollar form is added without touching React's DOM.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import "./generated/katex.css";
import "./app.css";
import { startMathOverlay } from "@/lib/math-overlay";

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "inline-math",
    mount: ({ signal }) => startMathOverlay(signal),
  });
});
