/**
 * Admin Restaurant Management Router
 *
 * Mounted at /api/admin/restaurants
 * Provides endpoints for admins to create restaurants, update settings,
 * and reset owner passwords.
 *
 * All endpoints require `admin` role (enforced at router level).
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const { getSupabase } = require('../lib/supabase');
const { authenticateToken, requireRole } = require('../middleware/auth');

const router = express.Router();

// All routes in this router require admin authentication
router.use(authenticateToken, requireRole('admin'));

// ─── POST / — Create a new restaurant ────────────────────────────────────────

/**
 * POST /
 * Requires admin role (enforced by router-level middleware).
 * Accepts: name, cuisine, location, owner_phone, owner_password, is_active, restaurant_available
 * Hashes password with bcrypt (cost ≥ 10) before storing.
 * Validates owner_phone uniqueness; returns HTTP 409 if already assigned.
 * Never persists plaintext password.
 *
 * Validates: Requirements 2.2, 2.5, 2.7, 12.1, 12.2
 */
router.post('/', async (req, res) => {
  try {
    const { name, cuisine, location, owner_phone, owner_password, owner_email, is_active, restaurant_available, image_url, badge_url, rating, rating_count, delivery_time_min, delivery_time_max } = req.body;

    // Basic validation
    if (!name) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'Restaurant name is required'
      });
    }

    const supabase = getSupabase();

    // Validate owner_phone uniqueness if provided
    if (owner_phone) {
      const { data: existing, error: phoneCheckError } = await supabase
        .from('restaurants')
        .select('id')
        .eq('owner_phone', owner_phone);

      if (phoneCheckError) {
        console.error('[AdminRestaurants] POST / phone check error:', phoneCheckError.message);
        return res.status(500).json({
          success: false,
          error: 'Internal Server Error',
          message: 'Failed to validate phone number'
        });
      }

      if (existing && existing.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'Conflict',
          message: 'Phone number already assigned to another restaurant'
        });
      }
    }

    // Hash password with bcrypt if provided (cost factor ≥ 10)
    let owner_password_hash = null;
    if (owner_password) {
      owner_password_hash = await bcrypt.hash(owner_password, 10);
    }

    // Build insert object
    const insertObj = {
      name,
      cuisine: cuisine || null,
      location: location || null,
      owner_phone: owner_phone || null,
      owner_email: owner_email ? owner_email.trim().toLowerCase() : null,
      owner_password_hash,
      is_active: is_active !== undefined ? is_active : true,
      restaurant_available: restaurant_available !== undefined ? restaurant_available : true,
      image_url: image_url || null,
      badge_url: badge_url || null,
      rating: rating !== undefined && rating !== null && rating !== '' ? parseFloat(rating) : null,
      rating_count: rating_count !== undefined && rating_count !== null && rating_count !== '' ? parseInt(rating_count, 10) : null,
      delivery_time_min: delivery_time_min !== undefined && delivery_time_min !== null && delivery_time_min !== '' ? parseInt(delivery_time_min, 10) : null,
      delivery_time_max: delivery_time_max !== undefined && delivery_time_max !== null && delivery_time_max !== '' ? parseInt(delivery_time_max, 10) : null,
    };

    const { data: restaurant, error: insertError } = await supabase
      .from('restaurants')
      .insert([insertObj])
      .select('id, name, cuisine, location, owner_phone, is_active, restaurant_available, image_url, badge_url, rating, rating_count, delivery_time_min, delivery_time_max')
      .single();

    if (insertError) {
      console.error('[AdminRestaurants] POST / insert error:', insertError.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to create restaurant'
      });
    }

    // Create Supabase Auth user if phone + password were provided
    // This is required so the restaurant owner can sign in via the portal
    if (owner_phone && owner_password) {
      const syntheticEmail = `${owner_phone}@restaurant.niva.in`;
      try {
        const { data: authData, error: authError } = await supabase.auth.admin.createUser({
          email: syntheticEmail,
          password: owner_password,
          email_confirm: true,
          user_metadata: {
            name: restaurant.name,
            phone: owner_phone,
            role: 'restaurant_owner',
            restaurantId: restaurant.id,
          },
          app_metadata: {
            role: 'restaurant_owner',
            restaurantId: restaurant.id,
          },
        });

        if (authError) {
          // If user already exists, update them instead
          if (authError.message && authError.message.includes('already been registered')) {
            const { data: { users } } = await supabase.auth.admin.listUsers();
            const existing = users?.find(u => u.email === syntheticEmail);
            if (existing) {
              await supabase.auth.admin.updateUserById(existing.id, {
                password: owner_password,
                app_metadata: { role: 'restaurant_owner', restaurantId: restaurant.id },
                user_metadata: { name: restaurant.name, phone: owner_phone, role: 'restaurant_owner', restaurantId: restaurant.id },
              });
            }
          } else {
            console.error('[AdminRestaurants] POST / Supabase Auth create warning:', authError.message);
          }
        } else if (authData?.user) {
          // Store the supabase_id on the restaurant row (best-effort)
          await supabase.from('restaurants').update({ supabase_id: authData.user.id }).eq('id', restaurant.id);
        }
      } catch (authErr) {
        // Auth creation failure is non-fatal for the admin — restaurant row is already saved
        console.error('[AdminRestaurants] POST / Supabase Auth sync warning:', authErr.message);
      }
    }

    return res.status(201).json({
      success: true,
      restaurant
    });
  } catch (err) {
    console.error('[AdminRestaurants] POST / unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to create restaurant'
    });
  }
});

