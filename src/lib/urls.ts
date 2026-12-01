const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

export const DEFAULT_GLYPH_TOOL_URL = 'https://glyph.nms-agt.com/';

export function buildGlyphToolUrl(
  galaxy: string,
  portalCode: string,
  baseUrl: string = DEFAULT_GLYPH_TOOL_URL,
): string {
  const url = new URL(baseUrl);
  url.searchParams.set('embed', 'false');
  url.searchParams.set('galaxy', galaxy);
  url.searchParams.set('glyphs', portalCode);
  return url.href;
}

export function safeExternalUrl(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed, window.location.origin);
    if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function markdownUrlTransform(value: string): string {
  return safeExternalUrl(value) ?? '';
}

export function withEventId(value: string, eventId: string | null): string {
  const url = new URL(value);
  if (eventId === null) {
    url.searchParams.delete('event_id');
  } else {
    url.searchParams.set('event_id', eventId);
  }
  return url.href;
}

/** The member pages a deep link can open (`?page=`, FE-4, spec MEM-8). */
export const MEMBER_PAGES = ['login', 'submissions', 'moderation'] as const;
export type MemberPage = (typeof MEMBER_PAGES)[number];

/** The member page a URL asks for, or null for none or an unknown one. */
export function memberPageOf(value: string): MemberPage | null {
  const page = new URL(value).searchParams.get('page');
  return (MEMBER_PAGES as readonly string[]).includes(page ?? '') ? page as MemberPage : null;
}

/** The URL with `?page=` set to a member page, or removed. */
export function withMemberPage(value: string, page: MemberPage | null): string {
  const url = new URL(value);
  if (page === null) url.searchParams.delete('page');
  else url.searchParams.set('page', page);
  return url.href;
}
