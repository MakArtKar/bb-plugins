# Multiplayer for bb

See your teammates' [bb](https://github.com/get-bb/bb) threads in your own bb,
live, and write in them with your own agent.

- A teammate's thread appears in your sidebar and follows theirs as it runs.
- Write in it, and **your** agent answers, on your subscription and your
  machine. Everyone sees the message and the answer in the same thread.
- Each thread is public, read-only or hidden.
- Passwords, tokens and keys are masked before anything leaves your machine.

It is an ordinary plugin for an ordinary bb. Members connect through a small
hub that one of you runs.

```mermaid
flowchart LR
  A["Alice's bb"] <--> H[hub]
  B["Bob's bb"] <--> H
```

## Set up

**1. Run the hub** on a machine every member can reach. It needs Node 22.18 or
newer.

```sh
git clone https://github.com/MakArtKar/bb-plugin-multiplayer
cd bb-plugin-multiplayer
npm install --omit=dev
node hub/cli.ts serve
```

It listens on `127.0.0.1:47900`. Put it behind a proxy with TLS, or use a
private network (`--host`): the hub sees the threads that are shared.

**2. Invite each member.** The command prints a token for this member alone.

```sh
node hub/cli.ts invite Alice --url wss://team.example.com
```

**3. Install the plugin and join**, each member in their own bb (0.52 or newer).

```sh
bb plugin install https://github.com/MakArtKar/bb-plugin-multiplayer
```

Then open Settings → Multiplayer → Team and enter the hub's address and the token.

## Use

**Who sees a thread.** The button at the top right of a thread says Public,
Read-only or Hidden. New threads are public; the default is a setting. Threads
from before you joined are hidden until you change them.

**A teammate's thread** is in the project `<name> (team)`. It is archived and
deleted together with theirs. You can archive or delete it for yourself.

**Writing in it.** One person writes at a time; other messages wait in line.
Your agent sees the conversation, but not your teammate's files. The author's
agent learns about your message with the author's next one. You and the author
can both stop your agent's answer. If your agent asks something, you get the question in the
same thread. While the author is offline, your message waits.

**From the command line**, also for your agents:

| Command | |
|---|---|
| `bb multiplayer status` | the team, and who is online |
| `bb multiplayer threads` | threads teammates share |
| `bb multiplayer read <thread>` | the end of a teammate's thread as text |
| `bb multiplayer share <visibility> [<thread>]` | who sees a thread of yours |
| `bb multiplayer join <hub>`, `leave` | join a team, leave it |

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

## Run the hub for good

`serve` keeps members in `~/.multiplayer-hub` (`--data`), as hashes of their
tokens. `members` lists them, `remove <id>` removes one at once, `rotate <id>`
replaces a token.

## Develop

```sh
npm install
npm test            # a hub and several bbs in memory
npm run typecheck
bb plugin install . # then: bb plugin reload multiplayer
```

How it works: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Why it exists:
[docs/VISION.md](docs/VISION.md).

## License

[MIT](LICENSE). Parts of the secret filter come from
[bb-plugin-guest-view](https://github.com/nfour/bb-plugins), see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
