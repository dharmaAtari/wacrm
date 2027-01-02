import { describe, expect, it } from 'vitest';

import { shownTemplateCategory, templateSendCategory } from './template-send-category';
import type { MessageTemplate } from '@/types';

const row = (over: Partial<MessageTemplate>): MessageTemplate =>
  ({ id: 'tpl-1', name: 'order_update', category: 'Utility', ...over }) as MessageTemplate;

describe('templateSendCategory', () => {
  const confirmed = (over: Partial<MessageTemplate> = {}) =>
    row({ meta_template_id: 'meta-1', language: 'en', ...over });

  it('is the row category when Meta knows the row and the language is the one sent', () => {
    expect(templateSendCategory(confirmed(), 'en')).toBe('Utility');
  });

  it.each(['en_GB', 'en_US', 'EN'])(
    'is Marketing when %s is sent with only an en row',
    (language) => {
      expect(templateSendCategory(confirmed(), language)).toBe('Marketing');
    }
  );

  // A failed submission keeps the category the browser asked for.
  it('is Marketing for a row Meta never accepted', () => {
    expect(
      templateSendCategory(confirmed({ meta_template_id: undefined }), 'en')
    ).toBe('Marketing');
  });

  it('is Marketing for a row without a category', () => {
    expect(
      templateSendCategory(
        confirmed({ category: null as unknown as MessageTemplate['category'] }),
        'en'
      )
    ).toBe('Marketing');
  });

  it('is unknown when there is no row', () => {
    expect(templateSendCategory(null, 'en')).toBeNull();
  });
});

describe('shownTemplateCategory', () => {
  const synced = (over: Partial<MessageTemplate> = {}) =>
    row({ meta_template_id: 'meta-1', waba_id: 'waba-1', status: 'APPROVED', ...over });

  it('shows the confirmed category as it is', () => {
    expect(shownTemplateCategory(synced(), 'waba-1')).toEqual({
      category: 'Utility',
      unconfirmed: false,
    });
    expect(shownTemplateCategory(synced({ category: 'Marketing' }), 'waba-1').unconfirmed).toBe(false);
  });

  it.each<[string, Partial<MessageTemplate>, string | null]>([
    ['has not been synced since', { waba_id: null }, 'waba-1'],
    ['belongs to another account', {}, 'waba-2'],
    ['has no account to compare with', {}, null],
    ['is Marketing and under review', { category: 'Marketing', status: 'PENDING' }, 'waba-1'],
  ])('shows Marketing, unconfirmed, when the row %s', (_name, over, wabaId) => {
    expect(shownTemplateCategory(synced(over), wabaId)).toEqual({
      category: 'Marketing',
      unconfirmed: true,
    });
  });

  it('leaves a template Meta does not have as it is', () => {
    expect(shownTemplateCategory(row({ status: 'DRAFT' }), 'waba-1')).toEqual({
      category: 'Utility',
      unconfirmed: false,
    });
  });
});
