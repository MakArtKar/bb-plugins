// bb-plugin-ipynb — renders Jupyter notebooks (.ipynb) in the right panel
// instead of their raw JSON. The viewer is client-only: it reads the file
// through BB's file API, so the server entry stays empty.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { NotebookViewer } from "@/components/notebook-viewer";

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "notebook",
    title: "Jupyter notebook",
    extensions: ["ipynb"],
    component: NotebookViewer,
  });
});