// ─── PUT /:id — Update restaurant fields ─────────────────────────────────────

/**
 * PUT /:id
 * Requires admin role (enforced by router-level middleware).
 * Accepts: owner_phone, restaurant_available, is_active
 * Validates owner_phone uniqueness if changed; returns HTTP 409 if already assigned.
 * Updates only the provided (defined) fields.
 *
 * Validates: Requirements 2.3, 2.7, 2.8, 2.9
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { owner_phone, restaurant_available, is_active, image_url, badge_url, rating, rating_count, delivery_time_min, delivery_time_max } = req.body;

    const supabase = getSupabase();

    // If owner_phone is provided, check uniqueness against other restaurants
    if (owner_phone !== undefined && owner_phone !== null) {
      const { data: existing, error: phoneCheckError } = await supabase
        .from('restaurants')
        .select('id')
        .eq('owner_phone', owner_phone)
        .neq('id', id);

      if (phoneCheckError) {
        console.error('[AdminRestaurants] PUT /:id phone check error:', phoneCheckError.message);
        return res.status(500).json({
          success: false,
          error: 'Internal Server Error',
          message: 'Failed to validate phone number'
        });
      }

      if (existing && existing.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'Conflict',
          message: 'Phone number already assigned to another restaurant'
        });
      }
    }

    // Build update object with only defined fields
    const updateObj = {};
    if (owner_phone !== undefined) {
      updateObj.owner_phone = owner_phone;
    }
    if (restaurant_available !== undefined) {
      updateObj.restaurant_available = restaurant_available;
    }
    if (is_active !== undefined) {
      updateObj.is_active = is_active;
    }
    // image_url: allow explicit null (to clear) or a string URL
    if (image_url !== undefined) {
      updateObj.image_url = image_url || null;
    }
    // badge_url: allow explicit null (to clear) or a string URL
    if (badge_url !== undefined) {
      updateObj.badge_url = badge_url || null;
    }
    // rating: allow explicit null (to clear) or a numeric value 0–5
    if (rating !== undefined) {
      updateObj.rating = rating !== null && rating !== '' ? parseFloat(rating) : null;
    }
    // rating_count: allow explicit null (to clear) or an integer
    if (rating_count !== undefined) {
      updateObj.rating_count = rating_count !== null && rating_count !== '' ? parseInt(rating_count, 10) : null;
    }
    // delivery_time_min
    if (delivery_time_min !== undefined) {
      updateObj.delivery_time_min = delivery_time_min !== null && delivery_time_min !== '' ? parseInt(delivery_time_min, 10) : null;
    }
    // delivery_time_max
    if (delivery_time_max !== undefined) {
      updateObj.delivery_time_max = delivery_time_max !== null && delivery_time_max !== '' ? parseInt(delivery_time_max, 10) : null;
    }

    // If no fields to update, return 400
    if (Object.keys(updateObj).length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'No valid fields provided for update'
      });
    }

    // Update the restaurant row
    const { data: restaurant, error: updateError } = await supabase
      .from('restaurants')
      .update(updateObj)
      .eq('id', id)
      .select('id, name, cuisine, location, owner_phone, is_active, restaurant_available, image_url, badge_url, rating, rating_count, delivery_time_min, delivery_time_max')
      .single();

    if (updateError) {
      // Check if it's a "not found" error
      if (updateError.code === 'PGRST116') {
        return res.status(404).json({
          success: false,
          error: 'Not Found',
          message: 'Restaurant not found'
        });
      }
      console.error('[AdminRestaurants] PUT /:id update error:', updateError.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to update restaurant'
      });
    }

    if (!restaurant) {
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: 'Restaurant not found'
      });
    }

    return res.status(200).json({
      success: true,
      restaurant: {
        id: restaurant.id,
        name: restaurant.name,
        cuisine: restaurant.cuisine,
        location: restaurant.location,
        owner_phone: restaurant.owner_phone,
        is_active: restaurant.is_active,
        restaurant_available: restaurant.restaurant_available,
        image_url: restaurant.image_url,
        badge_url: restaurant.badge_url,
        rating: restaurant.rating,
        rating_count: restaurant.rating_count,
        delivery_time_min: restaurant.delivery_time_min,
        delivery_time_max: restaurant.delivery_time_max,
      }
    });
  } catch (err) {
    console.error('[AdminRestaurants] PUT /:id unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to update restaurant'
    });
  }
});

// ─── POST /:id/reset-password — Reset owner password ─────────────────────────

/**
 * POST /:id/reset-password
 * Requires admin role (enforced by router-level middleware).
 * Accepts: new_password
 * Hashes with bcrypt (cost factor ≥ 10) and updates owner_password_hash.
 * Omits password hash from response body.
 * Also updates the corresponding Supabase Auth user's password for sync.
 *
 * Validates: Requirements 2.4, 2.5, 12.1, 12.2
 */
