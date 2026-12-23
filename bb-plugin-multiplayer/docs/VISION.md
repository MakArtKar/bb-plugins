# Vision

## Goal

Describe the long-term direction of the Multiplayer plugin and the principles
that should guide its product and architecture decisions.

## What It Is

The Multiplayer plugin connects the bb instances of a team through a hub, so
that members can see each other's threads and later write in them.

## Principles

- **N independent bbs plus a hub**: each member runs a complete bb of their
  own. A shared hub handles and routes requests and events between them.
- **A plugin, not a fork**: bb core is never changed. Team features live in
  the `multiplayer` plugin and the hub, and every member runs a normal bb.
  Experimental Plugin SDK APIs are acceptable.
- **Own bb, own resources**: each member has their own subscription, tools,
  files, plugins and settings. Team-wide subscriptions and shared spaces are
  also acceptable.
- **Seamless**: in the UI, it looks as if your teammate wrote the message
  right in your thread.
- **Hub runs anywhere**: inside a member's bb, on a machine of their bb, or as
  a process of its own on any server. No fixed server or domain. Starting one
  takes one click or one command.
- **Several teams**: a person can be in several teams at once, and one thread
  can be shared with several of them, so people of different teams work in it
  together.
