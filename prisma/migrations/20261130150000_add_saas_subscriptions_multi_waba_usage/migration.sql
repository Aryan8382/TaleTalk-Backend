-- DropIndex
DROP INDEX `messages_meta_message_id_idx` ON `messages`;

-- AlterTable
ALTER TABLE `bot_flows` ADD COLUMN `config` JSON NULL;

-- AlterTable
ALTER TABLE `invoices` ADD COLUMN `billing_address` TEXT NULL,
    ADD COLUMN `billing_name` VARCHAR(150) NULL,
    ADD COLUMN `cgst` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `currency` VARCHAR(10) NOT NULL DEFAULT 'INR',
    ADD COLUMN `customer_gstin` VARCHAR(30) NULL,
    ADD COLUMN `gst_rate` DECIMAL(5, 2) NULL,
    ADD COLUMN `igst` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `invoice_type` VARCHAR(30) NOT NULL DEFAULT 'legacy_wallet',
    ADD COLUMN `line_items` JSON NULL,
    ADD COLUMN `paid_at` DATETIME(3) NULL,
    ADD COLUMN `payment_attempt_id` BIGINT NULL,
    ADD COLUMN `razorpay_payment_id` VARCHAR(100) NULL,
    ADD COLUMN `sgst` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `subscription_id` BIGINT NULL;

-- AlterTable
ALTER TABLE `messages` ADD COLUMN `is_billable` BOOLEAN NULL,
    ADD COLUMN `meta_pricing_category` VARCHAR(40) NULL,
    ADD COLUMN `meta_pricing_model` VARCHAR(20) NULL,
    ADD COLUMN `meta_pricing_type` VARCHAR(40) NULL,
    ADD COLUMN `sender_origin` VARCHAR(40) NULL;

-- AlterTable
ALTER TABLE `organizations` ADD COLUMN `billing_address` TEXT NULL,
    ADD COLUMN `billing_name` VARCHAR(150) NULL,
    ADD COLUMN `billing_state` VARCHAR(100) NULL,
    ADD COLUMN `billing_state_code` VARCHAR(10) NULL,
    ADD COLUMN `gstin` VARCHAR(30) NULL;

-- AlterTable
ALTER TABLE `waba_accounts` ADD COLUMN `app_webhook_subscribed` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `coexistence_consent_at` DATETIME(3) NULL,
    ADD COLUMN `connected_by_user_id` BIGINT NULL,
    ADD COLUMN `is_coexistence` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `messaging_account_id` VARCHAR(100) NULL,
    ADD COLUMN `meta_verification_status` VARCHAR(50) NULL,
    ADD COLUMN `onboarding_mode` VARCHAR(30) NOT NULL DEFAULT 'CLOUD_API',
    ADD COLUMN `subscribed_fields` JSON NULL,
    ADD COLUMN `token_iv` VARCHAR(64) NULL,
    ADD COLUMN `token_key_version` INTEGER NULL,
    ADD COLUMN `token_tag` VARCHAR(64) NULL,
    ADD COLUMN `waac_id` VARCHAR(100) NULL,
    ADD COLUMN `webhook_secret_iv` VARCHAR(64) NULL,
    ADD COLUMN `webhook_secret_key_version` INTEGER NULL,
    ADD COLUMN `webhook_secret_tag` VARCHAR(64) NULL;

-- AlterTable
ALTER TABLE `whatsapp_numbers` ADD COLUMN `coexistence_active` BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN `contacts_sync_status` VARCHAR(30) NOT NULL DEFAULT 'not_started',
    ADD COLUMN `history_sync_status` VARCHAR(30) NOT NULL DEFAULT 'not_started',
    ADD COLUMN `last_biz_app_sync_at` DATETIME(3) NULL,
    ADD COLUMN `messaging_limit_tier` VARCHAR(50) NULL,
    ADD COLUMN `throughput_cap_mps` INTEGER NOT NULL DEFAULT 80;

