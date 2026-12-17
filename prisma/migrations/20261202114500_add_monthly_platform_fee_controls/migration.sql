-- CreateTable
CREATE TABLE `platform_billing_configs` (
    `id` INTEGER NOT NULL DEFAULT 1,
    `monthly_fee_inr` DECIMAL(10, 2) NOT NULL DEFAULT 1.00,
    `gst_rate` DECIMAL(5, 2) NOT NULL DEFAULT 18.00,
    `gst_inclusive` BOOLEAN NOT NULL DEFAULT true,
    `billing_cycle` VARCHAR(20) NOT NULL DEFAULT 'monthly',
    `grace_period_days` INTEGER NOT NULL DEFAULT 3,
    `mandatory_payment_gate` BOOLEAN NOT NULL DEFAULT true,
    `platform_plan_id` BIGINT NULL,
    `updated_by_user_id` BIGINT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AlterTable
ALTER TABLE `subscriptions` ADD COLUMN `user_id` BIGINT NULL,
    ADD COLUMN `payment_status` VARCHAR(30) NOT NULL DEFAULT 'UNPAID',
    ADD COLUMN `access_status` VARCHAR(30) NOT NULL DEFAULT 'LOCKED',
    ADD COLUMN `razorpay_plan_id` VARCHAR(100) NULL,
    ADD COLUMN `platform_fee_amount` DECIMAL(12, 2) NULL,
    ADD COLUMN `billing_cycle` VARCHAR(20) NOT NULL DEFAULT 'monthly',
    ADD COLUMN `last_payment_at` DATETIME(3) NULL,
    ADD COLUMN `next_billing_at` DATETIME(3) NULL,
    ADD COLUMN `paid_through_at` DATETIME(3) NULL,
    ADD COLUMN `manual_access_override` BOOLEAN NOT NULL DEFAULT false,
    MODIFY `status` VARCHAR(30) NOT NULL DEFAULT 'unpaid';

-- AlterTable
ALTER TABLE `payment_attempts` ADD COLUMN `user_id` BIGINT NULL,
    ADD COLUMN `paid_at` DATETIME(3) NULL;

-- CreateIndex
CREATE INDEX `subscriptions_user_id_idx` ON `subscriptions`(`user_id`);
CREATE INDEX `subscriptions_access_status_idx` ON `subscriptions`(`access_status`);
CREATE INDEX `payment_attempts_user_id_idx` ON `payment_attempts`(`user_id`);

-- AddForeignKey
ALTER TABLE `subscriptions` ADD CONSTRAINT `subscriptions_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `payment_attempts` ADD CONSTRAINT `payment_attempts_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
