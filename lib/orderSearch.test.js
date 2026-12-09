import { describe, it, expect } from 'vitest';
import {
  SEARCH_FIELDS,
  MAX_TERM_LENGTH,
  sanitizeSearchTerm,
  buildOrderSearchOrFilter,
} from './orderSearch.js';

describe('orderSearch', () => {
  describe('SEARCH_FIELDS', () => {
    it('includes the partner-relevant searchable columns', () => {
      expect(SEARCH_FIELDS).toContain('order_number');
      expect(SEARCH_FIELDS).toContain('customer_name');
      expect(SEARCH_FIELDS).toContain('customer_phone');
      expect(SEARCH_FIELDS).toContain('hostel_name');
      expect(SEARCH_FIELDS).toContain('room_number');
      expect(SEARCH_FIELDS).toContain('delivery_block');
      expect(SEARCH_FIELDS).toContain('vendor_name');
    });
  });

  describe('sanitizeSearchTerm', () => {
    it('returns empty string for null / undefined', () => {
      expect(sanitizeSearchTerm(null)).toBe('');
      expect(sanitizeSearchTerm(undefined)).toBe('');
    });

    it('trims and collapses internal whitespace', () => {
      expect(sanitizeSearchTerm('   Rahul   Kumar  ')).toBe('Rahul Kumar');
    });

    it('strips PostgREST filter syntax characters', () => {
      // comma, parentheses, dot, colon must not survive
      expect(sanitizeSearchTerm('A,B(C).D:E')).toBe('A B C D E');
    });

    it('strips ilike wildcards so a user cannot inject their own', () => {
      expect(sanitizeSearchTerm('a*b%c')).toBe('a b c');
    });

    it('strips quotes and backslashes', () => {
      expect(sanitizeSearchTerm('a"b\\c\'d')).toBe('a b c d');
    });

    it('caps the term at MAX_TERM_LENGTH', () => {
      const long = 'x'.repeat(MAX_TERM_LENGTH + 25);
      expect(sanitizeSearchTerm(long)).toHaveLength(MAX_TERM_LENGTH);
    });

    it('returns empty string when only syntax characters are given', () => {
      expect(sanitizeSearchTerm(',,,()')).toBe('');
    });

    it('preserves hyphens (room numbers like A-204)', () => {
      expect(sanitizeSearchTerm('A-204')).toBe('A-204');
    });
  });

  describe('buildOrderSearchOrFilter', () => {
    it('returns null for an empty term', () => {
      expect(buildOrderSearchOrFilter('')).toBeNull();
      expect(buildOrderSearchOrFilter(null)).toBeNull();
    });

    it('builds an ilike clause for every searchable field', () => {
      const filter = buildOrderSearchOrFilter('rahul');
      for (const field of SEARCH_FIELDS) {
        expect(filter).toContain(`${field}.ilike.*rahul*`);
      }
    });

    it('joins field clauses with commas (PostgREST OR syntax)', () => {
      const filter = buildOrderSearchOrFilter('x');
      expect(filter.split(',').length).toBe(SEARCH_FIELDS.length);
    });

    it('appends a restaurant_id IN clause when restaurant ids are supplied', () => {
      const filter = buildOrderSearchOrFilter('pizza', ['r1', 'r2']);
      expect(filter).toContain('restaurant_id.in.(r1,r2)');
    });

    it('ignores falsy restaurant ids', () => {
      const filter = buildOrderSearchOrFilter('x', [null, undefined, '']);
      expect(filter).not.toContain('restaurant_id.in');
    });

    it('does not add a restaurant_id clause when no ids are supplied', () => {
      const filter = buildOrderSearchOrFilter('x');
      expect(filter).not.toContain('restaurant_id.in');
    });
  });
});
