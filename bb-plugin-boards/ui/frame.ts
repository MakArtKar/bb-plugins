// The sandboxed page a card template runs in. It gets bb's colors and the
// card's data, and can reach neither bb nor the network.
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:";
const VARS = ["background", "foreground", "muted-foreground", "border", "primary", "primary-foreground", "card", "destructive"];

const BOOT = `(() => {
  const subs = [];
  window.board = { data: undefined, props: {}, ready: false, onData(fn) { subs.push(fn); if (board.ready) fn(board.data, board.props); } };
  addEventListener("message", (e) => {
    if (e.source !== parent || e.data?.type !== "board:data") return;
    Object.assign(board, { data: e.data.data, props: e.data.props, ready: true });
    for (const fn of subs) fn(board.data, board.props);
  });
})();`;

const colors = () => {
  const style = getComputedStyle(document.documentElement);
  return VARS.map((v) => `--${v}:${style.getPropertyValue(`--${v}`)}`).join(";");
};

/** An HTML card's own page, with bb's colors to use; what it leaves unstyled stays black on white. */
export const pageDocument = (html: string) => html.replace(/^(\s*<!doctype[^>]*>)?/i, (doctype) => `${doctype}<style>:root{${colors()}}</style>`);

export function templateDocument(html: string, mode: string): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<style>:root{${colors()};color-scheme:${mode}}body{margin:12px;font:14px/1.45 system-ui,sans-serif;color:var(--foreground);background:var(--background)}</style>
<script>${BOOT}</script>
${html}`;
}

/** Addresses a site serves for embedding, where its normal page refuses a frame. */
export function embedUrl(link: string): string {
  const url = new URL(link);
  const host = url.hostname.replace(/^www\./, "");
  const video = host === "youtu.be" ? url.pathname.slice(1) : host === "youtube.com" ? url.searchParams.get("v") : null;
  if (video) return `https://www.youtube-nocookie.com/embed/${video}`;
  if (host === "figma.com" && !url.pathname.startsWith("/embed")) return `https://www.figma.com/embed?embed_host=bb&url=${encodeURIComponent(link)}`;
  const page = host.endsWith(".notion.site") && !url.pathname.startsWith("/ebd/") ? /([0-9a-f]{32})$/.exec(url.pathname) : null;
  if (page) return `https://${url.hostname}/ebd/${page[1]}`;
  return link;
}
