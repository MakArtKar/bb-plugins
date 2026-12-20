---
name: boards
description: Read and change the user's infinite boards (Boards, доски) in bb, and create new kinds of cards for them. Use when the user asks to put something on a board, change or draw on a board, show live data, a database query, a file, a note or an automation's result on a board, or make a new card type.
---

# Boards

Everything goes through `bb boards` (`bb boards --help`, `bb boards <command> --help`). Changes appear in open windows at once.

## Work on a board

- `bb boards list`, then `bb boards read <board>`: element ids, positions, text, cards. Read before you change anything; the user arranges the board by hand.
- `bb boards add <board>` with one of `--chat <threadId>`, `--url <https://…>`, `--html "$(cat page.html)"`, `--type <name> --props '{"field":"value"}'`. Without `--x`/`--y` the card lands right of everything.
- `bb boards update <board> <element> --json '{"x":0,"y":0,"width":600}'`, `bb boards remove <board> <element>`.
- `bb boards draw <board> --json '[…]'`: Excalidraw skeletons. Arrows bind by id:
  `[{"type":"rectangle","id":"a","x":0,"y":0,"width":180,"height":70,"label":{"text":"API"}},{"type":"rectangle","id":"b","x":300,"y":0,"width":180,"height":70,"label":{"text":"DB"}},{"type":"arrow","x":180,"y":35,"width":120,"height":0,"start":{"id":"a"},"end":{"id":"b"}}]`

## Make a new kind of card

A card type is data, so it needs no plugin change: a **source** says where data comes from, a **type** draws it. Several types may read one source. Steps: make the source, check it with `bb boards source run <name> --props '{…}'`, make the type, add a card.

### Source, one of

- **SQL**: `bb boards source set sales --db shop --query "SELECT city, total FROM sales WHERE year = :year"`. SQLite, read-only, up to 1000 rows, 10 s. Re-runs within about a second of any write to the file. `--db` is a name in the plugin's folder or an absolute path on the bb server. Create and fill a named database with `bb boards sql shop "CREATE TABLE …"`.
- **Command**: `bb boards source set note --command 'cat "$PROP_path"' --every 5`. Runs on the bb server, prints JSON or text, 60 s. Always quote `"$PROP_…"`. It does not run until the user presses «Разрешить» on a card that reads it; tell them so. Changing the command asks again.
- **Push**: `bb boards source set build --push`, then `bb boards push build --json '{…}'` from a script, an automation or an agent.

### Type

```sh
bb boards type set note --title "Заметка" --source note \
  --fields '[{"name":"path","label":"Путь к файлу","default":"/home/me/vault/inbox.md"}]' \
  --width 420 --height 360 --html "$(cat note.html)"
```

`fields` are asked when the user adds a card; their values reach the source as `:name` / `$PROP_name` and the template as `props`. The type then shows up in the board's «+ Карточка» dialog. Setting a type again updates every card of it.

The template is an HTML fragment in a sandboxed frame:

```html
<h3 id="title"></h3><pre id="text" style="white-space:pre-wrap"></pre>
<script>
  board.onData((data, props) => {           // now and after every change
    title.textContent = props.path;
    text.textContent = data;                // SQL: array of row objects
  });
</script>
```

- No network and no CDN: inline all CSS and JS, draw charts as SVG. Images only as `data:` URLs.
- Colors: `var(--foreground)`, `--muted-foreground`, `--border`, `--primary`, `--card`, `--background`, `--destructive`; they follow bb's theme. An `--html` page can use them too: set its `background` and `color` with them, or it stays black on white.
- Put data in with `textContent` or escape it; make the layout fill any size, since the user resizes cards.
- A site that allows framing needs no type: use `--url`. A template cannot send anything back; editing from a card is not supported yet.
