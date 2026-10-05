// bb-plugin-ipynb — backend entry. The notebook viewer runs entirely in the
// app (see app.tsx), so the server has nothing to register.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export default function plugin(_bb: BbPluginApi) {}
