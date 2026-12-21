// The host entry. It carries the mirror agent; it exposes no calls of its own.

import { defineRpcContract, experimental_defineHostEntry } from "@get-bb/plugin-sdk";

export { experimental_providerBridge } from "./src/bridge/mirror-bridge.ts";

export default experimental_defineHostEntry({ contract: defineRpcContract({}), handlers: {} });
