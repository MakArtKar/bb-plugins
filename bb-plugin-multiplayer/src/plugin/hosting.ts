// Hubs this bb runs itself, so making a team takes one click.
//
// "This computer": the hub runs inside the plugin. Teammates reach it through
// bb's own public address (BB_APP_URL), where the plugin passes the WebSocket
// on to the hub; without one, on this computer's best network address.
//
// "A machine of this bb" (a server that stays on): the host entry runs the
// hub there (host.ts) and teammates reach the machine's address directly.

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { WebSocket, type RawData } from "ws";
import { machineAddresses, type MachineAddress } from "../../hub/address.ts";
import { HUB_CLOSE_CODES, HUB_JOIN_PATH, HUB_MAX_FRAME_BYTES, HUB_WS_PATH, type JoinResult } from "../../hub/protocol.ts";
import { HubRunner } from "../../hub/runner.ts";
import { hostContract, type MachineHub } from "../shared/host-contract.ts";
import type { CreateWhere } from "../shared/rpc.ts";
import { PLUGIN_ID } from "../shared/wire.ts";
import type { HubHosting } from "./team-actions.ts";
import type { Hosted, TeamBook, TeamEntry } from "./teams.ts";

/** The routes, under /api/v1/plugins/multiplayer/http/. */
const ROUTE_BASE = "/hub";
const ROUTE_WS = `${ROUTE_BASE}${HUB_WS_PATH}`;
const ROUTE_JOIN = `${ROUTE_BASE}${HUB_JOIN_PATH}`;
const ROUTE_HEALTH = `${ROUTE_BASE}/healthz`;

/** How often hubs on machines are checked (a daemon restart stops them silently). */
const MACHINE_CHECK_MS = 60_000;

/** Starts a hub on any machine with Node 20+, and keeps it running after logout. */
export const SERVER_COMMAND =
  "curl -fsSLo multiplayer-hub.mjs https://raw.githubusercontent.com/MakArtKar/bb-plugins/main/bb-plugin-multiplayer/bin/multiplayer-hub.mjs && node multiplayer-hub.mjs start --background";

export interface HereOption {
  /** The address teammates use, or null when there is none. */
  url: string | null;
  /** Why there is no address, or what limits it. */
  reason: string | null;
}

export interface MachineOption {
  hostId: string;
  name: string;
  connected: boolean;
}

/** Close codes a WebSocket may be closed with (others are reserved). */
function sendableCode(code: number): number {
  return (code >= 3000 && code <= 4999) || code === 1000 || code === 1001 || (code >= 1007 && code <= 1014 && code !== 1010) ? code : 1000;
}

function bestAddress(addresses: readonly MachineAddress[]): MachineAddress | null {
  return addresses.find((entry) => entry.kind !== "loopback") ?? null;
}

function reachNote(address: MachineAddress): string | null {
  if (address.kind === "tailscale") return "Teammates reach it over Tailscale.";
  if (address.kind === "private") return "Only teammates on the same network reach it.";
  return null;
}

export class Hosting implements HubHosting {
  private readonly bb: BbPluginApi;
  private readonly book: TeamBook;
  private readonly here: HubRunner;
  private readonly hosts;
  private machineTimer: NodeJS.Timeout | null = null;
  private stopWatching: (() => void) | null = null;

  constructor(options: { bb: BbPluginApi; book: TeamBook }) {
    this.bb = options.bb;
    this.book = options.book;
    const logger = {
      info: (message: string, data?: Record<string, unknown>) => this.bb.log.info(`hub: ${message}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`),
      warn: (message: string, data?: Record<string, unknown>) => this.bb.log.warn(`hub: ${message}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`),
    };
    // Behind bb's address the hub needs no port of its own on the network.
    const behindBb = this.appUrl() !== null;
    this.here = new HubRunner({ dir: join(this.bb.storage.experimental_directory(), "hub"), host: behindBb ? "127.0.0.1" : "0.0.0.0", port: behindBb ? 0 : 47900, logger });
    this.hosts = this.bb.hosts.experimental_client({ contract: hostContract });
  }

  // ---- life ---------------------------------------------------------------------------------

