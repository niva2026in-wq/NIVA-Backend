-- ============================================================================
-- MIGRATION 021: NIVA Wallet + Scratch Card Rewards
-- ============================================================================
-- PURPOSE
--   Introduce a promotional wallet + scratch-card rewards system WITHOUT
--   touching any existing ordering, payment, settlement, or pricing logic.
--
--   * customer_wallets        — one committed-balance row per customer (paise).
--   * wallet_transactions     — immutable append-only ledger (CREDIT / DEBIT).
--   * wallet_holds            — short-lived reservations so an in-flight prepaid
--                               checkout cannot be double-spent across tabs; a
--                               hold NEVER touches the committed balance. It is
--                               settled into a real DEBIT only when the order is
--                               actually created, and released (auto, on expiry)
--                               if payment fails / is abandoned.
--   * scratch_card_rewards    — one permanent reward per delivered order. The
--                               amount is decided + stored at generation time and
--                               revealed/credited only when the customer scratches.
--   * wallet_reward_config    — admin-tunable probability weights for subsequent
--                               rewards (₹0–₹3). First-order range (₹4–₹6) is
--                               enforced in code and not editable.
--
-- MONEY
--   All wallet amounts are INTEGER PAISE (BIGINT). ₹10 threshold = 1000 paise.
--   Rupee↔paise conversion happens only at the API / order boundary.
--
-- SECURITY (RLS)
--   Backend uses the service-role key (bypasses RLS) for all writes.
--   Customers may ONLY read their own wallet + transactions (defense in depth).
--   scratch_card_rewards has NO customer-readable policy on purpose, so a reward
--   amount can never be peeked with the anon key before it is scratched — the
--   backend serves sanitized reward data and hides the amount until claimed.
--
-- SAFETY
--   Fully idempotent (IF NOT EXISTS / DROP POLICY IF EXISTS / ON CONFLICT).
--   Safe to re-run. Does not alter or backfill any existing table's rows.
--
-- RUN IN: Supabase SQL Editor
-- ============================================================================

BEGIN;

-- ────────────────────────────────────────────────────────────────────────────
-- 0 · Additive audit columns on existing tables (safe — never backfilled)
-- ────────────────────────────────────────────────────────────────────────────
-- Records how much promotional wallet money was redeemed on a prepaid order, in
-- rupees (to match the existing rupee money columns). Does NOT change food_amount
-- (restaurant earning) or any settlement/payout column — it only reduces what
-- NIVA collected online, so restaurant/partner settlements are untouched.
ALTER TABLE orders         ADD COLUMN IF NOT EXISTS wallet_redeem NUMERIC(10,2) DEFAULT 0;
ALTER TABLE pending_orders ADD COLUMN IF NOT EXISTS wallet_redeem NUMERIC(10,2) DEFAULT 0;

