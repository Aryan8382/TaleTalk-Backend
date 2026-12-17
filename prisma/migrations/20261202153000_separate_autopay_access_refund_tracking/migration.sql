-- AlterTable subscriptions
ALTER TABLE `subscriptions`
    ADD COLUMN `auto_pay_status` VARCHAR(30) NOT NULL DEFAULT 'NOT_ENABLED',
    ADD COLUMN `refund_status` VARCHAR(30) NULL;

-- AlterTable payment_attempts
ALTER TABLE `payment_attempts`
    ADD COLUMN `money_debited` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `refund_status` VARCHAR(30) NULL,
    ADD COLUMN `refunded_amount` DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
    ADD COLUMN `bank_rrn` VARCHAR(100) NULL;

-- AlterTable refunds
ALTER TABLE `refunds`
    ADD COLUMN `refund_type` VARCHAR(30) NOT NULL DEFAULT 'manual',
    ADD COLUMN `failure_reason` TEXT NULL,
    ADD COLUMN `processed_at` DATETIME(3) NULL;

-- Backfill auto_pay_status for existing rows
UPDATE `subscriptions`
SET `auto_pay_status` = CASE
    WHEN `billing_provider` = 'razorpay_onetime' THEN 'NOT_ENABLED'
    WHEN `status` IN ('cancelled', 'halted', 'expired') OR `cancel_at_period_end` = true THEN 'CANCELLED'
    WHEN `status` IN ('active', 'past_due', 'authenticated') AND `razorpay_subscription_id` IS NOT NULL THEN 'ACTIVE'
    ELSE 'NOT_ENABLED'
END;

-- Heal any cancelled subscription whose paid period is still active
UPDATE `subscriptions`
SET `access_status` = 'ACTIVE',
    `cancel_at_period_end` = true,
    `cancelled_at` = COALESCE(`cancelled_at`, `updated_at`),
    `ended_at` = NULL,
    `next_billing_at` = NULL
WHERE `status` = 'cancelled'
  AND `payment_status` = 'PAID'
  AND COALESCE(`paid_through_at`, `current_period_end`) >= NOW();