  /** Start the hubs that have teams: the one here, and those on machines. */
  async start(): Promise<void> {
    if ((await this.here.teamCount()) > 0) {
      await this.here.ensure().catch((error: unknown) => this.bb.log.warn(`could not start the hub on this computer: ${String(error)}`));
    }
    this.stopWatching = this.hosts.experimental_onWorkerExit(({ hostId }) => this.checkMachine(hostId));
    this.machineTimer = setInterval(() => this.checkMachines(), MACHINE_CHECK_MS);
    this.machineTimer.unref();
    this.checkMachines();
  }

  async stop(): Promise<void> {
    if (this.machineTimer !== null) clearInterval(this.machineTimer);
    this.machineTimer = null;
    this.stopWatching?.();
    this.stopWatching = null;
    await this.here.close();
  }

  private checkMachines(): void {
    const hostIds = new Set(this.book.list().flatMap((entry) => (entry.hosted?.kind === "machine" ? [entry.hosted.hostId] : [])));
    for (const hostId of hostIds) this.checkMachine(hostId);
  }

  private checkMachine(hostId: string): void {
    if (!this.book.list().some((entry) => entry.hosted?.kind === "machine" && entry.hosted.hostId === hostId)) return;
    void this.hosts.call("hubEnsure", null, { hostId }).catch((error: unknown) => this.bb.log.warn(`could not reach the hub on machine ${hostId}: ${String(error)}`));
  }

  // ---- what the app offers ---------------------------------------------------------------

  private appUrl(): string | null {
    const value = this.bb.server.experimental_appUrl;
    return value === null || value.trim() === "" ? null : value.trim();
  }

  /** The address of the hub here, as teammates see it. */
  private hereUrl(port: number | null): HereOption {
    const app = this.appUrl();
    if (app !== null) {
      const url = new URL(app);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.pathname = `${url.pathname.replace(/\/$/u, "")}/api/v1/plugins/${PLUGIN_ID}/http${ROUTE_WS}`;
      url.search = "";
      url.hash = "";
      return { url: url.toString(), reason: null };
    }
    const best = bestAddress(machineAddresses());
    if (best === null) {
      return { url: null, reason: "This computer has no address teammates can reach. Give bb a public address (BB_APP_URL), or run the hub on a server." };
    }
    return { url: `ws://${best.address}:${port ?? this.here.port ?? 47900}${HUB_WS_PATH}`, reason: reachNote(best) };
  }

  hereOption(): HereOption {
    return this.hereUrl(this.here.port);
  }

  async machines(): Promise<MachineOption[]> {
    const [hosts, primary] = await Promise.all([
      this.bb.sdk.hosts.list().catch(() => []),
      this.bb.sdk.system.config().then((config) => config.primaryHostId, () => null),
    ]);
    return hosts
      // The host bb itself runs on is "this computer".
      .filter((host) => host.lifecycle.phase === "active" && host.id !== primary)
      .map((host) => ({ hostId: host.id, name: host.name, connected: host.status === "connected" }));
  }

  // ---- HubHosting -----------------------------------------------------------------------------

  async create(where: Exclude<CreateWhere, { kind: "hub" }>, teamName: string, myName: string): Promise<JoinResult & { hubUrl: string; hosted: Hosted }> {
    if (where.kind === "here") {
      const option = this.hereUrl(null);
      if (option.url === null) throw new Error(option.reason ?? "This computer cannot run a hub");
      const joined = await this.here.createTeam(teamName, myName);
      const port = this.here.port!;
      return { ...joined, hubUrl: this.hereUrl(port).url!, hosted: { kind: "here", port } };
    }
    // The command line names the machine; the app passes its id.
    const machine = (await this.machines()).find((candidate) => candidate.hostId === where.hostId || candidate.name === where.hostId);
    if (machine === undefined) throw new Error("That machine is not connected to this bb");
    if (!machine.connected) throw new Error(`${machine.name} is offline`);
    const made = await this.hosts.call("hubCreateTeam", { teamName, adminName: myName }, { hostId: machine.hostId, timeoutMs: 60_000 });
    const best = bestAddress(made.hub.addresses);
    if (best === null) throw new Error(`${machine.name} has no network address teammates can reach`);
    return {
      ...made.joined,
      hubUrl: `ws://${best.address}:${made.hub.port}${HUB_WS_PATH}`,
      hosted: { kind: "machine", hostId: machine.hostId, machine: machine.name, port: made.hub.port },
    };
  }