router.post('/:id/reset-password', async (req, res) => {
  try {
    const { id } = req.params;
    const { new_password } = req.body;

    if (!new_password) {
      return res.status(400).json({
        success: false,
        error: 'Bad Request',
        message: 'new_password is required'
      });
    }

    const supabase = getSupabase();

    // Fetch the restaurant to get owner_phone (needed for Supabase Auth sync)
    const { data: restaurant, error: fetchError } = await supabase
      .from('restaurants')
      .select('id, owner_phone')
      .eq('id', id)
      .single();

    if (fetchError || !restaurant) {
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: 'Restaurant not found'
      });
    }

    // Hash new password with bcrypt (cost factor ≥ 10)
    const owner_password_hash = await bcrypt.hash(new_password, 10);

    // Update the password hash in the restaurants table
    const { error: updateError } = await supabase
      .from('restaurants')
      .update({ owner_password_hash })
      .eq('id', id);

    if (updateError) {
      console.error('[AdminRestaurants] POST /:id/reset-password update error:', updateError.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to reset password'
      });
    }

    // Sync with Supabase Auth if owner_phone exists
    // Creates the auth user if they don't exist yet (handles restaurants created before this fix)
    if (restaurant.owner_phone) {
      const syntheticEmail = `${restaurant.owner_phone}@restaurant.niva.in`;
      try {
        const { data: { users }, error: listError } = await supabase.auth.admin.listUsers();
        if (!listError && users) {
          const authUser = users.find(u => u.email === syntheticEmail);
          if (authUser) {
            // User exists — update password (and unban in case they were banned)
            await supabase.auth.admin.updateUserById(authUser.id, {
              password: new_password,
              ban_duration: 'none',
            });
            console.log('[AdminRestaurants] Updated Supabase Auth password for:', syntheticEmail);
          } else {
            // User doesn't exist yet — create them now
            const { data: authData, error: createError } = await supabase.auth.admin.createUser({
              email: syntheticEmail,
              password: new_password,
              email_confirm: true,
              user_metadata: { phone: restaurant.owner_phone, role: 'restaurant_owner', restaurantId: id },
              app_metadata: { role: 'restaurant_owner', restaurantId: id },
            });
            if (createError) {
              console.error('[AdminRestaurants] Supabase Auth create warning on reset:', createError.message);
            } else {
              console.log('[AdminRestaurants] Created Supabase Auth user on reset for:', syntheticEmail);
              // Store supabase_id if not already set
              if (authData?.user) {
                await supabase.from('restaurants').update({ supabase_id: authData.user.id }).eq('id', id);
              }
            }
          }
        }
      } catch (syncErr) {
        // Log but don't fail the request — DB is the canonical credential store
        console.error('[AdminRestaurants] Supabase Auth sync warning:', syncErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      message: 'Password reset successfully'
    });
  } catch (err) {
    console.error('[AdminRestaurants] POST /:id/reset-password unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'Failed to reset password'
    });
  }
});

