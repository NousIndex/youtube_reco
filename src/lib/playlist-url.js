/**
 * Extract a playlist id from whatever the user pastes.
 *
 * Accepts full watch URLs with a list param, /playlist?list=..., and bare ids.
 */
export function parsePlaylistId(input) {
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (!s) return null;

  if (!s.includes("/") && !s.includes("?") && /^[A-Za-z0-9_-]{12,}$/.test(s)) return s;

  try {
    const url = new URL(s.startsWith("http") ? s : `https://${s}`);
    const list = url.searchParams.get("list");
    if (list && /^[A-Za-z0-9_-]{12,}$/.test(list)) return list;
  } catch {
    return null;
  }
  return null;
}
