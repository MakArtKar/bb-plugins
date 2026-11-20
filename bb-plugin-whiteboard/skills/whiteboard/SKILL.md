---
name: whiteboard
description: Draw on the user's Whiteboard (Excalidraw boards in bb's right panel). Use when the user asks for a whiteboard, a board, a progress board, or to add, move, or change something on a board; or when a `.excalidraw` file is open in the Whiteboard tab.
---

# Whiteboard

A board is a plain `.excalidraw` JSON file in the workspace, usually under
`boards/`. The Whiteboard plugin shows it in the right panel: new tab →
Actions → "Whiteboard", or open the file link. The user edits it there; the
plugin saves each edit to the file.

- To change a board, edit the file. The open board reloads it within about
  2 seconds. Read the file first: the user may have moved or added elements.
- Keep the user's elements: change or add elements by `id`, do not regenerate
  the whole file unless asked.
- Format: `{"type":"excalidraw","version":2,"elements":[...],"appState":{},"files":{}}`.
  Each element needs `id`, `type`, `x`, `y`, `width`, `height`; missing
  fields get defaults. Bind text to a shape with `containerId` on the text and
  `boundElements: [{"type":"text","id":...}]` on the shape. Arrows use
  `points` and `startBinding`/`endBinding`.
- The `excalidraw` skill has a full element reference.
- Tell the user the file path as a Markdown link so they can open it.