  async released(hosted: Hosted): Promise<void> {
    if (hosted.kind === "here") {
      await this.here.release();
      return;
    }
    // Another team of this bb may still live on that hub.
    if (this.book.list().some((entry) => entry.hosted?.kind === "machine" && entry.hosted.hostId === hosted.hostId)) return;
    await this.hosts.call("hubRelease", null, { hostId: hosted.hostId });
  }

  /** This bb reaches its own hub over loopback, not through the internet. */
  localUrl(entry: TeamEntry): string | null {
    if (entry.hosted?.kind !== "here") return null;
    const port = this.here.port;
    return port === null ? null : `ws://127.0.0.1:${port}${HUB_WS_PATH}`;
  }

  /** What the hub on a machine says about itself (tests and the command line). */
  machineHub(hostId: string): Promise<MachineHub | null> {
    return this.hosts.call("hubEnsure", null, { hostId });
  }

  // ---- the hub behind bb's address ---------------------------------------------------------

  /** Pass teammates' connections on to the hub here. bb does no sign-in check: the hub checks tokens. */
  registerRoutes(): void {
    this.bb.http.experimental_websocket(
      ROUTE_WS,
      ({ headers }) => {
        const authorization = headers.get("authorization");
        let upstream: WebSocket | null = null;
        const waiting: (string | Uint8Array)[] = [];
        return {
          onOpen: (socket) => {
            const port = this.here.port;
            if (port === null) {
              socket.close(HUB_CLOSE_CODES.shuttingDown, "No hub runs here");
              return;
            }
            if (authorization === null) {
              socket.close(HUB_CLOSE_CODES.unauthorized, "No member token");
              return;
            }
            const hub = new WebSocket(`ws://127.0.0.1:${port}${HUB_WS_PATH}`, { headers: { authorization }, maxPayload: HUB_MAX_FRAME_BYTES });
            upstream = hub;
            const closeDown = (code: number, reason: string): void => {
              if (socket.readyState <= 1) socket.close(sendableCode(code), reason.slice(0, 120));
            };
            hub.on("open", () => {
              for (const frame of waiting.splice(0)) hub.send(frame);
            });
            hub.on("message", (data: RawData, isBinary: boolean) => {
              if (socket.readyState !== 1) return;
              const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
              socket.send(isBinary ? new Uint8Array(buffer) : buffer.toString("utf8"));
            });
            hub.on("unexpected-response", (_request, response) => {
              const rejected = response.statusCode === 401 || response.statusCode === 403;
              closeDown(rejected ? HUB_CLOSE_CODES.unauthorized : 1011, rejected ? "The hub rejected this member token" : "The hub failed");
              hub.terminate();
            });
            hub.on("close", (code: number, reason: Buffer) => closeDown(code, reason.toString("utf8")));
            hub.on("error", () => closeDown(1011, "The hub cannot be reached"));
          },
          onMessage: (_socket, data) => {
            if (upstream?.readyState === WebSocket.OPEN) upstream.send(data);
            else if (upstream === null || upstream.readyState === WebSocket.CONNECTING) waiting.push(data);
          },
          onClose: (_socket, { code, reason }) => {
            const hub = upstream;
            upstream = null;
            if (hub === null) return;
            if (hub.readyState === WebSocket.OPEN) hub.close(sendableCode(code), reason);
            else hub.terminate();
          },
          onError: () => {
            upstream?.terminate();
            upstream = null;
          },
        };
      },
      { auth: "none" },
    );

    this.bb.http.route(
      "POST",
      ROUTE_JOIN,
      async (context) => {
        const port = this.here.port;
        if (port === null) return Response.json({ ok: false, error: { code: "offline", message: "No hub runs here" } }, { status: 503 });
        const request = context.req.raw;
        const body = await request.text();
        if (body.length > 16 * 1024) return Response.json({ ok: false, error: { code: "bad_request", message: "Too large" } }, { status: 413 });
        const answer = await fetch(`http://127.0.0.1:${port}${HUB_JOIN_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body });
        return new Response(await answer.text(), { status: answer.status, headers: { "content-type": "application/json" } });
      },
      { auth: "none" },
    );

    this.bb.http.route(
      "GET",
      ROUTE_HEALTH,
      () => Response.json({ ok: this.here.port !== null, service: "multiplayer-hub" }, { status: this.here.port === null ? 503 : 200 }),
      { auth: "none" },
    );
  }
}
