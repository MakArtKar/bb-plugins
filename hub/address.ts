// Guess the address other machines reach this one by.

import { networkInterfaces } from "node:os";

export interface MachineAddress {
  address: string;
  kind: "tailscale" | "public" | "private" | "loopback";
}

function kindOf(address: string): MachineAddress["kind"] {
  const [a = 0, b = 0] = address.split(".").map(Number);
  if (a === 127) return "loopback";
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
    return "private";
  }
  return "public";
}

const RANK: Record<MachineAddress["kind"], number> = { tailscale: 0, public: 1, private: 2, loopback: 3 };

/** This machine's IPv4 addresses, the most reachable first: Tailscale, public, LAN. */
export function machineAddresses(): MachineAddress[] {
  const found: MachineAddress[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      found.push({ address: entry.address, kind: kindOf(entry.address) });
    }
  }
  return found.sort((x, y) => RANK[x.kind] - RANK[y.kind]);
}

/** ws://<best address>:<port>, or loopback when the machine has no network. */
export function guessHubUrl(port: number): string {
  const best = machineAddresses()[0];
  return `ws://${best?.address ?? "127.0.0.1"}:${port}`;
}
