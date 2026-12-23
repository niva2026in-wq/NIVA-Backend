import { describe, it, expect } from 'vitest';
import { normalizePhone, phoneQueryVariants, pickPhoneConflict } from './phone.js';

describe('lib/phone', () => {
  describe('normalizePhone', () => {
    it('returns the bare 10-digit form for a plain number', () => {
      expect(normalizePhone('9876543210')).toBe('9876543210');
    });

    it('strips +91, leading 0, spaces and dashes to the same canonical form', () => {
      expect(normalizePhone('+91 98765 43210')).toBe('9876543210');
      expect(normalizePhone('+919876543210')).toBe('9876543210');
      expect(normalizePhone('09876543210')).toBe('9876543210');
      expect(normalizePhone('98765-43210')).toBe('9876543210');
      expect(normalizePhone('919876543210')).toBe('9876543210');
    });

    it('returns empty string for nullish or non-numeric input', () => {
      expect(normalizePhone(null)).toBe('');
      expect(normalizePhone(undefined)).toBe('');
      expect(normalizePhone('')).toBe('');
      expect(normalizePhone('   ')).toBe('');
      expect(normalizePhone('abc')).toBe('');
    });

    it('keeps short legacy values as their stripped digits so comparisons still line up', () => {
      expect(normalizePhone('12345')).toBe('12345');
    });
  });

  describe('phoneQueryVariants', () => {
    it('produces a de-duplicated set of stored representations', () => {
      const v = phoneQueryVariants('9876543210');
      expect(v).toContain('9876543210');
      expect(v).toContain('+919876543210');
      expect(v).toContain('919876543210');
      expect(v).toContain('09876543210');
      // de-duplicated (raw equals the canonical here)
      expect(new Set(v).size).toBe(v.length);
    });

    it('returns an empty array when no number can be extracted', () => {
      expect(phoneQueryVariants('')).toEqual([]);
      expect(phoneQueryVariants(null)).toEqual([]);
    });
  });

  describe('pickPhoneConflict', () => {
    const self = { selfId: 'me', selfEmail: 'me@niva.site' };

    it('reports a genuinely different account that owns the number', () => {
      const rows = [{ id: 'other', email: 'stranger@niva.site', phone: '9876543210' }];
      expect(pickPhoneConflict(rows, { phone: '9876543210', ...self }))
        .toEqual({ id: 'other', email: 'stranger@niva.site' });
    });

    it('does NOT block the caller\'s own row', () => {
      const rows = [{ id: 'me', email: 'me@niva.site', phone: '9876543210' }];
      expect(pickPhoneConflict(rows, { phone: '9876543210', ...self })).toBeNull();
    });

    it('does NOT block a duplicate/legacy row owned by the SAME verified person (the reported bug)', () => {
      // Same human, two customers rows under different uids (OAuth re-login).
      const rows = [{ id: 'old-uid', email: 'ME@niva.site', phone: '+91 98765 43210' }];
      expect(pickPhoneConflict(rows, { phone: '9876543210', ...self })).toBeNull();
    });

    it('detects the conflict across different stored formats', () => {
      const rows = [{ id: 'other', email: 'stranger@niva.site', phone: '+919876543210' }];
      expect(pickPhoneConflict(rows, { phone: '09876543210', ...self }))
        .toEqual({ id: 'other', email: 'stranger@niva.site' });
    });

    it('ignores rows whose normalised phone does not actually match', () => {
      const rows = [{ id: 'other', email: 'stranger@niva.site', phone: '9999999999' }];
      expect(pickPhoneConflict(rows, { phone: '9876543210', ...self })).toBeNull();
    });

    it('treats a different account with an unknown (null) email as a real conflict', () => {
      const rows = [{ id: 'other', email: null, phone: '9876543210' }];
      expect(pickPhoneConflict(rows, { phone: '9876543210', ...self }))
        .toEqual({ id: 'other', email: null });
    });

    it('returns null for no rows, empty rows, or an unextractable number', () => {
      expect(pickPhoneConflict([], { phone: '9876543210', ...self })).toBeNull();
      expect(pickPhoneConflict(null, { phone: '9876543210', ...self })).toBeNull();
      expect(pickPhoneConflict([{ id: 'x', email: 'x@x.com', phone: '9876543210' }], { phone: '', ...self })).toBeNull();
    });

    it('picks the first genuine conflict when the caller also has a self/duplicate row present', () => {
      const rows = [
        { id: 'me', email: 'me@niva.site', phone: '9876543210' },        // own row — skipped
        { id: 'dupe', email: 'me@niva.site', phone: '9876543210' },      // same person — skipped
        { id: 'other', email: 'stranger@niva.site', phone: '9876543210' }, // real conflict
      ];
      expect(pickPhoneConflict(rows, { phone: '9876543210', ...self }))
        .toEqual({ id: 'other', email: 'stranger@niva.site' });
    });
  });
});
