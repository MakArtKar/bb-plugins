# bb-plugin-modify-inplace

Changes a fragment of an agent reply in place. The agent does not write a new
message: the reply itself changes, and the rest of it stays as it was.

Select text in an agent reply and pick **Modify inplace** in the selection
menu (next to Add to chat and Reply in side chat). The action is also in each
reply's action bar; there it edits the whole reply. A small window opens next
to the selection:

1. Write what to change: "explain this in simpler words", "this is wrong, we
   use X", "shorter". Enter sends, Shift+Enter adds a line, Escape closes.
2. The window becomes a chat with the thread's agent. When the agent applies an
   edit, the reply changes on screen at once. Ask for more changes in the same
   chat; each one applies to the edited text.
3. Close the window when done. **Undo** in the window drops the latest change.

Under an edited reply: **Show original** / **Show edited**, **Undo** (drop the
latest change), and **Revert** (drop all changes, with a confirmation).
"Copy message" copies the edited text while it is shown.

## How it works

- The first message of the chat forks the thread into a hidden side thread,
  like bb's Reply in side chat. The fork is the same agent with the same
  conversation, so it knows why it wrote the reply. Its agent-only context
  holds the current text of the reply (Markdown), the selected fragment, and
  the rules: change only what the user asks, fix only the parts the change
  makes wrong, no file changes. The user's remark goes with the fork request,
  so the first turn starts together with the fork. The fork starts at the
  reply (`sourceSeqEnd`), or at the thread's end when the provider cannot fork
  there. It uses the thread's provider and model.
- Only these forks get the agent tool `modify_message_in_place`
  (`bb.agents.configure`). It takes a list of `find`/`replace` edits. Each
  `find` must occur exactly once in the current text (runs of whitespace may
  differ); otherwise the tool returns an error and the agent tries again.
  The edits apply together or not at all, so the rest of the reply stays
  byte for byte.
- bb has no API to change an agent message, so each change is stored as a
  version of the reply in the plugin's SQLite database. The frontend puts a
  container after the reply's Markdown and hides the original with an
  attribute (`lib/dom.ts`, the same approach as bb-plugin-clean-answers). The
  original in bb never changes.
- After the first change from a chat, a pill **Edits of replies** goes into
  the thread's composer. When you send your next message, the pill turns into
  an agent-only note with each changed paragraph before and after, so the
  thread's agent continues from the edited text. Remove the pill if the agent
  does not need to know. You can also add it from the `@` menu while there
  are edits the agent was not told about.
- With clean answers on, the clean answer retells the edited text: after each
  change, Undo, or Revert this plugin asks clean-answers (RPC
  `source_changed`) to rewrite the reply again, and clean-answers reads the
  edited text from this plugin (RPC `edited_texts`). While the clean answer
  shows, only the "Edited in place" line with Undo and Revert shows under it.
  A fragment selected in a clean answer goes to the agent with the clean
  answer, so it finds the part of the reply that the fragment retells.
- Closing the window archives the fork (after its turn ends). An hourly sweep
  archives forks of windows that were never closed.

## Limits

- A reply that the agent is still writing cannot be edited until its turn
  ends.
- Each chat is a fork of the whole conversation, so its first turn reads the
  thread's full context. In a long thread with a large model, expect several
  seconds to a minute before the first edit.
- The same reply open in two panes shows the edited text in one of them.

## Build

```sh
npm install
npm test
bb plugin build .
bb plugin install "$PWD" --yes
```
