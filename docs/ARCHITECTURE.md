# Architecture

Three parts: **Hub**, **Relay** and **Mirror agent**. Inside each bb everything
talks directly. Only Relays talk through the Hub.

```mermaid
flowchart TB
  O["Other members' bbs"] <--> H(("Hub"))
  H <--> R
  subgraph M["A member's machine"]
    subgraph MP["Multiplayer plugin"]
      R["Relay"]
      P["Mirror agent"]
    end
    subgraph BB["bb"]
      W["Window / CLI"] --> S["bb server"]
      S <--> D["bb daemon"]
      D <--> A["Agents: Claude, Codex"]
    end
  end
  R <-->|"watches and writes threads"| S
  D <-->|"plays turns in copies"| P
  R <-.-|"records of a turn"| P
```

| Part | What it does | Runs in | Code |
|---|---|---|---|
| **Hub** | Knows the members, passes requests and events between them, stores no threads | its own process | `hub/` |
| **Relay** | Shares this bb's threads, keeps copies of teammates' threads, passes turns between them | the bb server (`server.ts`) | `src/plugin`, `src/share`, `src/mirror`, `src/turns` |
| **Mirror agent** | Draws a copy by replaying a teammate's turn; calls no model | a process the daemon starts (`host.ts`) | `src/bridge` |

## Reading a teammate's thread

```mermaid
sequenceDiagram
  participant AS as Alice's bb
  participant AR as Alice's Relay
  participant BR as Bob's Relay
  participant BS as Bob's bb
  participant BM as Bob's mirror agent
  AS->>AR: the thread changed
  AR->>BR: event: thread changed
  BR->>AR: records after the last one I have
  AR-->>BR: records, trimmed and masked
  BR->>BS: sends Alice's message into the copy
  BS->>BM: plays the turn
  loop until the turn ends
    BM->>BR: next records? (waits up to 15 s)
    BR-->>BM: records
    BM->>BS: draws them
  end
```

A **record** is a bb thread event without what teammates do not need
(`src/shared/records.ts`). Bob's Relay stores the records and the place the copy
has reached, so a lost connection or a restart costs nothing: it asks for what
comes after. Text that is being typed is masked as a stream
(`LiveMask`): a secret may arrive in two pieces.

## Writing in a teammate's thread

```mermaid
sequenceDiagram
  participant BS as Bob's bb
  participant BR as Bob's Relay
  participant BH as Bob's agent, in a hidden thread
  participant AR as Alice's Relay
  participant AS as Alice's bb
  BS->>BR: may this message go? (dispatch hook)
  BR-->>BS: wait
  BR->>AR: a turn, please
  AR->>AS: opens Bob's turn when the thread is free
  AR-->>BR: the turn's id
  Note over BS: the copy shows everything before that turn, then the message goes
  BR->>BH: the message, with the conversation so far
  BH-->>BR: the answer, piece by piece
  BR->>AR: numbered batches of records
  AR->>AS: writes them into the thread
  Note over AS: all copies follow, Bob's too
```

**One thread, one order.** Alice's Relay (`src/turns/desk.ts`) gives turns one at
a time. Her own messages wait while a teammate's turn runs, and everyone goes in
the order they asked.

**Bob's own copy shows his turn from Alice's records** like everyone else's, so
all copies agree.

**Batches are numbered,** so one that is sent twice is written once. A writer
that says nothing for 75 seconds is given up; the keepalive is every 20.

**Who wrote a turn** is in its id (`mpt_<member>_<random>`), so forks and copies
keep it. Names appear once a thread has two writers.

**Alice's agent** runs in its own session and never saw Bob's turn. It gets the
turns it missed with Alice's next message, in a part only the agent sees
(`src/turns/notes.ts`).

## The one internal call

bb has no public way to add a turn to a thread. `src/turns/core-events.ts` uses
the route the daemon reports events to. It is the only such place, it works only
for bb releases it was checked with, and without it reading still works.

It needs the id of the daemon's session, which is only in bb's database. The
database is read **in a separate process**: a second SQLite library inside the
server would drop the first one's locks and crash bb.

## Rules

- The plugin changes nothing in bb and nothing in how bb is started.
- Without the hub, bb works as usual; only teammates are missing.
- Only masked records leave the author's machine. The Hub is trusted to pass
  them on, not to filter them.
- Each member decides about their own threads: the author's Relay checks every
  request against the thread's visibility at that moment.
- The author's deletion removes copies; a viewer's changes stay with the viewer.

## Tests

`test/helpers/fake-bb.ts` is a small bb in memory: threads, queue, an agent
whose answers the test writes. The hub, the plugin and the mirror agent in it
are the real ones. `copies`, `writing` and `restarts` drive several of them
together.
