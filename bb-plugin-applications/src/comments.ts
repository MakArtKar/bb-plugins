// The message a batch of Markdown comments becomes. It follows the PDF
// viewer's "PDF comment on `<file>`" shape, so agents read both the same way.

export interface Pending {
  id: string;
  quote: string;
  body: string;
}

export function formatComments(file: string, comments: readonly Pending[]): string {
  return comments
    .map((comment) => {
      const quote = comment.quote
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");
      return `Markdown comment on \`${file}\`:\n${quote}\n${comment.body.trim()}`;
    })
    .join("\n\n");
}
