// The host entry. It carries the mirror agent, and runs a hub on a machine of
// this bb for teams made "on a machine" (src/plugin/hosting.ts calls it).

import { experimental_defineHostEntry, type ExperimentalHostRpcContext, type ExperimentalHostWorkerLease } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { machineAddresses } from "./hub/address.ts";
import { HubRunner } from "./hub/runner.ts";
import { hostContract, type MachineHub } from "./src/shared/host-contract.ts";

export { experimental_providerBridge } from "./src/bridge/mirror-bridge.ts";

/** Teammates reach this port on the machine's own addresses. */
const MACHINE_HUB_PORT = 47900;

let runner: HubRunner | null = null;
let lease: ExperimentalHostWorkerLease | null = null;

function hubOf(context: ExperimentalHostRpcContext): HubRunner {
  runner ??= new HubRunner({ dir: join(context.experimental_paths.dataDir, "hub"), host: "0.0.0.0", port: MACHINE_HUB_PORT });
  return runner;
}

async function running(context: ExperimentalHostRpcContext, hub: HubRunner): Promise<MachineHub> {
  const port = await hub.ensure();
  // The worker would otherwise stop when idle, and the hub with it.
  lease ??= context.experimental_retainWorker();
  const addresses = machineAddresses().filter((entry) => entry.kind !== "loopback");
  return { port, addresses, teams: await hub.teamCount() };
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    hubEnsure: async (_input, context) => {
      const hub = hubOf(context);
      if ((await hub.teamCount()) === 0) return null;
      return running(context, hub);
    },
    hubCreateTeam: async ({ teamName, adminName }, context) => {
      const hub = hubOf(context);
      const joined = await hub.createTeam(teamName, adminName);
      return { hub: await running(context, hub), joined };
    },
    hubRelease: async (_input, context) => {
      const stopped = await hubOf(context).release();
      if (stopped) {
        await lease?.dispose();
        lease = null;
      }
      return { stopped };
    },
  },
  dispose: async () => {
    await runner?.close();
    runner = null;
    await lease?.dispose();
    lease = null;
  },
});
