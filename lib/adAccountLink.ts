// Where to send someone who wants to look at a client's Meta ad account.
//
// The link entered on the client (Edit Client → "Ad account URL") wins; failing that,
// Ads Manager for the Meta ad account ID that's connected for spend. Null when neither
// gives something usable.
//
// The stored URL is typed in by hand, so only ordinary web addresses are passed on: a
// `javascript:` or `data:` value would run in this site's origin when clicked, and one
// pasted without its `https://` would otherwise be treated as a path on this site.
// (Pure, so client components can use it too.)

type AdAccountSource = { ad_account_url?: string | null; meta_ad_account_id?: string | null };

function webAddress(raw: string | null | undefined): string | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  // Has a scheme already? Only http(s) is acceptable. (No scheme at all → assume https.)
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/]*:\d+(\/|$)/.test(text);
  try {
    const u = new URL(hasScheme ? text : `https://${text}`);
    // The parsed form is what gets passed on, so what's emitted is exactly what was checked.
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

export function adAccountLink(client: AdAccountSource | null | undefined): string | null {
  const stored = webAddress(client?.ad_account_url);
  if (stored) return stored;

  // "act_123", "123", " ACT_123 " and "123-456-789" all mean the same account (see
  // normalizeAdAccountId in lib/meta.ts); Meta ad account IDs are 5–20 digits.
  const digits = (client?.meta_ad_account_id ?? '').replace(/^\s*act[_\s-]*/i, '').replace(/\D/g, '');
  if (digits.length < 5 || digits.length > 20) return null;
  return `https://www.facebook.com/adsmanager/manage/campaigns?act=${digits}`;
}
