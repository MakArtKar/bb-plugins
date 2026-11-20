# bb-plugin-clean-answers

Shows the agent's answers rewritten in plainer language. Claude Sonnet
rewrites each answer; the original message does not change.

Check **clean answers** in the thread header to turn it on for that thread.
Each assistant message on screen is then replaced by its rewrite, which
streams in as the model writes it. Uncheck the box to see the originals again.
The choice is stored per thread on the server.

How it works:

- The frontend finds the assistant messages of the thread in the page and asks
  the server for their rewrites. The server reads each message's Markdown from
  the thread timeline.
- The server runs `claude -p` with the configured model (Claude Sonnet by
  default) and no tools, MCP servers, settings, or session files. It uses the
  Claude login of the user that runs the bb server, so no API key is needed.
- The rewrite rules are the `clean-answers` skill of the
  [`.agents`](https://github.com/MakArtKar/.agents) repository,
  `~/.agents/skills/clean-answers/SKILL.md` on the bb server. Its body,
  without the YAML frontmatter, is the system prompt; the model also gets the
  user message the answer replies to. The caption under each rewrite links to
  the skill file.
- Rewrites stream to the page over realtime and are stored in the plugin's
  SQLite database, keyed by message. A changed message, model, skill, or
  extra instructions rewrites the message again.
- Messages of a turn that is still running wait until the thread goes idle.
- A message edited in place with bb-plugin-modify-inplace is rewritten from
  its edited text, which the server reads from that plugin (RPC
  `edited_texts`). After each edit that plugin calls `source_changed`, and the
  message is rewritten again.
- Answers shorter than `minChars` characters are left as they are.
- React owns the message DOM, so the plugin adds a container after each
  message's Markdown and hides the original with an attribute
  (`lib/dom.ts`). Links in the rewrite render like in any message.
- The message's "Copy message" action, in the action bar or in the actions
  menu, copies the text on screen: the rewrite while it is shown
  (`lib/copy.ts`).

Settings (`bb plugin config clean-answers set <key> <value>`):

| Key | Default | Meaning |
|---|---|---|
| `model` | `claude-sonnet-5-5` | Model for `claude --model` |
| `skillPath` | `~/.agents/skills/clean-answers/SKILL.md` | Skill file with the rewrite rules |
| `claudePath` | empty | Path to the `claude` CLI; empty finds it on `PATH` or in `~/.local/bin` |
| `minChars` | `200` | Answers shorter than this stay as they are |
| `concurrency` | `2` | Rewrites that run at the same time |
| `instructions` | empty | Extra instructions added to every rewrite |

Limits:

- The bb server user must be logged in to Claude Code (`claude` works in its
  shell), and the skill file must exist there. Without it every rewrite fails
  with "rules not found".
- The rewriter explains terms, so long and dense answers get longer. In a
  test, Sonnet turned a 4,500-character answer into 7,900 characters in
  22 seconds.

## Build

```sh
npm install
bb plugin build .
bb plugin install "$PWD" --yes
```
