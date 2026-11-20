// bb-plugin-whiteboard — backend entry. The whiteboard runs entirely in the
// app (see app.tsx): it reads and writes board files through useSdk().files.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default function plugin(_bb: BbPluginApi) {}
