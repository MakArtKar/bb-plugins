#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// The hub as its own process.
//
//   node hub/cli.ts serve  [--host 127.0.0.1] [--port 47900] [--data <dir>] [--name <team>]
//   node hub/cli.ts invite <member name> [--reissue] [--data <dir>] [--url <public hub url>] [--json]
//   node hub/cli.ts members [--data <dir>] [--json]
//   node hub/cli.ts remove <member id> [--data <dir>]
//   node hub/cli.ts rotate <member id> [--data <dir>] [--url <public hub url>]
//
// The data directory holds hub.json (members and token hashes). `invite`,
// `remove` and `rotate` edit that file; a running `serve` picks the change up
// within a few seconds. $MULTIPLAYER_HUB_PORT and $MULTIPLAYER_HUB_DATA set the defaults of
// --port and --data.

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MultiplayerHub } from "./server.ts";
import {
  FileHubStore,
  emptyHubState,
  inviteMember,
  removeMember,
  rotateMemberToken,
} from "./store.ts";

const USAGE = `Usage:
  multiplayer-hub serve  [--host 127.0.0.1] [--port 47900] [--data <dir>] [--name <team name>]
  multiplayer-hub invite <member name> [--reissue] [--data <dir>] [--url <hub url members use>] [--json]
  multiplayer-hub members [--data <dir>] [--json]
  multiplayer-hub remove <member id> [--data <dir>]
  multiplayer-hub rotate <member id> [--data <dir>] [--url <hub url members use>]

Default port: $MULTIPLAYER_HUB_PORT or 47900
Default data dir: $MULTIPLAYER_HUB_DATA or ~/.multiplayer-hub`;

function joinHint(url: string | undefined, token: string): string {
  const hubUrl = url ?? "ws://<this-host>:<port>";
  return [
    `Token: ${token}`,
    "",
    "The member runs this in their bb (or pastes the values in Settings, Multiplayer):",
    `  bb multiplayer join ${hubUrl} --token ${token}`,
  ].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      host: { type: "string" },
      port: { type: "string" },
      data: { type: "string" },
      name: { type: "string" },
      url: { type: "string" },
      json: { type: "boolean" },
      reissue: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help === true || command === undefined || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return command === undefined && values.help !== true ? 1 : 0;
  }
  const dataDir = resolve(
    values.data ?? process.env.MULTIPLAYER_HUB_DATA ?? join(homedir(), ".multiplayer-hub"),
  );
  const store = new FileHubStore(join(dataDir, "hub.json"));

  switch (command) {
    case "serve": {
      if ((await store.load()) === null) {
        await store.save(emptyHubState(values.name ?? "team"));
      }
      const hub = await MultiplayerHub.create({
        store,
        name: values.name,
        reloadIntervalMs: 3_000,
        logger: {
          info: (message, data) => log("info", message, data),
          warn: (message, data) => log("warn", message, data),
        },
      });
      const port = await hub.listen({
        host: values.host ?? "127.0.0.1",
        port: Number(values.port ?? process.env.MULTIPLAYER_HUB_PORT ?? 47900),
      });
      log("info", "hub ready", { port, dataDir, name: hub.name });
      const shutdown = () => {
        log("info", "shutting down");
        void hub.close().then(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      return await new Promise<number>(() => {});
    }
    case "invite": {
      const name = rest.join(" ").trim();
      if (name === "") {
        process.stderr.write(`invite needs a member name\n${USAGE}\n`);
        return 1;
      }
      const { member, token, reissued } = await inviteMember(store, name, { reissue: values.reissue === true });
      if (values.json === true) {
        process.stdout.write(`${JSON.stringify({ member: { id: member.id, name: member.name }, token, reissued })}\n`);
      } else {
        process.stdout.write(
          `${reissued ? `New token for ${member.name} (${member.id}); the old one stops working.` : `Invited ${member.name} as ${member.id}.`}\n${joinHint(values.url, token)}\n`,
        );
      }
      return 0;
    }
    case "members": {
      const state = await store.load();
      const members = state?.members ?? [];
      if (values.json === true) {
        process.stdout.write(
          `${JSON.stringify(members.map(({ id, name, createdAt }) => ({ id, name, createdAt })))}\n`,
        );
      } else if (members.length === 0) {
        process.stdout.write("No members yet. Run: multiplayer-hub invite <name>\n");
      } else {
        for (const member of members) {
          process.stdout.write(`${member.id}\t${member.name}\n`);
        }
      }
      return 0;
    }
    case "remove": {
      const id = rest[0];
      if (id === undefined) {
        process.stderr.write(`remove needs a member id\n${USAGE}\n`);
        return 1;
      }
      const removed = await removeMember(store, id);
      process.stdout.write(removed ? `Removed ${id}.\n` : `No member ${id}.\n`);
      return removed ? 0 : 1;
    }
    case "rotate": {
      const id = rest[0];
      if (id === undefined) {
        process.stderr.write(`rotate needs a member id\n${USAGE}\n`);
        return 1;
      }
      const token = await rotateMemberToken(store, id);
      if (token === null) {
        process.stdout.write(`No member ${id}.\n`);
        return 1;
      }
      process.stdout.write(`New token for ${id}.\n${joinHint(values.url, token)}\n`);
      return 0;
    }
    default:
      process.stderr.write(`Unknown command ${command}\n${USAGE}\n`);
      return 1;
  }
}

function log(level: string, message: string, data?: Record<string, unknown>): void {
  process.stderr.write(
    `${JSON.stringify({ time: new Date().toISOString(), level, message, ...data })}\n`,
  );
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(1);
  },
);
