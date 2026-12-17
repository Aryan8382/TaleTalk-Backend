-- AlterTable
ALTER TABLE `organizations` ADD COLUMN `onboarding_completed` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `onboarding_completed_at` DATETIME(3) NULL;

-- AlterTable
ALTER TABLE `users` ADD COLUMN `mobile_verified_at` DATETIME(3) NULL,
    MODIFY `email` VARCHAR(150) NULL;

-- AlterTable
ALTER TABLE `waba_accounts` ADD COLUMN `business_name` VARCHAR(200) NULL,
    ADD COLUMN `meta_billing_checked_at` DATETIME(3) NULL,
    ADD COLUMN `meta_billing_status` VARCHAR(40) NOT NULL DEFAULT 'PENDING_VERIFICATION',
    ADD COLUMN `meta_primary_funding_id` VARCHAR(120) NULL;

-- CreateTable
CREATE TABLE `mobile_otp_challenges` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `mobile` VARCHAR(30) NOT NULL,
    `otp_hash` VARCHAR(128) NOT NULL,
    `salt` VARCHAR(64) NOT NULL,
    `provider` VARCHAR(40) NOT NULL DEFAULT 'local_dev',
    `attempts_count` INTEGER NOT NULL DEFAULT 0,
    `resend_count` INTEGER NOT NULL DEFAULT 1,
    `expires_at` DATETIME(3) NOT NULL,
    `cooldown_until` DATETIME(3) NOT NULL,
    `verified_at` DATETIME(3) NULL,
    `consumed_at` DATETIME(3) NULL,
    `ip_address` VARCHAR(45) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `mobile_otp_challenges_mobile_created_at_idx`(`mobile`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `users_mobile_idx` ON `users`(`mobile`);

