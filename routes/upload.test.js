/**
 * Unit tests for the upload route's least-privilege folder restriction and
 * content-type → extension mapping, added when restaurant_owner access was
 * introduced alongside admin access.
 *
 * Does not require real R2/AWS credentials — exercises only the pure rule
 * logic exported via module.exports._test.
 */
import { describe, it, expect, vi } from 'vitest';
import upload from './upload.js';

const { restrictRestaurantOwnerFolder, CONTENT_TYPE_EXTENSIONS, RESTAURANT_OWNER_FOLDERS, VALID_FOLDERS } = upload._test;

function makeRes() {
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  return res;
}

describe('restrictRestaurantOwnerFolder', () => {
  it('lets an admin through regardless of folder', () => {
    const req = { userRole: 'admin', body: { folder: 'restaurants' } };
    const res = makeRes();
    const next = vi.fn();
    restrictRestaurantOwnerFolder(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBeNull();
  });

  it('blocks a restaurant_owner requesting a non-menus folder', () => {
    const req = { userRole: 'restaurant_owner', body: { folder: 'restaurants' } };
    const res = makeRes();
    const next = vi.fn();
    restrictRestaurantOwnerFolder(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('blocks a restaurant_owner requesting the banners folder', () => {
    const req = { userRole: 'restaurant_owner', body: { folder: 'banners' } };
    const res = makeRes();
    const next = vi.fn();
    restrictRestaurantOwnerFolder(req, res, next);
    expect(res.statusCode).toBe(403);
  });

  it('allows a restaurant_owner requesting the menus folder', () => {
    const req = { userRole: 'restaurant_owner', body: { folder: 'menus' } };
    const res = makeRes();
    const next = vi.fn();
    restrictRestaurantOwnerFolder(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(res.statusCode).toBeNull();
  });

  it('blocks a restaurant_owner with a missing/empty folder', () => {
    const req = { userRole: 'restaurant_owner', body: {} };
    const res = makeRes();
    const next = vi.fn();
    restrictRestaurantOwnerFolder(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
  });

  it('matches the documented RESTAURANT_OWNER_FOLDERS set', () => {
    // Restaurant owners may upload their own menu photos AND their logo
    // (restaurants.badge_url). They must NOT be able to write to admin-only
    // folders (restaurants/banners/badges/category-images).
    expect(RESTAURANT_OWNER_FOLDERS).toEqual(['menus', 'logos']);
    expect(VALID_FOLDERS).toContain('menus');
    expect(RESTAURANT_OWNER_FOLDERS).not.toContain('banners');
    expect(RESTAURANT_OWNER_FOLDERS).not.toContain('category-images');
  });
});

describe('CONTENT_TYPE_EXTENSIONS', () => {
  it('maps the three accepted image types to safe extensions', () => {
    expect(CONTENT_TYPE_EXTENSIONS['image/webp']).toBe('webp');
    expect(CONTENT_TYPE_EXTENSIONS['image/jpeg']).toBe('jpg');
    expect(CONTENT_TYPE_EXTENSIONS['image/png']).toBe('png');
  });

  it('has no mapping for an unsupported/unexpected content type', () => {
    expect(CONTENT_TYPE_EXTENSIONS['image/gif']).toBeUndefined();
    expect(CONTENT_TYPE_EXTENSIONS['text/html']).toBeUndefined();
  });
});
