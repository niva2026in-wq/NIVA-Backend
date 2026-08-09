/**
 * Image Upload Router — Cloudflare R2
 *
 * Mounted at /api/upload
 *
 * Endpoints:
 *   POST /generate-url   — Generate a presigned PUT URL for direct browser→R2 upload
 *   DELETE /delete-object — Delete an object from R2 by file key
 *
 * Security:
 *   - All endpoints require admin role (authenticateToken + requireRole('admin'))
 *   - R2 credentials are NEVER exposed to the browser
 *   - Image data NEVER passes through Express (uploads go direct browser→R2)
 *
 * Folder structure in R2:
 *   restaurants/   — restaurant cover images
 *   menus/         — menu item images
 *   banners/       — banner images
 */

const express = require('express');
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const crypto = require('crypto');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();

// Valid upload folders — enforced server-side to prevent arbitrary paths
const VALID_FOLDERS = ['restaurants', 'menus', 'banners', 'badges'];

// Presigned URL expiry: 5 minutes
const PRESIGNED_URL_EXPIRY_SECONDS = 300;

/**
 * Build an S3Client configured for Cloudflare R2.
 * Called per-request so env vars are always fresh (no stale module-level client).
 */
function getR2Client() {
  const endpoint = process.env.R2_ENDPOINT;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error('R2 credentials not configured. Set R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY in .env');
  }

  return new S3Client({
    region: 'auto',
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });
}

// All routes require admin authentication
router.use(authenticateToken, requireRole('admin'));

// ─── POST /generate-url ───────────────────────────────────────────────────────

/**
 * POST /generate-url
 * Generates a presigned PUT URL for a direct browser-to-R2 upload.
 *
 * Body:
 *   folder  {string} — one of: restaurants | menus | banners
 *
 * Returns:
 *   { uploadUrl, fileKey, publicUrl }
 *
 *   uploadUrl  — Presigned PUT URL (expires in 5 minutes)
 *   fileKey    — The R2 object key (e.g. "menus/uuid.webp")
 *   publicUrl  — The public CDN URL to store in Supabase after successful upload
 */
router.post('/generate-url', async (req, res) => {
  try {
    const { folder } = req.body;

    // Validate folder
    if (!folder || !VALID_FOLDERS.includes(folder)) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: `folder must be one of: ${VALID_FOLDERS.join(', ')}`,
      });
    }

    const bucket = process.env.R2_BUCKET_NAME;
    const publicBaseUrl = process.env.R2_PUBLIC_URL;

    if (!bucket) {
      console.error('[Upload] R2_BUCKET_NAME not configured');
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Storage not configured — R2_BUCKET_NAME missing',
      });
    }

    // Derive public base URL from R2_PUBLIC_URL if set, otherwise build from endpoint + bucket
    let resolvedPublicBase = publicBaseUrl;
    if (!resolvedPublicBase) {
      const endpoint = process.env.R2_ENDPOINT;
      if (endpoint) {
        // Build public URL as: https://<bucket>.<account_id>.r2.cloudflarestorage.com
        // by inserting bucket before the account_id portion
        try {
          const endpointUrl = new URL(endpoint);
          resolvedPublicBase = `${endpointUrl.protocol}//${bucket}.${endpointUrl.host}`;
        } catch {
          console.error('[Upload] Could not derive public URL from R2_ENDPOINT');
        }
      }
    }

    if (!resolvedPublicBase) {
      console.error('[Upload] R2_PUBLIC_URL not configured and could not be derived');
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Storage public URL not configured — set R2_PUBLIC_URL in .env',
      });
    }

    // Generate UUID-based filename — always .webp (browser compresses to webp before upload)
    const uuid = crypto.randomUUID();
    const fileKey = `${folder}/${uuid}.webp`;

    // Build presigned PUT command
    const client = getR2Client();
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: fileKey,
      ContentType: 'image/webp',
    });

    const uploadUrl = await getSignedUrl(client, command, {
      expiresIn: PRESIGNED_URL_EXPIRY_SECONDS,
    });

    // Strip trailing slash from public base URL
    const base = resolvedPublicBase.replace(/\/$/, '');
    const publicUrl = `${base}/${fileKey}`;

    console.log(`[Upload] Generated presigned URL for ${fileKey}`);

    return res.status(200).json({
      success: true,
      uploadUrl,
      fileKey,
      publicUrl,
    });
  } catch (err) {
    console.error('[Upload] POST /generate-url error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to generate upload URL',
    });
  }
});

// ─── DELETE /delete-object ────────────────────────────────────────────────────

/**
 * DELETE /delete-object
 * Deletes an object from R2 by its file key.
 * Gracefully skips if the key is missing/empty (R2 returns 204 for non-existent keys).
 *
 * Body:
 *   fileKey  {string} — The R2 object key (e.g. "menus/uuid.webp")
 *             OR
 *   publicUrl {string} — The full public CDN URL (key is extracted automatically)
 *
 * Returns:
 *   { success: true, message }
 */
router.delete('/delete-object', async (req, res) => {
  try {
    let { fileKey, publicUrl } = req.body;

    // If fileKey not provided directly, extract from publicUrl
    if (!fileKey && publicUrl) {
      fileKey = extractKeyFromUrl(publicUrl);
    }

    // Nothing to delete — gracefully skip
    if (!fileKey || !fileKey.trim()) {
      return res.status(200).json({
        success: true,
        message: 'No file key provided — skipped',
      });
    }

    fileKey = fileKey.trim();

    // Validate key starts with a known folder to prevent arbitrary deletion
    const isValidKey = VALID_FOLDERS.some(f => fileKey.startsWith(`${f}/`));
    if (!isValidKey) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'Invalid file key — must be under a known folder',
      });
    }

    const bucket = process.env.R2_BUCKET_NAME;
    if (!bucket) {
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Storage not configured',
      });
    }

    const client = getR2Client();
    const command = new DeleteObjectCommand({
      Bucket: bucket,
      Key: fileKey,
    });

    await client.send(command);

    console.log(`[Upload] Deleted R2 object: ${fileKey}`);

    return res.status(200).json({
      success: true,
      message: `Deleted ${fileKey}`,
    });
  } catch (err) {
    // Log but don't crash — deletion failures are non-fatal (orphaned images are acceptable over broken UX)
    console.error('[Upload] DELETE /delete-object error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to delete image from storage',
    });
  }
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Extract R2 object key from a full public CDN URL.
 * e.g. "https://cdn.example.com/menus/uuid.webp" → "menus/uuid.webp"
 */
function extractKeyFromUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    // pathname starts with '/', remove it
    return parsed.pathname.replace(/^\//, '');
  } catch {
    return null;
  }
}

module.exports = router;
