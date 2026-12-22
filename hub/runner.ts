// A hub kept in one directory and started on demand, on the same port each
// time so the addresses in teammates' bbs keep working. The plugin runs one
// for "this computer" and its host entry runs one on a machine of this bb.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { JoinResult } from "./protocol.ts";
import { MultiplayerHub, type HubLogger } from "./server.ts";
import { FileHubStore, createTeamWithAdmin } from "./store.ts";

export interface HubRunnerOptions {
  /** Where the hub keeps hub.json and the port it last used. */
  dir: string;
  /** The interface to listen on: 127.0.0.1 behind a proxy, 0.0.0.0 for other machines. */
  host: string;
  /** The port to use when none was saved yet (0 picks a free one). */
  port?: number;
  logger?: HubLogger;
}

export class HubRunner {
  readonly store: FileHubStore;
  private readonly options: HubRunnerOptions;
  private hub: MultiplayerHub | null = null;
  private starting: Promise<MultiplayerHub> | null = null;
  private boundPort: number | null = null;

  constructor(options: HubRunnerOptions) {
    this.options = options;
    this.store = new FileHubStore(join(options.dir, "hub.json"));
  }

  /** The port the hub listens on, null while it is stopped. */
  get port(): number | null {
    return this.hub === null ? null : this.boundPort;
  }

  /** The hub's teams on disk (none when it never ran). */
  async teamCount(): Promise<number> {
    return (await this.store.load())?.teams.length ?? 0;
  }

  /** Start the hub if it is not running, and say its port. */
  async ensure(): Promise<number> {
    await this.running();
    return this.boundPort!;
  }

  /** Make a team with `adminName` as its admin and owner. */
  async createTeam(teamName: string, adminName: string): Promise<JoinResult> {
    const hub = await this.running();
    const made = await createTeamWithAdmin(this.store, teamName, adminName);
    await hub.reload();
    return {
      token: made.token,
      team: { id: made.team.id, name: made.team.name },
      member: { id: made.member.id, name: made.member.name, role: made.member.role, owner: made.member.owner },
    };
  }

  /** Stop the hub when it has no teams left. Says whether it stopped. */
  async release(): Promise<boolean> {
    if ((await this.teamCount()) > 0) return false;
    await this.close();
    return true;
  }

  async close(): Promise<void> {
    const hub = this.hub ?? (this.starting === null ? null : await this.starting.catch(() => null));
    this.hub = null;
    this.starting = null;
    await hub?.close();
  }

  private running(): Promise<MultiplayerHub> {
    if (this.hub !== null) return Promise.resolve(this.hub);
    this.starting ??= this.start().then(
      (hub) => {
        this.hub = hub;
        return hub;
      },
      (error: unknown) => {
        this.starting = null;
        throw error;
      },
    );
    return this.starting;
  }

  private async start(): Promise<MultiplayerHub> {
    await mkdir(this.options.dir, { recursive: true, mode: 0o700 });
    const hub = await MultiplayerHub.create({ store: this.store, logger: this.options.logger, reloadIntervalMs: 5_000 });
    const saved = await this.savedPort();
    const wanted = saved ?? this.options.port ?? 0;
    let port: number;
    try {
      port = await hub.listen({ host: this.options.host, port: wanted });
    } catch (error) {
      // The port is taken: take another (a saved one moves teammates' addresses with it).
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || wanted === 0) {
        await hub.close();
        throw error;
      }
      this.options.logger?.warn("the hub's port is taken, so it moves", { port: wanted });
      port = await hub.listen({ host: this.options.host, port: 0 });
    }
    this.boundPort = port;
    if (port !== saved) await writeFile(join(this.options.dir, "port"), `${port}\n`, { mode: 0o600 });
    return hub;
  }

  private async savedPort(): Promise<number | null> {
    const text = await readFile(join(this.options.dir, "port"), "utf8").catch(() => "");
    const port = Number.parseInt(text.trim(), 10);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  }
}
