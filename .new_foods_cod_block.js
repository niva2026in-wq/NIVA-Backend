// ============================================================================
// NIVA FOODS — COD ADVANCE: INITIATE (Step 1 of 2)
// ============================================================================
// Validates the cart server-side, calculates the COD advance, and creates a
// Razorpay order for ONLY the advance amount. The full food order is NOT yet
// created — it is created only after advance payment is verified (Step 2).
//
// COD ADVANCE RULE (final — NIVA Foods specific):
//   food_order_value <= 500  ->  advance = Rs.9  (flat)
//   food_order_value >  500  ->  advance = 3% of food_order_value
//   Calculation is based on food value ONLY — delivery fee is excluded.
//
// Returns: { success, razorpayOrderId, amount (paise), key, codAdvance,
//            foodOrderValue, roomDeliveryCharge, remainingToCollect }
// ============================================================================
app.post('/api/orders/foods-cod-initiate', async (req, res) => {
  try {
    const {
      customerId,
      cartItems,
      couponCode,
      deliverySlot,
      deliveryDate,
      deliveryMode,
      deliveryType,
      hostelType,
      hostelName,
      roomNumber,
      vendorId: bodyVendorId,
    } = req.body;

    // ── Basic validation ────────────────────────────────────────────────────
    if (!customerId) {
      return res.status(400).json({ success: false, message: 'Customer ID is required.' });
    }
    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      return res.status(400).json({ success: false, message: 'Cart is empty.' });
    }

    const vendorId = bodyVendorId || vendorCatalog.DEFAULT_VENDOR_ID;
    const isRestaurantUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(vendorId);

    // ── Restaurant availability check ───────────────────────────────────────
    if (isRestaurantUUID) {
      const { data: restaurantRow } = await supabase
        .from('restaurants')
        .select('id, name, is_active, restaurant_available')
        .eq('id', vendorId)
        .maybeSingle();

      if (!restaurantRow || !restaurantRow.is_active) {
        return res.status(400).json({
          success: false,
          message: 'This restaurant is not available right now.',
          error_code: 'VENDOR_UNAVAILABLE',
        });
      }
      if (restaurantRow.restaurant_available === false) {
        return res.status(400).json({
          success: false,
          message: 'This restaurant is currently closed.',
          error_code: 'VENDOR_CLOSED',
        });
      }
    }

    // ── Delivery slot validation ─────────────────────────────────────────────
    const slotValidation = validateDeliverySlot(deliverySlot, cartItems, deliveryDate);
    if (!slotValidation.valid) {
      return res.status(400).json({
        success: false,
        message: slotValidation.message,
        error_code: 'SLOT_EXPIRED',
      });
    }
    const dateValidation = validateDeliveryDate(deliveryDate);
    if (!dateValidation.valid) {
      return res.status(400).json({ success: false, message: dateValidation.message });
    }

    // ── Room delivery: server-authoritative charge + partner eligibility ─────
    const VALID_HOSTEL_TYPES = ['girls', 'boys'];
    let serverRoomDeliveryCharge = 0;

    if (deliveryType === 'room') {
      if (!hostelType || !VALID_HOSTEL_TYPES.includes(hostelType)) {
        return res.status(400).json({ success: false, message: 'Invalid hostel type for room delivery.' });
      }
      if (!hostelName || !hostelName.trim()) {
        return res.status(400).json({ success: false, message: 'Hostel name is required for room delivery.' });
      }
      // Existing NIVA Foods room delivery tier structure — unchanged
      const totalCartItems = cartItems.reduce((sum, item) => sum + (parseInt(item.quantity) || 1), 0);
      const isGirlsHostel = hostelType === 'girls';
      if (totalCartItems <= 2)      serverRoomDeliveryCharge = isGirlsHostel ? 20 : 15;
      else if (totalCartItems <= 4) serverRoomDeliveryCharge = 30;
      else if (totalCartItems <= 6) serverRoomDeliveryCharge = 55;
      else if (totalCartItems <= 8) serverRoomDeliveryCharge = 59;
      else                          serverRoomDeliveryCharge = 69;

      const requiredPartnerGender = hostelType === 'girls' ? 'female' : 'male';
      const { data: eligiblePartners } = await supabase
        .from('partners')
        .select('id')
        .eq('active', true)
        .eq('is_online', true)
        .eq('gender', requiredPartnerGender)
        .limit(1);

      if (!eligiblePartners || eligiblePartners.length === 0) {
        const genderLabel = hostelType === 'girls' ? 'girl' : 'boy';
        return res.status(503).json({
          success: false,
          message: `No ${genderLabel} delivery partners available at this moment. Try Normal Delivery.`,
          error_code: 'NO_ROOM_DELIVERY_PARTNER',
          hostelType,
        });
      }
    }

    // ── Fetch customer ───────────────────────────────────────────────────────
    const { data: customer, error: custError } = await supabase
      .from('customers')
      .select('*')
      .eq('id', customerId)
      .single();

    if (custError || !customer) {
      return res.status(404).json({ success: false, message: 'Customer not found. Please log in again.' });
    }

    // ── Validate cart items and resolve server prices ────────────────────────
    let serverCalculatedTotal = 0;
    const verifiedItems = [];

    for (const cartItem of cartItems) {
      if (!cartItem.id || !cartItem.quantity || cartItem.quantity < 1) {
        return res.status(400).json({ success: false, message: 'Invalid cart item. Please refresh your cart.' });
      }
      let productData = await getProductFromCatalog(
        cartItem.id, cartItem.productType || cartItem.type, vendorId
      );
      if (!productData && cartItem.name) {
        productData = await getProductByName(cartItem.name, vendorId);
      }
      if (!productData) {
        return res.status(400).json({
          success: false,
          message: `Product "${cartItem.name || cartItem.id}" not found. Please refresh your cart.`,
        });
      }
      const serverPrice = parseFloat(productData.price);
      const quantity = parseInt(cartItem.quantity);
      serverCalculatedTotal += serverPrice * quantity;
      verifiedItems.push({
        id: productData.id,
        name: productData.name,
        price: serverPrice,
        quantity,
        total: serverPrice * quantity,
        productType: cartItem.productType || productData.type || 'fastfood',
        type: cartItem.type || productData.type,
        vendorId,
      });
    }

    // ── In-stock check ───────────────────────────────────────────────────────
    const verifiedItemIds = verifiedItems.map(i => i.id).filter(Boolean);
    if (verifiedItemIds.length > 0) {
      const { data: dbMenuItems, error: menuLookupError } = await supabase
        .from('menu_items')
        .select('id, name, in_stock')
        .in('id', verifiedItemIds);
      if (!menuLookupError && dbMenuItems) {
        const outOfStock = dbMenuItems.filter(mi => mi.in_stock === false).map(mi => mi.name);
        if (outOfStock.length > 0) {
          return res.status(409).json({
            success: false,
            message: `Items unavailable: ${outOfStock.join(', ')}`,
          });
        }
      }
    }

    // ── Coupon validation (server-side, identical to create-order) ───────────
    let discountAmount = 0;
    let appliedCoupon = null;

    if (couponCode && couponCode.trim()) {
      const { data: coupon } = await supabase
        .from('coupons')
        .select('*')
        .eq('coupon_code', couponCode.trim().toUpperCase())
        .eq('is_active', true)
        .single();

      if (coupon) {
        const now = new Date();
        const startDate = coupon.start_date ? new Date(coupon.start_date) : null;
        const endDate = coupon.end_date ? new Date(coupon.end_date) : null;
        const isValidDate = (!startDate || now >= startDate) && (!endDate || now <= endDate);
        const hasUsesLeft = !coupon.max_uses || coupon.times_used < coupon.max_uses;

        if (isValidDate && hasUsesLeft) {
          const couponType = coupon.coupon_type || 'pack';
          if (couponType === 'combo') {
            const comboProductIds = (coupon.applicable_products || []).map(String);
            const fixedComboPrice = parseFloat(coupon.fixed_combo_price);
            if (comboProductIds.length > 0 && !isNaN(fixedComboPrice)) {
              const numCombos = Math.min(...comboProductIds.map(pid => {
                const item = verifiedItems.find(i => String(i.id) === pid);
                return item ? item.quantity : 0;
              }));
              if (numCombos > 0) {
                const comboOriginalTotal = comboProductIds.reduce((sum, pid) => {
                  const item = verifiedItems.find(i => String(i.id) === pid);
                  return sum + (item ? item.price * numCombos : 0);
                }, 0);
                discountAmount = comboOriginalTotal - fixedComboPrice * numCombos;
                appliedCoupon = { code: coupon.coupon_code, discountType: 'combo', discountValue: fixedComboPrice, discountAmount };
              }
            }
          } else {
            let eligibleTotal = serverCalculatedTotal;
            if (coupon.applicable_products && coupon.applicable_products.length > 0) {
              eligibleTotal = verifiedItems
                .filter(item => coupon.applicable_products.includes(String(item.id)))
                .reduce((sum, item) => sum + item.total, 0);
            }
            if (eligibleTotal > 0) {
              if (coupon.discount_type === 'percentage') {
                discountAmount = Math.round((eligibleTotal * coupon.discount_value) / 100);
              } else {
                discountAmount = Math.min(coupon.discount_value, eligibleTotal);
              }
              appliedCoupon = {
                code: coupon.coupon_code,
                discountType: coupon.discount_type,
                discountValue: coupon.discount_value,
                discountAmount,
              };
            }
          }
        }
      }
    }

    // ── COD ADVANCE CALCULATION (server-authoritative) ───────────────────────
    // Based on FOOD ORDER VALUE ONLY — delivery fee is excluded.
    //
    //   food_order_value <= Rs.500  ->  cod_advance = Rs.9 (flat)
    //   food_order_value >  Rs.500  ->  cod_advance = 3% of food_order_value
    //
    // Integer-paise arithmetic to avoid floating-point errors.
    // Example: Rs.501 * 3% = 50100 * 0.03 = 1503 paise = Rs.15.03 (exact).
    const foodOrderValue = Math.max(serverCalculatedTotal - discountAmount, 0);

    if (foodOrderValue <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid order amount.' });
    }

    const foodOrderValuePaise = Math.round(foodOrderValue * 100);
    let codAdvancePaise;
    if (foodOrderValuePaise <= 50000) {
      // food_order_value <= Rs.500 — flat Rs.9
      codAdvancePaise = 900;
    } else {
      // food_order_value > Rs.500 — 3% rounded to nearest paisa
      codAdvancePaise = Math.round(foodOrderValuePaise * 0.03);
    }
    const codAdvance = codAdvancePaise / 100; // e.g. 9.00, 15.03, 18.00, 30.00

    // Total Razorpay charge = COD advance + room delivery fee (if applicable)
    // Room delivery fee is part of what NIVA collects online for room delivery.
    const totalRazorpayAmountRupees = codAdvance + serverRoomDeliveryCharge;
    const totalRazorpayPaise = Math.round(totalRazorpayAmountRupees * 100);

    // What the partner collects at the door = food value minus advance already paid
    const remainingToCollect = Math.round(Math.max(0, foodOrderValue - codAdvance) * 100) / 100;

    console.log(`[FOODS-COD-INITIATE] food=Rs.${foodOrderValue} advance=Rs.${codAdvance} roomFee=Rs.${serverRoomDeliveryCharge} razorpayTotal=Rs.${totalRazorpayAmountRupees} partnerCollects=Rs.${remainingToCollect}`);

    // ── Resolve restaurant ───────────────────────────────────────────────────
    const { restaurantId: resolvedRestaurantId, error: restaurantError } =
      await resolveRestaurantFromItems(verifiedItems);
    if (restaurantError) {
      return res.status(400).json({ success: false, message: restaurantError });
    }
    let resolvedVendorName = null;
    if (resolvedRestaurantId) {
      const { data: restRow } = await supabase
        .from('restaurants')
        .select('name')
        .eq('id', resolvedRestaurantId)
        .maybeSingle();
      resolvedVendorName = restRow?.name || null;
    }

    // ── Create Razorpay order for advance amount only ────────────────────────
    const razorpayOrder = await razorpay.orders.create({
      amount: totalRazorpayPaise,
      currency: 'INR',
      receipt: `cod_adv_${Date.now()}`,
      notes: {
        order_type: 'cod_advance',
        customer_id: customerId,
        food_order_value: String(foodOrderValue),
        cod_advance: String(codAdvance),
        delivery_type: deliveryType || 'normal',
      },
    });

    if (!razorpayOrder || !razorpayOrder.id) {
      return res.status(500).json({
        success: false,
        message: 'Failed to create payment order. Please try again.',
      });
    }

    // ── Store in pending_orders for verification ─────────────────────────────
    // payment_type = 'cod_advance' tells verify-foods-cod-advance to build a COD
    // order (not prepaid). All order data is preserved here until payment succeeds.
    const { error: pendingError } = await supabase
      .from('pending_orders')
      .upsert({
        razorpay_order_id: razorpayOrder.id,
        vendor_id: vendorId,
        customer_id: customerId || null,
        items: JSON.stringify(verifiedItems),
        original_amount: serverCalculatedTotal,
        discount_amount: discountAmount,
        // final_amount = what Razorpay actually collects (advance + optional room fee)
        final_amount: totalRazorpayAmountRupees,
        // food_amount = actual food order value (stored for retrieval in verify step)
        food_amount: foodOrderValue,
        // cod_tax = cod advance amount (reuses existing column; semantics preserved)
        cod_tax: codAdvance,
        coupon_code: appliedCoupon?.code || null,
        delivery_slot: deliverySlot,
        delivery_date: deliveryDate,
        delivery_mode: deliveryMode || null,
        delivery_type: deliveryType || 'normal',
        hostel_type: deliveryType === 'room' ? hostelType : null,
        hostel_name: deliveryType === 'room' ? hostelName : null,
        room_number: deliveryType === 'room' && hostelType === 'boys' ? roomNumber : null,
        room_delivery_charge: serverRoomDeliveryCharge,
        restaurant_id: resolvedRestaurantId || null,
        vendor_name: resolvedVendorName,
        payment_type: 'cod_advance',
        status: 'pending',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      }, { onConflict: 'razorpay_order_id' })
      .select()
      .single();

    if (pendingError) {
      console.error('[FOODS-COD-INITIATE] pending_orders upsert failed:', pendingError.message);
      return res.status(500).json({
        success: false,
        message: 'Could not prepare your order for payment. Please try again.',
        error_code: 'PENDING_ORDER_FAILED',
      });
    }

    return res.json({
      success: true,
      key: razorpayKeyId,
      razorpayOrderId: razorpayOrder.id,
      amount: razorpayOrder.amount,              // paise — Razorpay uses this
      amountInRupees: totalRazorpayAmountRupees, // for display
      codAdvance,                                // advance only (Rs.9 or 3%)
      foodOrderValue,
      roomDeliveryCharge: serverRoomDeliveryCharge,
      remainingToCollect,
    });

  } catch (error) {
    console.error('[FOODS-COD-INITIATE] Unexpected error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to initiate COD order. Please try again.' });
  }
});

