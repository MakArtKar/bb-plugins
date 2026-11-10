# bb-plugin-pdf-viewer

Opens `.pdf` files in the right panel. On touch devices it draws every page with
pdf.js in a scrolling column, because mobile browsers show only the first page of
a PDF in an iframe. On desktop it keeps the browser's viewer.

It replaces the built-in PDF preview, so disable that one:

```sh
bb plugin disable pdf-preview
```

Fonts that are not embedded in the PDF fall back to system fonts on touch devices.