-- CreateTable
CREATE TABLE `plans` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(80) NOT NULL,
    `name` VARCHAR(120) NOT NULL,
    `description` TEXT NULL,
    `billing_interval` VARCHAR(20) NOT NULL,
    `price_inr` DECIMAL(12, 2) NOT NULL,
    `gst_rate` DECIMAL(5, 2) NOT NULL DEFAULT 18.00,
    `gst_inclusive` BOOLEAN NOT NULL DEFAULT false,
    `currency` VARCHAR(10) NOT NULL DEFAULT 'INR',
    `trial_days` INTEGER NOT NULL DEFAULT 7,
    `grace_days` INTEGER NOT NULL DEFAULT 3,
    `razorpay_plan_id` VARCHAR(100) NULL,
    `limits` JSON NULL,
    `is_active` BOOLEAN NOT NULL DEFAULT false,
    `is_draft` BOOLEAN NOT NULL DEFAULT true,
    `sort_order` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `plans_code_key`(`code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `subscriptions` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `organization_id` BIGINT NOT NULL,
    `plan_id` BIGINT NOT NULL,
    `status` VARCHAR(30) NOT NULL DEFAULT 'trialing',
    `billing_provider` VARCHAR(30) NOT NULL DEFAULT 'razorpay',
    `razorpay_subscription_id` VARCHAR(100) NULL,
    `razorpay_customer_id` VARCHAR(100) NULL,
    `payment_mode` VARCHAR(40) NULL,
    `trial_starts_at` DATETIME(3) NULL,
    `trial_ends_at` DATETIME(3) NULL,
    `current_period_start` DATETIME(3) NULL,
    `current_period_end` DATETIME(3) NULL,
    `grace_ends_at` DATETIME(3) NULL,
    `cancel_at_period_end` BOOLEAN NOT NULL DEFAULT false,
    `cancelled_at` DATETIME(3) NULL,
    `ended_at` DATETIME(3) NULL,
    `metadata` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `subscriptions_razorpay_subscription_id_key`(`razorpay_subscription_id`),
    INDEX `subscriptions_organization_id_idx`(`organization_id`),
    INDEX `subscriptions_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `payment_attempts` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `organization_id` BIGINT NOT NULL,
    `subscription_id` BIGINT NULL,
    `plan_id` BIGINT NULL,
    `gateway` VARCHAR(30) NOT NULL DEFAULT 'razorpay',
    `razorpay_order_id` VARCHAR(100) NULL,
    `razorpay_payment_id` VARCHAR(100) NULL,
    `razorpay_subscription_id` VARCHAR(100) NULL,
    `subtotal` DECIMAL(15, 2) NOT NULL,
    `gst_amount` DECIMAL(15, 2) NOT NULL DEFAULT 0,
    `total_amount` DECIMAL(15, 2) NOT NULL,
    `currency` VARCHAR(10) NOT NULL DEFAULT 'INR',
    `method` VARCHAR(50) NULL,
    `status` VARCHAR(30) NOT NULL DEFAULT 'pending',
    `failure_code` VARCHAR(100) NULL,
    `failure_reason` TEXT NULL,
    `raw_metadata` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `payment_attempts_razorpay_payment_id_key`(`razorpay_payment_id`),
    INDEX `payment_attempts_organization_id_idx`(`organization_id`),
    INDEX `payment_attempts_subscription_id_idx`(`subscription_id`),
    INDEX `payment_attempts_status_idx`(`status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `refunds` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `organization_id` BIGINT NOT NULL,
    `payment_attempt_id` BIGINT NOT NULL,
    `invoice_id` BIGINT NULL,
    `razorpay_refund_id` VARCHAR(100) NULL,
    `amount` DECIMAL(15, 2) NOT NULL,
    `reason` TEXT NULL,
    `status` VARCHAR(30) NOT NULL DEFAULT 'pending',
    `created_by_user_id` BIGINT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `refunds_razorpay_refund_id_key`(`razorpay_refund_id`),
    INDEX `refunds_organization_id_idx`(`organization_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `webhook_events` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `provider` VARCHAR(30) NOT NULL,
    `event_id` VARCHAR(150) NOT NULL,
    `event_type` VARCHAR(100) NOT NULL,
    `status` VARCHAR(30) NOT NULL DEFAULT 'received',
    `payload` JSON NULL,
    `error_message` TEXT NULL,
    `processed_at` DATETIME(3) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `webhook_events_event_type_idx`(`event_type`),
    UNIQUE INDEX `webhook_events_provider_event_id_key`(`provider`, `event_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `meta_rate_cards` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `country_code` VARCHAR(15) NOT NULL,
    `country_name` VARCHAR(100) NOT NULL,
    `category` VARCHAR(40) NOT NULL,
    `rate_inr` DECIMAL(10, 4) NOT NULL,
    `rate_usd` DECIMAL(10, 4) NOT NULL,
    `effective_from` DATETIME(3) NOT NULL,
    `effective_to` DATETIME(3) NULL,
    `source_note` VARCHAR(255) NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `meta_rate_cards_country_code_category_effective_from_idx`(`country_code`, `category`, `effective_from`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `meta_usage_logs` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `organization_id` BIGINT NOT NULL,
    `waba_account_id` BIGINT NULL,
    `whatsapp_number_id` BIGINT NULL,
    `message_id` BIGINT NULL,
    `meta_message_id` VARCHAR(150) NOT NULL,
    `direction` VARCHAR(20) NOT NULL DEFAULT 'outbound',
    `country_code` VARCHAR(15) NOT NULL,
    `category` VARCHAR(40) NOT NULL,
    `pricing_model` VARCHAR(20) NOT NULL DEFAULT 'PMP',
    `pricing_type` VARCHAR(40) NOT NULL DEFAULT 'regular',
    `billable` BOOLEAN NOT NULL DEFAULT false,
    `delivery_status` VARCHAR(30) NOT NULL,
    `estimated_cost_inr` DECIMAL(12, 4) NOT NULL DEFAULT 0,
    `estimated_cost_usd` DECIMAL(12, 4) NOT NULL DEFAULT 0,
    `rate_card_id` BIGINT NULL,
    `recorded_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `meta_usage_logs_organization_id_recorded_at_idx`(`organization_id`, `recorded_at`),
    INDEX `meta_usage_logs_country_code_category_idx`(`country_code`, `category`),
    UNIQUE INDEX `meta_usage_logs_organization_id_meta_message_id_delivery_sta_key`(`organization_id`, `meta_message_id`, `delivery_status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `segments` (
    `id` BIGINT NOT NULL AUTO_INCREMENT,
    `organization_id` BIGINT NOT NULL,
    `name` VARCHAR(150) NOT NULL,
    `filters` JSON NULL,
    `contact_count` INTEGER NOT NULL DEFAULT 0,
    `created_by` BIGINT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    INDEX `segments_organization_id_idx`(`organization_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `invoices_subscription_id_idx` ON `invoices`(`subscription_id`);

-- CreateIndex
CREATE UNIQUE INDEX `messages_organization_id_meta_message_id_key` ON `messages`(`organization_id`, `meta_message_id`);

-- CreateIndex
CREATE INDEX `waba_accounts_waba_id_idx` ON `waba_accounts`(`waba_id`);

-- CreateIndex
CREATE INDEX `whatsapp_numbers_phone_number_id_idx` ON `whatsapp_numbers`(`phone_number_id`);

-- AddForeignKey
ALTER TABLE `invoices` ADD CONSTRAINT `invoices_subscription_id_fkey` FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `invoices` ADD CONSTRAINT `invoices_payment_attempt_id_fkey` FOREIGN KEY (`payment_attempt_id`) REFERENCES `payment_attempts`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `subscriptions` ADD CONSTRAINT `subscriptions_organization_id_fkey` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `subscriptions` ADD CONSTRAINT `subscriptions_plan_id_fkey` FOREIGN KEY (`plan_id`) REFERENCES `plans`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `payment_attempts` ADD CONSTRAINT `payment_attempts_organization_id_fkey` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `payment_attempts` ADD CONSTRAINT `payment_attempts_subscription_id_fkey` FOREIGN KEY (`subscription_id`) REFERENCES `subscriptions`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `payment_attempts` ADD CONSTRAINT `payment_attempts_plan_id_fkey` FOREIGN KEY (`plan_id`) REFERENCES `plans`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `refunds` ADD CONSTRAINT `refunds_organization_id_fkey` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `refunds` ADD CONSTRAINT `refunds_payment_attempt_id_fkey` FOREIGN KEY (`payment_attempt_id`) REFERENCES `payment_attempts`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `refunds` ADD CONSTRAINT `refunds_invoice_id_fkey` FOREIGN KEY (`invoice_id`) REFERENCES `invoices`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `meta_usage_logs` ADD CONSTRAINT `meta_usage_logs_organization_id_fkey` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `meta_usage_logs` ADD CONSTRAINT `meta_usage_logs_whatsapp_number_id_fkey` FOREIGN KEY (`whatsapp_number_id`) REFERENCES `whatsapp_numbers`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `meta_usage_logs` ADD CONSTRAINT `meta_usage_logs_rate_card_id_fkey` FOREIGN KEY (`rate_card_id`) REFERENCES `meta_rate_cards`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `segments` ADD CONSTRAINT `segments_organization_id_fkey` FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `segments` ADD CONSTRAINT `segments_created_by_fkey` FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