// ============================================================================
// NIVA FOODS — COD ADVANCE: VERIFY PAYMENT & CREATE ORDER (Step 2 of 2)
// ============================================================================
// Called after the customer successfully pays the COD advance via Razorpay.
// Verifies the HMAC signature and confirms capture with Razorpay, then creates
// the actual COD order in the orders table.
//
// After this call:
//   orders.payment_method        = 'cod'   (still a COD order)
//   orders.payment_id            = razorpay_payment_id  (advance proof)
//   orders.cod_advance           = amount paid online (Rs.9 or 3%)
//   orders.cod_tax               = same as cod_advance (analytics field)
//   orders.food_amount           = full food order value
//   orders.remaining_to_collect  = food_amount - cod_advance (partner collects)
//   orders.total_amount          = cod_advance + room_delivery_charge (NIVA received)
//
// Restaurant/Partner receive the COD order via the existing notifyNivaFoodsOrderPlaced.
// Neither the Restaurant app nor the Partner app is modified.
// ============================================================================
app.post('/api/payment/verify-foods-cod-advance', async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      customer_id,
      customer_name,
      customer_email,
      customer_phone,
      customer_college,
    } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing payment details.' });
    }
    if (!razorpayKeySecret) {
      return res.status(500).json({ success: false, message: 'Payment verification not configured.' });
    }

    // ── Step 1: Verify Razorpay HMAC signature ───────────────────────────────
    const sigBody = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSig = crypto
      .createHmac('sha256', razorpayKeySecret)
      .update(sigBody)
      .digest('hex');

    if (!safeCompareHex(expectedSig, razorpay_signature)) {
      console.error('[VERIFY-COD-ADVANCE] Invalid signature for', razorpay_payment_id);
      return res.status(400).json({ success: false, message: 'Invalid payment signature.' });
    }

    // ── Step 2: Idempotency — return existing order if already created ───────
    const { data: existingOrder } = await supabase
      .from('orders')
      .select('*')
      .eq('payment_id', razorpay_payment_id)
      .maybeSingle();

    if (existingOrder) {
      console.log('[VERIFY-COD-ADVANCE] Duplicate callback — order already exists:', existingOrder.id);
      return res.json({
        success: true,
        message: 'Payment already verified',
        duplicate: true,
        orderId: existingOrder.id,
        order: existingOrder,
      });
    }

    // ── Step 3: Confirm payment captured with Razorpay ───────────────────────
    let payment;
    try {
      payment = await razorpay.payments.fetch(razorpay_payment_id);
    } catch (e) {
      console.error('[VERIFY-COD-ADVANCE] Razorpay fetch failed:', e.message);
      return res.status(500).json({
        success: false,
        message: 'Could not verify payment with Razorpay.',
      });
    }

    if (payment.status !== 'captured' && payment.status !== 'authorized') {
      return res.status(400).json({
        success: false,
        message: `Payment status: ${payment.status}. Please try again.`,
        status: payment.status,
      });
    }

    // ── Step 4: Load pending_order (holds all COD order data) ────────────────
    const { data: pending, error: pendingErr } = await supabase
      .from('pending_orders')
      .select('*')
      .eq('razorpay_order_id', razorpay_order_id)
      .maybeSingle();

    if (pendingErr || !pending) {
      console.error('[VERIFY-COD-ADVANCE] No pending_order for', razorpay_order_id);
      return res.status(404).json({
        success: false,
        message: 'Order data not found. If money was deducted, please contact support.',
        payment_id: razorpay_payment_id,
      });
    }

    // Safety: only accept cod_advance payments at this endpoint
    if (pending.payment_type !== 'cod_advance') {
      console.error('[VERIFY-COD-ADVANCE] Wrong payment_type:', pending.payment_type);
      return res.status(400).json({
        success: false,
        message: 'This endpoint only handles COD advance payments.',
      });
    }

    // ── Step 5: Amount integrity check ───────────────────────────────────────
    const expectedPaise = Math.round(Number(pending.final_amount) * 100);
    if (payment.amount !== expectedPaise) {
      console.error(`[VERIFY-COD-ADVANCE] Amount mismatch: expected ${expectedPaise} got ${payment.amount}`);
      await supabase
        .from('pending_orders')
        .update({ status: 'amount_mismatch', updated_at: new Date().toISOString() })
        .eq('razorpay_order_id', razorpay_order_id);
      return res.status(400).json({
        success: false,
        message: 'Payment amount mismatch.',
        error_code: 'AMOUNT_MISMATCH',
      });
    }

    // ── Step 6: Race-condition idempotency re-check ───────────────────────────
    const { data: raceCheck } = await supabase
      .from('orders')
      .select('id')
      .eq('payment_id', razorpay_payment_id)
      .maybeSingle();
    if (raceCheck) {
      const { data: full } = await supabase
        .from('orders')
        .select('*')
        .eq('payment_id', razorpay_payment_id)
        .maybeSingle();
      return res.json({
        success: true,
        message: 'Payment already verified',
        duplicate: true,
        orderId: full?.id,
        order: full,
      });
    }

    // ── Step 7: Resolve customer details ────────────────────────────────────
    let cust = {
      customer_name: customer_name || 'Customer',
      customer_email: customer_email || '',
      customer_phone: customer_phone || '',
      customer_college: customer_college || '',
    };
    if (pending.customer_id) {
      const { data: c } = await supabase
        .from('customers')
        .select('name, email, phone, college')
        .eq('id', pending.customer_id)
        .maybeSingle();
      if (c) {
        cust = {
          customer_name: c.name || customer_name || 'Customer',
          customer_email: c.email || customer_email || '',
          customer_phone: c.phone || customer_phone || '',
          customer_college: c.college || customer_college || '',
        };
      }
    }

    // For room deliveries, use recipient details from settlement_breakdown if present
    if (pending.delivery_type === 'room' && pending.settlement_breakdown) {
      try {
        const breakdown = typeof pending.settlement_breakdown === 'string'
          ? JSON.parse(pending.settlement_breakdown)
          : pending.settlement_breakdown;
        if (breakdown.recipient_name) cust.customer_name = breakdown.recipient_name;
        if (breakdown.recipient_phone) cust.customer_phone = breakdown.recipient_phone;
        if (breakdown.recipient_college) cust.customer_college = breakdown.recipient_college;
      } catch { /* ignore parse errors */ }
    }

    // ── Step 8: Reconstruct COD amounts from pending_order ───────────────────
    // food_amount = full food order value   (stored in pending_orders.food_amount)
    // cod_tax     = cod advance amount      (stored in pending_orders.cod_tax)
    // final_amount= advance + room fee      (what Razorpay actually collected)
    const foodOrderValue = parseFloat(pending.food_amount) || 0;
    const codAdvance = parseFloat(pending.cod_tax) || 0;
    const serverRoomDeliveryCharge = parseFloat(pending.room_delivery_charge) || 0;
    const remainingToCollect = Math.round(Math.max(0, foodOrderValue - codAdvance) * 100) / 100;
    const resolvedDeliveryType = pending.delivery_type || 'normal';

    console.log(`[VERIFY-COD-ADVANCE] food=Rs.${foodOrderValue} advance=Rs.${codAdvance} roomFee=Rs.${serverRoomDeliveryCharge} remaining=Rs.${remainingToCollect}`);

    // ── Step 9: Resolve status and delivery type ────────────────────────────
    const { status: resolvedStatus, deliveryType: finalDeliveryType } =
      resolveOrderStatusAndDeliveryType(resolvedDeliveryType);

    // ── Step 10: Build order items array ─────────────────────────────────────
    const parsedItems = typeof pending.items === 'string'
      ? JSON.parse(pending.items)
      : pending.items;
    const orderItems = (parsedItems || []).map(item => ({
      id: item.id,
      name: item.name,
      price: item.price,
      quantity: item.quantity,
      total: item.total,
      type: item.type || item.productType || 'fastfood',
    }));

    // ── Step 11: Generate order number (best-effort) ──────────────────────────
    let orderNumber = null;
    if (pending.restaurant_id) {
      try {
        const { data: r } = await supabase
          .from('restaurants')
          .select('id, name, restaurant_code')
          .eq('id', pending.restaurant_id)
          .maybeSingle();
        if (r) {
          const { generateOrderNumber } = require('./lib/orderNumberService');
          orderNumber = await generateOrderNumber(supabase, {
            restaurant: r,
            deliveryType: finalDeliveryType,
          });
          if (orderNumber) {
            console.log('[VERIFY-COD-ADVANCE] Generated order_number:', orderNumber);
          }
        }
      } catch (numErr) {
        console.error('[VERIFY-COD-ADVANCE] order_number generation failed:', numErr.message);
      }
    }

    // ── Step 12: Insert COD order into orders table ───────────────────────────
    //
    // Field semantics:
    //   payment_method     = 'cod'                — this is still a COD order
    //   payment_id         = razorpay_payment_id  — proof of advance payment
    //   razorpay_order_id  = Razorpay order for advance
    //   total_amount       = cod_advance + room_delivery_charge (NIVA received online)
    //   food_amount        = full food order value (partner responsibility)
    //   cod_advance        = amount already paid online — DO NOT collect again
    //   cod_tax            = cod_advance (reuses existing analytics column)
    //   remaining_to_collect = food_amount - cod_advance (partner collects at door)
    const orderRecord = {
      vendor_id: pending.vendor_id || 'niva-fastfoods',
      vendor_name: pending.vendor_name || null,
      customer_id: pending.customer_id || null,
      ...cust,
      items: JSON.stringify(orderItems),
      total_amount: codAdvance + serverRoomDeliveryCharge,
      status: resolvedStatus || 'placed',
      order_date: new Date().toISOString(),
      placed_at: new Date().toISOString(),
      payment_method: 'cod',
      payment_id: razorpay_payment_id,
      razorpay_order_id: razorpay_order_id,
      webhook_verified: false,
      delivery_slot: pending.delivery_mode === 'instant'
        ? 'Instant Delivery'
        : (pending.delivery_slot || 'Instant Delivery'),
      delivery_date: pending.delivery_date || new Date().toISOString().split('T')[0],
      delivery_mode: pending.delivery_mode || 'instant',
      delivery_type: finalDeliveryType || resolvedDeliveryType,
      hostel_type: resolvedDeliveryType === 'room' ? pending.hostel_type : null,
      hostel_name: resolvedDeliveryType === 'room' ? (pending.hostel_name || null) : null,
      room_number: (resolvedDeliveryType === 'room' && pending.hostel_type === 'boys')
        ? (pending.room_number || null)
        : null,
      room_delivery_charge: serverRoomDeliveryCharge,
      restaurant_id: pending.restaurant_id || null,
      order_number: orderNumber,
      food_amount: foodOrderValue,
      cod_advance: codAdvance,
      cod_tax: codAdvance,
      remaining_to_collect: remainingToCollect,
      coupon_code: pending.coupon_code || null,
      coupon_discount: parseFloat(pending.discount_amount) || 0,
      penalty_fee: 0,
      partner_amount: 0,
      vendor_amount: 0,
      maintenance_amount: 0,
      gate_confirmation: false,
      is_subscription: false,
      delivery_dates: '[]',
    };

    const { data: savedOrder, error: orderError } = await supabase
      .from('orders')
      .insert([orderRecord])
      .select()
      .single();

    if (orderError) {
      // Handle unique constraint violation (duplicate payment_id)
      if (orderError.code === '23505') {
        const { data: dup } = await supabase
          .from('orders')
          .select('*')
          .eq('payment_id', razorpay_payment_id)
          .maybeSingle();
        if (dup) {
          console.log('[VERIFY-COD-ADVANCE] Duplicate via constraint:', dup.id);
          return res.json({ success: true, message: 'Payment verified', duplicate: true, orderId: dup.id, order: dup });
        }
      }
      console.error('[VERIFY-COD-ADVANCE] Order insert error:', orderError.message, '|', orderError.details);
      return res.status(500).json({
        success: false,
        message: 'Payment captured but order could not be saved. Please contact support.',
        payment_id: razorpay_payment_id,
      });
    }

    console.log(`[VERIFY-COD-ADVANCE] COD order created: ${savedOrder.id} | food=Rs.${foodOrderValue} advance=Rs.${codAdvance} remaining=Rs.${remainingToCollect}`);

    // ── Step 13: Mark pending_order as paid ──────────────────────────────────
    await supabase
      .from('pending_orders')
      .update({
        status: 'paid',
        payment_id: razorpay_payment_id,
        updated_at: new Date().toISOString(),
      })
      .eq('razorpay_order_id', razorpay_order_id);

    // ── Step 14: Increment coupon usage counter (non-blocking) ───────────────
    if (pending.coupon_code) {
      supabase
        .from('coupons')
        .select('times_used')
        .eq('coupon_code', pending.coupon_code)
        .single()
        .then(({ data: couponRow }) => {
          if (couponRow) {
            return supabase
              .from('coupons')
              .update({ times_used: (couponRow.times_used || 0) + 1 })
              .eq('coupon_code', pending.coupon_code);
          }
        })
        .catch(err => console.error('[VERIFY-COD-ADVANCE] Coupon increment failed (non-fatal):', err.message));
    }

    // ── Step 15: Send customer confirmation email (non-blocking) ─────────────
    // payment_method = 'cod' so the email correctly identifies this as a COD order.
    // The email does NOT say the full amount was prepaid.
    sendEmailsToAll('orderPlaced', {
      orderId: String(savedOrder.id).slice(0, 8).toUpperCase(),
      customer_name: savedOrder.customer_name || 'Customer',
      customer_email: savedOrder.customer_email || '',
      customer_phone: savedOrder.customer_phone || '',
      customer_college: savedOrder.customer_college || '',
      total_amount: foodOrderValue,
      items: orderItems,
      payment_method: 'cod',
    }).catch(err => {
      console.error('[VERIFY-COD-ADVANCE] Customer email failed (non-fatal):', err.message);
    });

    // ── Step 16: Notify restaurant + eligible partners ───────────────────────
    // Uses the EXACT same notifier as prepaid NIVA Foods orders.
    // Restaurant app receives COD order tag unchanged.
    // Partner app shows food_amount and cod_advance via existing fields.
    // Neither Restaurant app nor Partner app is modified.
    await notifyNivaFoodsOrderPlaced(savedOrder).catch(err => {
      console.error('[VERIFY-COD-ADVANCE] notifyNivaFoodsOrderPlaced failed (non-fatal):', err.message);
    });

    return res.json({
      success: true,
      message: 'COD advance payment verified. Order placed.',
      orderId: savedOrder.id,
      order: savedOrder,
      codAdvance,
      foodOrderValue,
      remainingToCollect,
    });

  } catch (error) {
    console.error('[VERIFY-COD-ADVANCE] Unexpected error:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to verify payment. Please contact support.',
      payment_id: req.body?.razorpay_payment_id,
    });
  }
});

