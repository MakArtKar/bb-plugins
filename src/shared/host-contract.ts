// The calls the plugin's server half makes to its host entry on a machine of
// this bb: run a hub there for teams that should not depend on this computer.

import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { joinResultSchema } from "../../hub/protocol.ts";

export const machineAddressSchema = z.object({
  address: z.string(),
  kind: z.enum(["tailscale", "public", "private", "loopback"]),
});

/** A running hub on the machine: its port and the addresses the machine has. */
export const machineHubSchema = z.object({
  port: z.number().int(),
  addresses: z.array(machineAddressSchema),
  teams: z.number().int(),
});
export type MachineHub = z.infer<typeof machineHubSchema>;

const name = z.string().trim().min(1).max(120);

export const hostContract = defineRpcContract({
  /** Start the hub when it has teams on disk; null when it has none. */
  hubEnsure: { input: z.null(), output: machineHubSchema.nullable() },
  /** Start the hub if needed and make a team with this bb's user as its admin. */
  hubCreateTeam: { input: z.object({ teamName: name, adminName: name }), output: z.object({ hub: machineHubSchema, joined: joinResultSchema }) },
  /** Stop the hub if it has no teams left. */
  hubRelease: { input: z.null(), output: z.object({ stopped: z.boolean() }) },
});
