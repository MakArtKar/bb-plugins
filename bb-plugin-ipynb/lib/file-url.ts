// BB API URL for the raw bytes of a file opened in the right panel, mirroring
// the built-in PDF preview plugin.
import type { PluginFileOpenerSource } from "@get-bb/plugin-sdk/app";

function encodePath(path: string): string {
  return path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
}

export function fileUrl(path: string, source: PluginFileOpenerSource): string | null {
  const encoded = encodePath(path);
  switch (source.kind) {
    case "workspace": {
      if (source.environmentId !== null) {
        return `/api/v1/environments/${encodeURIComponent(source.environmentId)}/files/${encoded}`;
      }
      if (source.projectId === null) return null;
      const project = `/api/v1/projects/${encodeURIComponent(source.projectId)}`;
      return source.experimental_hostId
        ? `${project}/hosts/${encodeURIComponent(source.experimental_hostId)}/files/${encoded}`
        : `${project}/files/${encoded}`;
    }
    case "host":
      return source.threadId === null
        ? null
        : `/api/v1/threads/${encodeURIComponent(source.threadId)}/host-files/${encoded}`;
    case "thread-storage":
      return source.threadId === null
        ? null
        : `/api/v1/threads/${encodeURIComponent(source.threadId)}/thread-storage/files/${encoded}`;
  }
}
