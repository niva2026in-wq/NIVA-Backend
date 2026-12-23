import { describe, it, expect } from 'vitest';
import { classifyFcmSend, dedupeTokenRows, summarizeResults } from './notificationDelivery.js';

describe('lib/notificationDelivery', () => {
  describe('classifyFcmSend', () => {
    it('treats a 2xx response as success', () => {
      expect(classifyFcmSend({ httpStatus: 200 })).toMatchObject({ success: true, deactivate: false });
    });

    it('deactivates ONLY on confirmed unregistered tokens', () => {
      expect(classifyFcmSend({ httpStatus: 404, status: 'UNREGISTERED' }))
        .toMatchObject({ success: false, deactivate: true, category: 'unregistered' });
      expect(classifyFcmSend({ httpStatus: 400, errorCode: 'UNREGISTERED' }))
        .toMatchObject({ deactivate: true, category: 'unregistered' });
      expect(classifyFcmSend({ httpStatus: 404, status: 'NOT_FOUND' }))
        .toMatchObject({ deactivate: true });
    });

    it('does NOT deactivate on INVALID_ARGUMENT (could be payload, not token)', () => {
      const r = classifyFcmSend({ httpStatus: 400, status: 'INVALID_ARGUMENT' });
      expect(r).toMatchObject({ success: false, deactivate: false, retryable: false, category: 'invalid_argument' });
    });

    it('marks transient conditions retryable without deactivating', () => {
      expect(classifyFcmSend({ httpStatus: 503, status: 'UNAVAILABLE' }))
        .toMatchObject({ retryable: true, deactivate: false, category: 'retryable' });
      expect(classifyFcmSend({ httpStatus: 500, status: 'INTERNAL' }))
        .toMatchObject({ retryable: true, deactivate: false });
      expect(classifyFcmSend({ httpStatus: 429, errorCode: 'MESSAGE_RATE_EXCEEDED' }))
        .toMatchObject({ retryable: true, deactivate: false });
      expect(classifyFcmSend({ httpStatus: 429 }))
        .toMatchObject({ retryable: true, deactivate: false });
    });

    it('flags auth/credential/sender-mismatch as config errors, never deactivating', () => {
      expect(classifyFcmSend({ httpStatus: 401, status: 'UNAUTHENTICATED' }))
        .toMatchObject({ success: false, deactivate: false, retryable: false, category: 'auth' });
      expect(classifyFcmSend({ httpStatus: 403, errorCode: 'SENDER_ID_MISMATCH' }))
        .toMatchObject({ deactivate: false, category: 'auth' });
      expect(classifyFcmSend({ httpStatus: 403, errorCode: 'THIRD_PARTY_AUTH_ERROR' }))
        .toMatchObject({ category: 'auth' });
    });

    it('treats a network failure as retryable, never deactivating', () => {
      expect(classifyFcmSend({ networkError: true }))
        .toMatchObject({ success: false, retryable: true, deactivate: false, category: 'network' });
    });

    it('fails safe (no deactivation) on unknown errors', () => {
      expect(classifyFcmSend({ httpStatus: 418, status: 'WEIRD' }))
        .toMatchObject({ success: false, deactivate: false, retryable: false, category: 'unknown' });
    });
  });

  describe('dedupeTokenRows', () => {
    it('removes duplicate tokens and counts devices + customers-with-devices', () => {
      const rows = [
        { customer_id: 'a', push_token: 't1' },
        { customer_id: 'a', push_token: 't1' }, // exact dup
        { customer_id: 'a', push_token: 't2' }, // same customer, 2nd device
        { customer_id: 'b', push_token: 't3' },
        { customer_id: 'c', push_token: null },  // ignored
      ];
      const out = dedupeTokenRows(rows);
      expect(out.deviceCount).toBe(3);
      expect(out.tokens.sort()).toEqual(['t1', 't2', 't3']);
      expect(out.customersWithDevices).toBe(2); // a and b
    });

    it('handles empty / nullish input', () => {
      expect(dedupeTokenRows([])).toMatchObject({ deviceCount: 0, customersWithDevices: 0 });
      expect(dedupeTokenRows(null)).toMatchObject({ deviceCount: 0, customersWithDevices: 0 });
    });
  });

  describe('summarizeResults', () => {
    it('aggregates success, failure, invalid-removed and retryable counts', () => {
      const results = [
        { success: true },
        { success: false, deactivate: true,  retryable: false, category: 'unregistered' },
        { success: false, deactivate: false, retryable: true,  category: 'retryable' },
        { success: false, deactivate: false, retryable: false, category: 'auth' },
        { success: false, deactivate: false, retryable: false, category: 'invalid_argument' },
      ];
      expect(summarizeResults(results)).toEqual({
        successCount: 1,
        failureCount: 4,
        invalidRemoved: 1,
        retryableFailures: 1,
        authFailures: 1,
      });
    });

    it('handles empty input', () => {
      expect(summarizeResults([])).toEqual({
        successCount: 0, failureCount: 0, invalidRemoved: 0, retryableFailures: 0, authFailures: 0,
      });
    });
  });
});