// ─── DELETE /:id — Permanently delete a restaurant ───────────────────────────

/**
 * DELETE /:id
 * Requires admin role (enforced by router-level middleware).
 *
 * Performs a complete, dependency-aware restaurant deletion:
 *   1. Validates restaurant exists
 *   2. Collects all image URLs (restaurant + menu items) for storage cleanup
 *   3. Deletes menu_items belonging to this restaurant
 *   4. Nullifies restaurant_id on historical orders (preserves order/settlement data)
 *   5. Nullifies restaurant_id on pending_orders
 *   6. Deactivates the restaurant owner's Supabase Auth account
 *   7. Deletes the restaurant row
 *   8. Deletes images from R2 storage (non-blocking, best-effort)
 *
 * Historical orders/settlements are preserved with restaurant_id = NULL.
 * The order rows still contain all financial data (amounts, items, timestamps).
 *
 * Returns 200 on success, 404 if not found, 500 on failure.
 */
router.delete('/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const supabase = getSupabase();

    // ─── Step 1: Fetch restaurant (validate existence) ─────────────────────
    const { data: restaurant, error: fetchError } = await supabase
      .from('restaurants')
      .select('id, name, owner_phone, image_url, badge_url')
      .eq('id', id)
      .single();

    if (fetchError || !restaurant) {
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: 'Restaurant not found'
      });
    }

    // ─── Step 2: Collect all image URLs for later R2 cleanup ───────────────
    const imageUrlsToDelete = [];
    if (restaurant.image_url) {
      imageUrlsToDelete.push(restaurant.image_url);
    }
    if (restaurant.badge_url) {
      imageUrlsToDelete.push(restaurant.badge_url);
    }

    // Fetch menu item images
    const { data: menuItems } = await supabase
      .from('menu_items')
      .select('image_url')
      .eq('restaurant_id', id)
      .not('image_url', 'is', null);

    if (menuItems && menuItems.length > 0) {
      menuItems.forEach(item => {
        if (item.image_url) imageUrlsToDelete.push(item.image_url);
      });
    }

    // ─── Step 3: Delete menu_items for this restaurant ─────────────────────
    const { error: menuDeleteError } = await supabase
      .from('menu_items')
      .delete()
      .eq('restaurant_id', id);

    if (menuDeleteError) {
      console.error('[AdminRestaurants] DELETE /:id menu_items deletion failed:', menuDeleteError.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to delete restaurant menu items. Restaurant was not deleted.'
      });
    }

    // ─── Step 4: Nullify restaurant_id on historical orders ────────────────
    // This preserves order/settlement/analytics data while removing the FK reference
    const { error: ordersUpdateError } = await supabase
      .from('orders')
      .update({ restaurant_id: null })
      .eq('restaurant_id', id);

    if (ordersUpdateError) {
      console.error('[AdminRestaurants] DELETE /:id orders nullify failed:', ordersUpdateError.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to update order records. Restaurant was not deleted.'
      });
    }

    // ─── Step 5: Nullify restaurant_id on pending_orders ───────────────────
    const { error: pendingUpdateError } = await supabase
      .from('pending_orders')
      .update({ restaurant_id: null })
      .eq('restaurant_id', id);

    if (pendingUpdateError) {
      console.error('[AdminRestaurants] DELETE /:id pending_orders nullify failed:', pendingUpdateError.message);
      // Non-fatal: pending_orders may not have any rows referencing this restaurant
      // Log and continue
    }

    // ─── Step 6: Deactivate Supabase Auth account ──────────────────────────
    if (restaurant.owner_phone) {
      const syntheticEmail = `${restaurant.owner_phone}@restaurant.niva.in`;
      try {
        const { data: { users }, error: listError } = await supabase.auth.admin.listUsers();
        if (!listError && users) {
          const authUser = users.find(u => u.email === syntheticEmail);
          if (authUser) {
            // Ban the user (prevents login) rather than deleting
            // This is safer — deletion could fail if user has other references
            await supabase.auth.admin.updateUserById(authUser.id, {
              ban_duration: '876000h', // ~100 years = effectively permanent
              user_metadata: { ...authUser.user_metadata, restaurant_deleted: true, deleted_at: new Date().toISOString() }
            });
            console.log(`[AdminRestaurants] Banned auth user for deleted restaurant: ${syntheticEmail}`);
          }
        }
      } catch (authErr) {
        // Auth cleanup failure is non-fatal — log and continue
        console.error('[AdminRestaurants] Auth deactivation warning:', authErr.message);
      }
    }

    // ─── Step 7: Delete the restaurant row ─────────────────────────────────
    const { error: deleteError } = await supabase
      .from('restaurants')
      .delete()
      .eq('id', id);

    if (deleteError) {
      console.error('[AdminRestaurants] DELETE /:id restaurant deletion failed:', deleteError.message);
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'Failed to delete restaurant. Some related records may have been modified.'
      });
    }

    // ─── Step 8: Delete R2 images (best-effort, non-blocking) ──────────────
    // This runs async — we don't wait for it or fail the request if storage cleanup fails
    if (imageUrlsToDelete.length > 0) {
      deleteR2Images(imageUrlsToDelete).catch(err => {
        console.error('[AdminRestaurants] R2 image cleanup error (non-fatal):', err.message);
      });
    }

    console.log(`[AdminRestaurants] Restaurant deleted successfully: ${restaurant.name} (${id})`);

    return res.status(200).json({
      success: true,
      message: `Restaurant "${restaurant.name}" deleted successfully`,
      deletedImages: imageUrlsToDelete.length
    });
  } catch (err) {
    console.error('[AdminRestaurants] DELETE /:id unexpected error:', err.message);
    return res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'An unexpected error occurred while deleting the restaurant'
    });
  }
});

/**
 * Delete images from Cloudflare R2 storage.
 * Best-effort — logs failures but does not throw.
 *
 * @param {string[]} imageUrls - Array of public CDN URLs to delete
 */
async function deleteR2Images(imageUrls) {
  const { S3Client, DeleteObjectCommand } = require('@aws-sdk/client-s3');

  const endpoint = process.env.R2_ENDPOINT;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET_NAME;

  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
    console.warn('[AdminRestaurants] R2 credentials not configured — skipping image cleanup');
    return;
  }

  const client = new S3Client({
    region: 'auto',
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });

  for (const url of imageUrls) {
    try {
      const fileKey = extractKeyFromUrl(url);
      if (!fileKey) continue;

      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: fileKey }));
      console.log(`[AdminRestaurants] Deleted R2 image: ${fileKey}`);
    } catch (err) {
      console.warn(`[AdminRestaurants] Failed to delete R2 image ${url}: ${err.message}`);
    }
  }
}

/**
 * Extract R2 object key from a full public CDN URL.
 * e.g. "https://cdn.example.com/menus/uuid.webp" → "menus/uuid.webp"
 */
function extractKeyFromUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.pathname.replace(/^\//, '');
  } catch {
    return null;
  }
}

module.exports = router;