-- ────────────────────────────────────────────────────────────────────────────
-- 1 · customer_wallets — committed balance (one row per customer)
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS customer_wallets (
  customer_id        UUID PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  balance_paise      BIGINT NOT NULL DEFAULT 0 CHECK (balance_paise >= 0),
  total_earned_paise BIGINT NOT NULL DEFAULT 0 CHECK (total_earned_paise >= 0),
  total_spent_paise  BIGINT NOT NULL DEFAULT 0 CHECK (total_spent_paise >= 0),
  -- Sticky unlock: set once, the first time lifetime earnings reach ₹10.
  -- Never cleared, even if the balance later drops below ₹10.
  unlocked_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ────────────────────────────────────────────────────────────────────────────
-- 2 · wallet_transactions — immutable ledger
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id          UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  order_id             UUID REFERENCES orders(id) ON DELETE SET NULL,
  reward_id            UUID,
  razorpay_order_id    TEXT,
  type                 TEXT NOT NULL CHECK (type IN ('CREDIT', 'DEBIT')),
  amount_paise         BIGINT NOT NULL CHECK (amount_paise > 0),
  balance_before_paise BIGINT NOT NULL,
  balance_after_paise  BIGINT NOT NULL,
  description          TEXT,
  status               TEXT NOT NULL DEFAULT 'completed',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotency: at most ONE credit per reward and ONE debit per order.
-- The payment flow fires webhook + verify + recover; these guards make the
-- ledger safe against every retry / race without any double counting.
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_reward_credit
  ON wallet_transactions (reward_id)
  WHERE reward_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallet_tx_order_type
  ON wallet_transactions (order_id, type)
  WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_wallet_tx_customer_created
  ON wallet_transactions (customer_id, created_at DESC);

-- ────────────────────────────────────────────────────────────────────────────
-- 3 · wallet_holds — reservations for in-flight prepaid checkouts
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wallet_holds (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id       UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  razorpay_order_id TEXT NOT NULL UNIQUE,
  order_id          UUID,
  amount_paise      BIGINT NOT NULL CHECK (amount_paise > 0),
  status            TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'captured', 'released')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at        TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_wallet_holds_customer_active
  ON wallet_holds (customer_id, status, expires_at);

-- ────────────────────────────────────────────────────────────────────────────
-- 4 · scratch_card_rewards — one permanent reward per delivered order
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS scratch_card_rewards (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  -- One reward per order — DB-level uniqueness guarantees lazy generation can
  -- never create a second card for the same order under any race.
  order_id       UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  amount_paise   BIGINT NOT NULL CHECK (amount_paise >= 0),
  is_first_order BOOLEAN NOT NULL DEFAULT FALSE,
  reward_tier    TEXT NOT NULL DEFAULT 'subsequent'
                   CHECK (reward_tier IN ('first', 'subsequent')),
  -- pending   = generated, not yet scratched
  -- scratched = revealed to the customer, amount NOT yet credited (awaiting delivery)
  -- credited  = order delivered → amount added to the wallet (terminal)
  -- void      = order cancelled/rejected → reward never credited (terminal)
  status         TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'scratched', 'credited', 'void')),
  -- Display snapshots (so the wallet UI needs no order join)
  order_number   TEXT,
  vendor_name    TEXT,
  order_delivered_at TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  scratched_at   TIMESTAMPTZ,
  credited_at    TIMESTAMPTZ,
  voided_at      TIMESTAMPTZ,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- For installs where the table already existed with the older 2-state model:
-- widen the status CHECK and add the new timestamp columns (idempotent).
ALTER TABLE scratch_card_rewards DROP CONSTRAINT IF EXISTS scratch_card_rewards_status_check;
ALTER TABLE scratch_card_rewards
  ADD CONSTRAINT scratch_card_rewards_status_check
  CHECK (status IN ('pending', 'scratched', 'credited', 'void'));
