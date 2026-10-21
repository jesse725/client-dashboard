import { describe, expect, it } from 'vitest';
import { adAccountLink } from '@/lib/adAccountLink';

const ADS_MANAGER = (digits: string) => `https://www.facebook.com/adsmanager/manage/campaigns?act=${digits}`;

describe('adAccountLink', () => {
  it('uses the link entered on the client when there is one', () => {
    const url = 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=123456789&business_id=42';
    expect(adAccountLink({ ad_account_url: url, meta_ad_account_id: 'act_999999999' })).toBe(url);
  });

  it('trims the entered link', () => {
    expect(adAccountLink({ ad_account_url: '  https://business.facebook.com/x?y=1  \n' })).toBe('https://business.facebook.com/x?y=1');
  });

  it('assumes https when the link was pasted without it, instead of treating it as a path on this site', () => {
    expect(adAccountLink({ ad_account_url: 'adsmanager.facebook.com/adsmanager/manage?act=123456' })).toBe('https://adsmanager.facebook.com/adsmanager/manage?act=123456');
    expect(adAccountLink({ ad_account_url: 'adsmanager.facebook.com:443/x' })).toBe('https://adsmanager.facebook.com/x');
  });

  it('falls back to Ads Manager for the connected Meta ad account, however the ID was typed', () => {
    for (const id of ['act_123456789', '123456789', ' ACT_123456789 ', '123-456-789', 'act-123456789']) {
      expect(adAccountLink({ ad_account_url: null, meta_ad_account_id: id })).toBe(ADS_MANAGER('123456789'));
    }
  });

  it('falls back when the entered link is blank', () => {
    expect(adAccountLink({ ad_account_url: '   ', meta_ad_account_id: 'act_123456789' })).toBe(ADS_MANAGER('123456789'));
  });

  it('never passes on a link that would run script or open a file', () => {
    for (const bad of [
      'javascript:alert(1)', 'JavaScript:alert(1)', '  javascript:alert(document.cookie)', 'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)', 'file:///etc/passwd', 'ftp://example.com/x', '\u0001javascript:alert(1)', 'java\tscript:alert(1)',
    ]) {
      expect(adAccountLink({ ad_account_url: bad }), bad).toBeNull();
      // …and a bad entered link does not hide a good Meta account behind it
      expect(adAccountLink({ ad_account_url: bad, meta_ad_account_id: 'act_123456789' }), bad).toBe(ADS_MANAGER('123456789'));
    }
  });

  it('gives nothing when there is nothing usable', () => {
    expect(adAccountLink(null)).toBeNull();
    expect(adAccountLink(undefined)).toBeNull();
    expect(adAccountLink({})).toBeNull();
    expect(adAccountLink({ ad_account_url: '', meta_ad_account_id: '' })).toBeNull();
    expect(adAccountLink({ meta_ad_account_id: 'not-an-id' })).toBeNull();
    expect(adAccountLink({ meta_ad_account_id: 'act_1234' })).toBeNull(); //                  too short to be an ad account
    expect(adAccountLink({ meta_ad_account_id: `act_${'1'.repeat(21)}` })).toBeNull(); //      too long
  });
});
