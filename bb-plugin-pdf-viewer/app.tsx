// bb-plugin-pdf-viewer — opens PDFs in the right panel with pages that scroll on
// phones. Replaces the built-in PDF preview: run `bb plugin disable pdf-preview`.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { PdfViewer } from "@/components/pdf-viewer";

export default definePluginApp((app) => {
  app.slots.fileOpener({
    id: "pdf",
    title: "PDF viewer",
    extensions: ["pdf"],
    component: PdfViewer,
  });
});