ALTER TABLE scratch_card_rewards ADD COLUMN IF NOT EXISTS credited_at TIMESTAMPTZ;
ALTER TABLE scratch_card_rewards ADD COLUMN IF NOT EXISTS voided_at   TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_scratch_rewards_customer
  ON scratch_card_rewards (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scratch_rewards_customer_status
  ON scratch_card_rewards (customer_id, status);

-- ────────────────────────────────────────────────────────────────────────────
-- 5 · wallet_reward_config — admin-tunable probabilities (singleton row)
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS wallet_reward_config (
  id                 INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  -- First-order reward is drawn uniformly from this fixed set (₹4–₹6).
  first_order_amounts INTEGER[] NOT NULL DEFAULT ARRAY[4, 5, 6],
  -- Subsequent-order reward weights over ₹0–₹3 (admin editable).
  subsequent_weights  JSONB NOT NULL DEFAULT '{"0": 40, "1": 30, "2": 20, "3": 10}'::jsonb,
  -- Scratch cards are issued ONLY for orders delivered at/after this moment, so
  -- historical (pre-launch) orders never retroactively earn a reward. Defaults
  -- to the moment this migration runs ("from now on").
  rewards_start_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by          UUID
);

-- For installs where the config table already existed before this column was
-- added: set the launch cutoff to the moment this ALTER runs ("from now on").
ALTER TABLE wallet_reward_config
  ADD COLUMN IF NOT EXISTS rewards_start_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

INSERT INTO wallet_reward_config (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

-- ────────────────────────────────────────────────────────────────────────────
-- 6 · RPC: wallet_reserve — atomically reserve spendable balance for a checkout
-- ────────────────────────────────────────────────────────────────────────────
-- Spendable = balance_paise − Σ(active, non-expired holds). The FOR UPDATE lock
-- on the wallet row serializes concurrent reserves for the same customer, so two
-- simultaneous checkouts can never reserve the same money. The committed balance
-- is NOT changed here — only a hold row is created.
-- Returns the remaining spendable balance on success, or -1 if insufficient /
-- no wallet / invalid amount. Idempotent per razorpay_order_id.
CREATE OR REPLACE FUNCTION wallet_reserve(
  p_customer_id  UUID,
  p_amount_paise BIGINT,
  p_rzp_order_id TEXT,
  p_expires_at   TIMESTAMPTZ
) RETURNS BIGINT
LANGUAGE plpgsql
AS $$
DECLARE
  v_balance      BIGINT;
  v_active_holds BIGINT;
  v_spendable    BIGINT;
  v_existing     wallet_holds%ROWTYPE;
BEGIN
  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RETURN -1;
  END IF;

  SELECT balance_paise INTO v_balance
  FROM customer_wallets
  WHERE customer_id = p_customer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN -1;  -- no wallet → nothing to reserve
  END IF;

  -- Idempotent re-entry for the same Razorpay order.
  SELECT * INTO v_existing FROM wallet_holds WHERE razorpay_order_id = p_rzp_order_id;
  IF FOUND THEN
    IF v_existing.status = 'active' THEN
      SELECT COALESCE(SUM(amount_paise), 0) INTO v_active_holds
      FROM wallet_holds
      WHERE customer_id = p_customer_id AND status = 'active' AND expires_at > NOW();
      RETURN GREATEST(v_balance - v_active_holds, 0);
    END IF;
    RETURN -1;  -- already captured / released → cannot re-reserve
  END IF;

  -- Lazy cleanup of this customer's expired holds.
  UPDATE wallet_holds
     SET status = 'released', updated_at = NOW()
   WHERE customer_id = p_customer_id AND status = 'active' AND expires_at <= NOW();

  SELECT COALESCE(SUM(amount_paise), 0) INTO v_active_holds
  FROM wallet_holds
  WHERE customer_id = p_customer_id AND status = 'active' AND expires_at > NOW();

  v_spendable := v_balance - v_active_holds;
  IF v_spendable < p_amount_paise THEN
    RETURN -1;
  END IF;

  INSERT INTO wallet_holds (customer_id, razorpay_order_id, amount_paise, status, expires_at)
  VALUES (p_customer_id, p_rzp_order_id, p_amount_paise, 'active', p_expires_at);

  RETURN v_spendable - p_amount_paise;
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 7 · RPC: wallet_settle_hold — turn a hold into a committed DEBIT (idempotent)
-- ────────────────────────────────────────────────────────────────────────────
-- Called from the shared order creator once the payment is captured and the
-- order row exists. Decrements the committed balance ONCE and writes the DEBIT
-- ledger row. Safe to call repeatedly (webhook + verify + recover) — a hold that
-- is no longer 'active' is a no-op. Returns the settled amount in paise (0 if
-- there was no active hold, e.g. a non-wallet order).
CREATE OR REPLACE FUNCTION wallet_settle_hold(
  p_rzp_order_id TEXT,
  p_order_id     UUID
) RETURNS BIGINT
LANGUAGE plpgsql
AS $$
DECLARE
  v_hold    wallet_holds%ROWTYPE;
  v_balance BIGINT;
BEGIN
  SELECT * INTO v_hold FROM wallet_holds
  WHERE razorpay_order_id = p_rzp_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  IF v_hold.status <> 'active' THEN
    RETURN 0;  -- already settled / released → idempotent no-op
  END IF;

  UPDATE customer_wallets
     SET balance_paise     = balance_paise - v_hold.amount_paise,
         total_spent_paise = total_spent_paise + v_hold.amount_paise,
         updated_at        = NOW()
   WHERE customer_id = v_hold.customer_id
  RETURNING balance_paise INTO v_balance;

  UPDATE wallet_holds
     SET status = 'captured', order_id = p_order_id, updated_at = NOW()
   WHERE id = v_hold.id;

  INSERT INTO wallet_transactions
    (customer_id, order_id, razorpay_order_id, type, amount_paise,
     balance_before_paise, balance_after_paise, description, status)
  VALUES
    (v_hold.customer_id, p_order_id, p_rzp_order_id, 'DEBIT', v_hold.amount_paise,
     v_balance + v_hold.amount_paise, v_balance, 'Wallet redeemed at checkout', 'completed')
  ON CONFLICT DO NOTHING;

  RETURN v_hold.amount_paise;
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 8 · RPC: wallet_release_hold — explicitly free a hold (payment abandoned/failed)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION wallet_release_hold(
  p_rzp_order_id TEXT,
  p_customer_id  UUID
) RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  UPDATE wallet_holds
     SET status = 'released', updated_at = NOW()
   WHERE razorpay_order_id = p_rzp_order_id
     AND customer_id = p_customer_id
     AND status = 'active';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 9 · RPC: wallet_release_expired_holds — lazy expiry sweep for one customer
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION wallet_release_expired_holds(
  p_customer_id UUID
) RETURNS VOID
LANGUAGE sql
AS $$
  UPDATE wallet_holds
     SET status = 'released', updated_at = NOW()
   WHERE customer_id = p_customer_id AND status = 'active' AND expires_at <= NOW();
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 10 · RPCs: reveal_scratch_reward + reconcile_customer_rewards
-- ────────────────────────────────────────────────────────────────────────────
-- SAFETY MODEL: a scratch card may be shown & scratched the moment an order is
-- placed, but the reward money follows the order lifecycle:
--   • Scratching REVEALS the amount but does NOT credit the wallet yet.
--   • The amount is CREDITED only once the order reaches 'delivered'.
--   • If the order is 'cancelled'/'rejected', the reward is VOIDED (never paid).
-- This guarantees a customer can never retain a reward from a cancelled/failed
-- order, while still getting instant scratch gratification.

-- Legacy single-step claim is replaced by the two-phase model below.
DROP FUNCTION IF EXISTS claim_scratch_reward(UUID, UUID);

-- reveal_scratch_reward: row-locks the reward and reveals the amount. If the
-- order is already delivered, it credits immediately; if the order is already
-- cancelled/rejected, it voids; otherwise it marks the card scratched and the
-- credit is deferred to delivery (handled by reconcile_customer_rewards).
-- Idempotent — re-scratching returns the same amount and never credits twice.
CREATE OR REPLACE FUNCTION reveal_scratch_reward(
  p_reward_id   UUID,
  p_customer_id UUID
) RETURNS TABLE (
  amount_paise      BIGINT,
  reward_status     TEXT,
  credited          BOOLEAN,
  new_balance_paise BIGINT,
  unlocked          BOOLEAN,
  already           BOOLEAN,
  is_first_order    BOOLEAN
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_reward       scratch_card_rewards%ROWTYPE;
  v_order_status TEXT;
  v_balance      BIGINT;
  v_unlocked     BOOLEAN;
BEGIN
  SELECT * INTO v_reward FROM scratch_card_rewards WHERE id = p_reward_id FOR UPDATE;
  IF NOT FOUND OR v_reward.customer_id <> p_customer_id THEN
    RETURN;  -- empty result → caller responds 404
  END IF;

  INSERT INTO customer_wallets (customer_id) VALUES (p_customer_id)
  ON CONFLICT (customer_id) DO NOTHING;

  SELECT status INTO v_order_status FROM orders WHERE id = v_reward.order_id;

  -- Terminal states → idempotent echo.
  IF v_reward.status = 'credited' THEN
    SELECT balance_paise, (unlocked_at IS NOT NULL) INTO v_balance, v_unlocked
      FROM customer_wallets WHERE customer_id = p_customer_id;
    RETURN QUERY SELECT v_reward.amount_paise, 'credited'::TEXT, TRUE, v_balance, v_unlocked, TRUE, v_reward.is_first_order;
    RETURN;
  END IF;
  IF v_reward.status = 'void' THEN
    SELECT balance_paise, (unlocked_at IS NOT NULL) INTO v_balance, v_unlocked
      FROM customer_wallets WHERE customer_id = p_customer_id;
    RETURN QUERY SELECT 0::BIGINT, 'void'::TEXT, FALSE, v_balance, v_unlocked, TRUE, v_reward.is_first_order;
    RETURN;
  END IF;

  -- Order already cancelled/rejected → void, never credit.
  IF v_order_status IN ('cancelled', 'rejected') THEN
    UPDATE scratch_card_rewards SET status='void', voided_at=NOW(), updated_at=NOW() WHERE id=p_reward_id;
    SELECT balance_paise, (unlocked_at IS NOT NULL) INTO v_balance, v_unlocked
      FROM customer_wallets WHERE customer_id = p_customer_id;
    RETURN QUERY SELECT 0::BIGINT, 'void'::TEXT, FALSE, v_balance, v_unlocked, FALSE, v_reward.is_first_order;
    RETURN;
  END IF;

  -- Reveal (mark scratched) if not already.
  IF v_reward.status = 'pending' THEN
    UPDATE scratch_card_rewards SET status='scratched', scratched_at=NOW(), updated_at=NOW() WHERE id=p_reward_id;
  END IF;

  -- If the order is ALREADY delivered, credit immediately.
  IF v_order_status = 'delivered' THEN
    IF v_reward.amount_paise > 0 THEN
      UPDATE customer_wallets
         SET balance_paise      = balance_paise + v_reward.amount_paise,
             total_earned_paise = total_earned_paise + v_reward.amount_paise,
             unlocked_at = CASE
               WHEN unlocked_at IS NULL AND (total_earned_paise + v_reward.amount_paise) >= 1000
               THEN NOW() ELSE unlocked_at END,
             updated_at = NOW()
       WHERE customer_id = p_customer_id
      RETURNING balance_paise, (unlocked_at IS NOT NULL) INTO v_balance, v_unlocked;

      INSERT INTO wallet_transactions
        (customer_id, order_id, reward_id, type, amount_paise,
         balance_before_paise, balance_after_paise, description, status)
      VALUES
        (p_customer_id, v_reward.order_id, p_reward_id, 'CREDIT', v_reward.amount_paise,
         v_balance - v_reward.amount_paise, v_balance,
         CASE WHEN v_reward.is_first_order THEN 'First order scratch reward'
              ELSE 'Order scratch reward' END, 'completed')
      ON CONFLICT DO NOTHING;
    ELSE
      SELECT balance_paise, (unlocked_at IS NOT NULL) INTO v_balance, v_unlocked
        FROM customer_wallets WHERE customer_id = p_customer_id;
    END IF;
    UPDATE scratch_card_rewards SET status='credited', credited_at=NOW(), updated_at=NOW() WHERE id=p_reward_id;
    RETURN QUERY SELECT v_reward.amount_paise, 'credited'::TEXT, TRUE, v_balance, v_unlocked, FALSE, v_reward.is_first_order;
    RETURN;
  END IF;

  -- Revealed, awaiting delivery (no credit yet).
  SELECT balance_paise, (unlocked_at IS NOT NULL) INTO v_balance, v_unlocked
    FROM customer_wallets WHERE customer_id = p_customer_id;
  RETURN QUERY SELECT v_reward.amount_paise, 'scratched'::TEXT, FALSE, v_balance, v_unlocked, FALSE, v_reward.is_first_order;
END;
$$;

-- reconcile_customer_rewards: settle this customer's rewards against their
-- orders' current status. Credits revealed rewards whose order is now delivered
-- (idempotent) and voids any reward whose order was cancelled/rejected. Safe to
-- call on every wallet/orders read.
CREATE OR REPLACE FUNCTION reconcile_customer_rewards(p_customer_id UUID)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
  r RECORD;
  v_balance BIGINT;
BEGIN
  FOR r IN
    SELECT scr.id, scr.order_id, scr.amount_paise, scr.is_first_order, scr.status, o.status AS order_status
    FROM scratch_card_rewards scr
    JOIN orders o ON o.id = scr.order_id
    WHERE scr.customer_id = p_customer_id
      AND scr.status IN ('pending', 'scratched')
    FOR UPDATE OF scr
  LOOP
    IF r.order_status IN ('cancelled', 'rejected') THEN
      UPDATE scratch_card_rewards SET status='void', voided_at=NOW(), updated_at=NOW() WHERE id=r.id;

    ELSIF r.order_status = 'delivered' AND r.status = 'scratched' THEN
      IF r.amount_paise > 0 THEN
        UPDATE customer_wallets
           SET balance_paise      = balance_paise + r.amount_paise,
               total_earned_paise = total_earned_paise + r.amount_paise,
               unlocked_at = CASE
                 WHEN unlocked_at IS NULL AND (total_earned_paise + r.amount_paise) >= 1000
                 THEN NOW() ELSE unlocked_at END,
               updated_at = NOW()
         WHERE customer_id = p_customer_id
        RETURNING balance_paise INTO v_balance;

        INSERT INTO wallet_transactions
          (customer_id, order_id, reward_id, type, amount_paise,
           balance_before_paise, balance_after_paise, description, status)
        VALUES
          (p_customer_id, r.order_id, r.id, 'CREDIT', r.amount_paise,
           v_balance - r.amount_paise, v_balance,
           CASE WHEN r.is_first_order THEN 'First order scratch reward'
                ELSE 'Order scratch reward' END, 'completed')
        ON CONFLICT DO NOTHING;
      END IF;
      UPDATE scratch_card_rewards SET status='credited', credited_at=NOW(), updated_at=NOW() WHERE id=r.id;
    END IF;
  END LOOP;
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 11 · Row Level Security
-- ────────────────────────────────────────────────────────────────────────────
ALTER TABLE customer_wallets     ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet_transactions  ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet_holds         ENABLE ROW LEVEL SECURITY;
ALTER TABLE scratch_card_rewards ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet_reward_config ENABLE ROW LEVEL SECURITY;

-- Customers may READ their own wallet + ledger (defense in depth; backend still
-- bypasses RLS with the service key for all writes and privileged reads).
DROP POLICY IF EXISTS "wallet_owner_read" ON customer_wallets;
CREATE POLICY "wallet_owner_read" ON customer_wallets
  FOR SELECT USING (auth.uid() = customer_id);

DROP POLICY IF EXISTS "wallet_tx_owner_read" ON wallet_transactions;
CREATE POLICY "wallet_tx_owner_read" ON wallet_transactions
  FOR SELECT USING (auth.uid() = customer_id);

-- NOTE: scratch_card_rewards intentionally has NO customer SELECT policy so the
-- reward amount can never be read with the anon key before it is scratched. The
-- backend serves sanitized reward data (amount hidden until claimed).
-- wallet_holds and wallet_reward_config are backend-only (service role).

COMMIT;

-- ────────────────────────────────────────────────────────────────────────────
-- Verification
-- ────────────────────────────────────────────────────────────────────────────
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'public'
  AND table_name IN (
    'customer_wallets', 'wallet_transactions', 'wallet_holds',
    'scratch_card_rewards', 'wallet_reward_config'
  )
ORDER BY table_name;

SELECT routine_name
FROM information_schema.routines
WHERE routine_schema = 'public'
  AND routine_name IN (
    'wallet_reserve', 'wallet_settle_hold', 'wallet_release_hold',
    'wallet_release_expired_holds', 'reveal_scratch_reward',
    'reconcile_customer_rewards'
  )
ORDER BY routine_name;
