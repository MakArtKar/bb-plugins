// pdf.js configured for this bundle. The legacy build runs on older iOS Safari
// versions that the modern build no longer supports.
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentLoadingTask } from "pdfjs-dist";
import { pdfWorkerSource } from "@/generated/pdf-worker";

export function openPdf(data: ArrayBuffer): PDFDocumentLoadingTask {
  if (!GlobalWorkerOptions.workerSrc) {
    GlobalWorkerOptions.workerSrc = URL.createObjectURL(
      new Blob([pdfWorkerSource], { type: "text/javascript" }),
    );
  }
  return getDocument({ data, isEvalSupported: false });
}
