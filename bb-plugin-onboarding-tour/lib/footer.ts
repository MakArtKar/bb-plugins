// Put the tour button right after the account item of the sidebar footer.
//
// bb orders footer items by the server-synced `sidebar.footerOrder` UI
// preference; plugin items come after the built-in ones unless the order says
// otherwise. On install the plugin inserts its own key after
// "builtin:account". It never moves or removes another item, and it leaves a
// footer the owner already arranged with the tour button in it alone.

export const ACCOUNT_FOOTER_KEY = "builtin:account";

export function placeAfterAccount(
  order: readonly string[],
  hidden: readonly string[],
  ownKey: string,
): string[] | null {
  if (hidden.includes(ownKey)) return null;
  if (order.includes(ownKey)) return null;
  const at = order.indexOf(ACCOUNT_FOOTER_KEY);
  if (at === -1) return [ACCOUNT_FOOTER_KEY, ownKey, ...order];
  return [...order.slice(0, at + 1), ownKey, ...order.slice(at + 1)];
}
