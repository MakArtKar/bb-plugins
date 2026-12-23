# Multiplayer for bb

See your teammates' [bb](https://github.com/get-bb/bb) threads in your own bb,
live, and write in them with your own agent.

- A teammate's thread appears in your sidebar and follows theirs as it runs.
- Write in it, and **your** agent answers, on your subscription and your
  machine. Everyone sees the message and the answer in the same thread.
- Each thread is public, read-only or hidden.
- Passwords, tokens and keys are masked before anything leaves your machine.

It is an ordinary plugin for an ordinary bb. Members connect through a small
hub, which the plugin runs for you in one click.

```mermaid
flowchart LR
  A["Alice's bb"] <--> H[hub]
  B["Bob's bb"] <--> H
```

## Set up

**1. Install the plugin**, each member in their own bb (0.52 or newer).

```sh
bb plugin install git:https://github.com/MakArtKar/bb-plugins.git@main --subdirectory bb-plugin-multiplayer
```

**2. One of you creates the team:** Settings → Multiplayer → Teams → Create a
team. Pick where its hub runs:

| Where | What happens |
|---|---|
| **This computer** | The plugin runs the hub. Teammates connect through bb's public address when bb has one (`BB_APP_URL`), otherwise through this computer's address (Tailscale, public or LAN). |
| **A machine of your bb** | A server you added to bb that stays on. The plugin runs the hub there. |
| **A server** | Run one command there and paste the code it prints in Join a team. It needs Node 20 or newer. |

```sh
curl -fsSLo multiplayer-hub.mjs https://raw.githubusercontent.com/MakArtKar/bb-plugins/main/bb-plugin-multiplayer/bin/multiplayer-hub.mjs \
  && node multiplayer-hub.mjs start --background --team Design
```

**3. Invite each member:** Invite on the team's card makes a code for one
person, valid 7 days. They paste it in Join a team, with their name.

## Use

**Who sees a thread.** The button at the top right of a thread says Public,
Read-only or Hidden. New threads are hidden until you open them to the team;
the default is a setting (Settings → Multiplayer → New threads). Threads from
before you joined are hidden too.

**Several teams.** You can be in several teams at once, and share one thread
with several of them: each team has its own Public, Read-only or Hidden, in the
thread's visibility dialog. People of every team that sees a public thread
write in it together and see each other's names. A new thread follows the
defaults in the default team (a star on the Teams page) and is hidden from the
others. Someone in two teams that both see a thread gets a copy in each.

**Admins** invite, withdraw invites, remove members and make others admins.
The person who created the team is one. Leaving keeps the copies you have;
deleting the team removes it for everyone.

**A teammate's thread** is in the project `<name> (<team>)`. It is archived and
deleted together with theirs. You can archive or delete it for yourself.

**Writing in it.** One person writes at a time; other messages wait in line.
Your agent sees the conversation, but not your teammate's files. The author's
agent learns about your message with the author's next one. You and the author
can both stop your agent's answer. If your agent asks something, you get the question in the
same thread. While the author is offline, your message waits.

**From the command line**, also for your agents:

| Command | |
|---|---|
| `bb multiplayer status` | your teams, and who is online |
| `bb multiplayer threads` | threads teammates share |
| `bb multiplayer read <thread>` | the end of a teammate's thread as text |
| `bb multiplayer share <visibility> [<thread>] [--team <team>]` | who sees a thread of yours; without `--team`, in every team that sees it now |
| `bb multiplayer join <code> --name <you>`, `leave <team>` | join a team, leave it |
| `bb multiplayer create <name> --as <you> [--machine <name>]` | a new team, its hub here or on a machine |
| `bb multiplayer invite <team>`, `revoke`, `remove`, `role` | run a team you are an admin of |

## Good to know

- **The filter is a net, not a wall.** It masks known token formats and values
  next to words like `password` or `api_key`. It cannot know that a sentence is
  confidential: hide such a thread. Titles, commands and command output of a
  shared thread are shared too.
- **What was shown stays shown.** Hiding a thread archives teammates' copies;
  it does not erase them from their machines. Deleting it deletes the copies.
- **Writing depends on the bb version.** bb has no public call to add a turn to
  a thread, so the plugin uses an internal one and turns writing on only for
  releases it was checked with (0.52). On others, teammates can read.
- Teammates cannot write in threads that run on another machine of their author.
- When the author edits an old message, copies show both the old turns and the
  new ones.

## The hub on a server

The command downloads the hub (one file, it needs only Node) and keeps it in `~/.multiplayer-hub` (`--data`): teams,
members and hashes of their tokens. Members connect to
`ws://<the server's address>:47900`, which is not encrypted: on the open
internet, put the hub behind HTTPS and pass `--url wss://<your domain>`.
`node multiplayer-hub.mjs` also runs the hub's own tools: `invite`, `members`, `role`,
`remove`, `revoke`, `create-team`, `stop` (`--help` lists them).

## Develop

```sh
npm install
npm test            # a hub and several bbs in memory
npm run typecheck
npm run build:hub   # after changing hub/: rebuilds bin/multiplayer-hub.mjs
bb plugin install . # then: bb plugin reload multiplayer
```

How it works: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Why it exists:
[docs/VISION.md](docs/VISION.md).

## License

[MIT](LICENSE). Parts of the secret filter come from
[bb-plugin-guest-view](https://github.com/nfour/bb-plugins), see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
