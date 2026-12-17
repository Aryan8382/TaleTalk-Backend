# WhatsApp Wiz — Phase 0 Pre-Implementation Verification, Architecture & Roadmap

**Status:** Phase 0 Complete (Pre-Implementation Design & Verification — No Code/DB Modified Yet)  
**Date:** 2026-11-30  
**Target Business Model:** Customer-Owned WABA + Official Meta Embedded Signup v4 + Eligible WhatsApp Business App Coexistence + Razorpay SaaS Subscription + Customer-Direct Meta Billing

---

## 1. Verified Existing Architecture Report

Verification against `backend/`, `frontend/`, `database/schema.sql`, and `backend/prisma/schema.prisma` confirms every finding in [PAYMENT_AND_BILLING_SYSTEM_AUDIT.txt](../../PAYMENT_AND_BILLING_SYSTEM_AUDIT.txt) and uncovers additional details in `BotEngineService`, `TemplatesService`, and `RolesGuard`:

| Area | Verified Finding in Current Codebase | Evidence |
|---|---|---|
| **Billing Model** | Prepaid wallet (`wallets`, `wallet_transactions`, `invoices`) with flat per-message INR deductions (`COST_TEXT=0.10`, `COST_MEDIA=0.20`, `COST_TEMPLATE=0.30`). **Zero subscription tables, plans, trials, or recurring billing exist.** | `backend/prisma/schema.prisma`, `backend/src/wallet/*` |
| **Meta Integration** | Single shared Cloud API account configured in `backend/.env` (`MESSENGER_API_KEY`, `MESSENGER_WABA_ID`, `MESSENGER_PHONE_NUMBER_ID`). All tenant sends/templates hit this single WABA; platform owner absorbs Meta charges. | `backend/src/messages/messenger.service.ts`, `backend/.env` |
| **Multi-Tenant WABA** | `WabaController`/`WabaService` return hardcoded mock businesses/WABAs/numbers (`BUS-001..003`, `WABA-001..003`) and generate fake `EAAG...` tokens. Never used by `MessengerService` or `TemplatesService`. | `backend/src/waba/waba.service.ts` |
| **Wallet Deductions** | Deducted BEFORE Meta send in `MessagesService`, `CampaignSchedulerService`, and `BotEngineService`. `BotEngineService.send()` catches/ignores debit failures (sends free on 0 balance). Failed sends are **never refunded**. | `messages.service.ts`, `campaign-scheduler.service.ts`, `bot-engine.service.ts` |
| **Fake Status Timers** | **Three** separate `scheduleStatus()` timers (`MessagesService`, `CampaignSchedulerService`, AND `BotEngineService`) fake `'delivered'` at 1.5s and `'read'` (70–75% probability) at 4s even in live mode. | `messages.service.ts#L306`, `campaign-scheduler.service.ts#L278`, `bot-engine.service.ts#L982` |
| **Razorpay State** | `Orders API` + `QR Codes API` + `Payments Fetch` via raw `fetch()`. `razorpay` v2.9.8 npm package is installed but unused. Credentials in `backend/.env` are placeholders (`isConfigured = false`). | `backend/src/wallet/razorpay.service.ts`, `backend/.env` |
| **Frontend UI** | `/wallet` handles recharge & lists transactions/invoices (no PDF download). `/admin` lists orgs + wallet balances + audit log (no subscription/revenue/action controls). `/business`, `/apps`, `/order-details`, `/sim-card` are placeholders. No self-signup on `/login`. | `frontend/app/(app)/wallet/page.tsx`, `admin/page.tsx`, `login/page.tsx` |
| **Automated Tests** | **Zero** unit, integration, or E2E test files exist in `backend/src` or `frontend/app`. | Repository scan (`*spec*`, `*test*`) |

---

## 2. Verified List of Critical Bugs & Security Vulnerabilities

### Critical Severity
1. **Unauthenticated Razorpay Webhook Bypass:** `RazorpayService.verifyWebhookSignature()` returns `true` when `!this.isConfigured` (currently true in `.env`), letting any unauthenticated caller POST forged `payment.captured` / `qr_code.credited` webhooks to credit any org's wallet. (`backend/src/wallet/razorpay.service.ts#L183-L186`)
2. **Unauthenticated Public OTP Endpoint:** `POST /api/v1/webhooks/whatsapp/send-otp` is marked `@Public()` with zero auth or quota checks, allowing arbitrary external callers to send OTP templates billed to the platform's Meta account. (`backend/src/messages/webhook-receiver.controller.ts#L322-L342`)
3. **Suspended / Soft-Deleted Organizations Retain Full API Access:** `JwtStrategy.validate()`, `AuthService.login()`, and `ApiKeysService.validate()` never check `organization.status === 'active'` or `organization.deletedAt === null`.
4. **GST / Charge Amount Mismatch:** `/wallet` UI shows `amount + 18% GST` as payable, passes `amount` (pre-GST) to Razorpay, credits `amount`, and `WalletService.applyRecharge()` generates a `'paid'` invoice for `total = amount * 1.18`.

### High Severity
5. **Broken Live Razorpay Webhook Raw Body:** `WalletController.webhook()` checks `typeof req.rawBody === 'string'`, which is always `false` because NestJS `{ rawBody: true }` supplies `req.rawBody` as a `Buffer`. Falling back to `JSON.stringify(body)` breaks live HMAC verification. (`backend/src/wallet/wallet.controller.ts#L101`)
6. **Non-Constant-Time Signature Comparison:** `verifyPaymentSignature()` and `verifyWebhookSignature()` use `===` instead of `crypto.timingSafeEqual()`.
7. **Meta Webhook Bypass When Secret Empty:** `WebhookReceiverController.verifyMetaSignature()` and `MessengerService.verifyWebhookSignature()` return `true` if `META_APP_SECRET` is blank.
8. **Missing Org Ownership Check in Payment Verification:** `WalletService.verifyAndCreditPayment()` never checks that `payment.notes.organizationId` matches the caller's `user.organizationId`.
9. **Unknown WhatsApp Webhook Routing to Org #1:** `WebhookReceiverService.resolveOrganizationIdForWhatsappNumber()` falls back to the lowest-ID organization when a `phone_number_id` is unknown. (`webhook-receiver.service.ts#L117-L131`)
10. **Cross-Tenant Template Sync Leakage & Singleton Throttle:** `TemplatesService.syncWithRemote()` pulls templates from global `MESSENGER_WABA_ID` into whichever tenant calls `GET /templates`, throttled globally by `private lastSyncTime`. (`templates.service.ts#L16,L25-L118`)
11. **Plaintext Token & Secret Storage:** `waba_accounts.access_token`, `waba_accounts.webhook_secret`, and `webhooks.secret` are stored unencrypted.
12. **Self-Service Org Status Escalation & Unscoped Reseller Org Listing:** `PUT /organizations/:id` lets `org_admin` mutate `status`; `GET /organizations` exposes all tenants' balances to any `reseller` (no `resellerId` ownership scoping).
13. **Non-Refunded Failed Sends & Non-Atomic Credit:** `MessagesService` and `CampaignSchedulerService` debit before sending with no refund on failure; `MessagesService.retry()` always charges `COST_TEXT`; `WalletService.credit()` is non-atomic; `wallet_transactions.reference` lacks a `UNIQUE` index.

### Medium Severity
14. **Three Fake Delivery/Read Status Timers** (`MessagesService`, `CampaignSchedulerService`, `BotEngineService`) corrupt real Meta webhook delivery/read analytics.
15. **Super Admin Manual Recharge Bug:** `POST /api/v1/wallet/recharge` reads `user.organizationId` (Super Admin's own org) instead of a target `organizationId`.
16. **Unused Granular Permissions & In-Memory Rate Limiter:** `permissions` / `role_permissions` tables are seeded but unchecked; `RateLimiterMiddleware` uses a single-process `Map` and excludes `send-otp` / `create-order` / `create-qr` from sensitive limits.

---

## 3. Target Technical Architecture Diagram

```
+-----------------------------------------------------------------------------------+
|                        NEXT.JS 14 FRONTEND (Port 3000)                            |
|  - Self-Serve Signup / Login / Plan Selection (/signup, /login, /billing)         |
|  - Meta Embedded Signup v4 Launcher (FB.login + WA_EMBEDDED_SIGNUP Listener)      |
|  - Coexistence vs Cloud API Onboarding Wizard (/business or /settings/whatsapp)   |
|  - Billing & Usage Dashboard (/billing: Plan, Razorpay Checkout, Invoices, Usage) |
|  - Super Admin SaaS Console (/admin: MRR/ARR, Plans, Subs, Orgs, Historical Wallets)
+-----------------------------------+---------------------------+-------------------+
                                    | HTTPS + JWT               | Checkout / FB SDK
                                    v                           v
+-----------------------------------------------------------------------------------+
|                         NESTJS 10 BACKEND (Port 4000)                             |
|                                                                                   |
|  [Auth & Tenant Guards]                                                           |
|   - JwtStrategy + ApiKeyGuard enforce user.status + org.status + org.deletedAt    |
|   - SubscriptionGuard enforces active/trial/grace entitlement & plan limits       |
|                                                                                   |
|  [MetaTechProviderModule & WabaModule]                                            |
|   - Exchanges Embedded Signup v4 code -> encrypted Business Token (AES-256-GCM)   |
|   - Maps Business Portfolio + WAAC + Messaging Account (WABA) + Phone Number      |
|   - Registers numbers, subscribes WABA webhooks, initiates Coexistence sync       |
|   - Multi-Tenant MessengerService: resolves per-org decrypted token & phoneId     |
|                                                                                   |
|  [BillingModule (Razorpay Subscriptions + GST Invoicing)]                         |
|   - Plans CRUD, Razorpay Subscriptions API + Orders fallback, PDF GST Invoices    |
|   - Webhook Controller: rawBody Buffer -> HMAC SHA-256 (timingSafeEqual) + EventId|
|   - Zero per-message wallet deduction; Historical Wallet read-only archive        |
|                                                                                   |
|  [MetaUsageModule (Informational Analytics Only)]                                 |
|   - Parses Meta webhook statuses[].pricing (PMP) + Graph API pricing_analytics    |
|   - Applies effective-dated meta_rate_cards for estimated cost + disclaimer       |
+---------------+-----------------------------------+-------------------------------+
                | Prisma ORM                        | Per-Tenant Graph API v25.0
                v                                   v
+-------------------------------+       +-------------------------------------------+
|         MySQL 8.4 DB          |       |       META WHATSAPP PLATFORM              |
| - plans, subscriptions        |       | - Customer's Own Business Portfolio       |
| - payment_orders, payments    |       | - Customer's Own WABA / Messaging Account |
| - webhook_events (idempotent) |       | - Customer's Own Card / Meta Billing      |
| - invoices (GST sequential)   |       | - Direct Billing: Customer <-> Meta       |
| - waba_accounts (AES-256-GCM) |       |   (Platform collects ZERO Meta usage fees)|
| - meta_usage_logs, rate_cards |       +-------------------------------------------+
| - wallets (READ-ONLY ARCHIVE) |
+-------------------------------+       +-------------------------------------------+
                                        |       RAZORPAY GATEWAY (Test -> Live)     |
                                        | - SaaS Plans & Subscriptions API          |
                                        | - Signed Webhooks (X-Razorpay-Event-Id)   |
                                        +-------------------------------------------+
```

---

## 4. Updated Database ER Diagram (Target Schema)

```
  +------------------+       1:N       +------------------------+
  |   Subscription   |<----------------|       Organization     |
  |      Plan        |                 | (gstin, billingAddr,   |
  | (monthly/yearly, |                 |  stateCode, status)    |
  |  pricePaise,     |                 +----+----+----+----+----+
  |  gstRate, limits,|                      |    |    |    |
  |  razorpayPlanId) |                      |    |    |    |
  +--------+---------+                      |    |    |    |
           | 1:N                            |    |    |    |
           v                                |    |    |    |
  +------------------+       1:N            |    |    |    |
  |   Subscription   |<---------------------+    |    |    |
  | (status, rzpSubId|                           |    |    |
  |  trialEndsAt,    |                           |    |    |
  |  periodStart/End,|                           |    |    |
  |  graceEndsAt)    |                           |    |    |
  +--------+---------+                           |    |    |
           | 1:N                                 |    |    |
           v                                     |    |    |
  +------------------+       1:1       +---------v----+    |
  |  PaymentAttempt  |---------------->|   Invoice    |    |
  | (rzpOrderId,     |                 | (seqNumber,  |    |
  |  rzpPaymentId,   |                 |  subtotal,   |    |
  |  amountPaise,    |                 |  cgst/sgst/  |    |
  |  status, reason) |                 |  igst, total,|    |
  +------------------+                 |  pdfPath)    |    |
                                       +--------------+    |
                                                           |
  +------------------+       1:N                           |
  |   WabaAccount    |<------------------------------------+
  | (businessId,     |                                     |
  |  waacId, wabaId/ |       1:N       +-------------------+--+
  |  messagingAcctId,|---------------->|   WhatsappNumber     |
  |  encAccessToken, |                 | (phoneNumberId,      |
  |  tokenIv/Tag/Ver,|                 |  coexistenceActive,  |
  |  onboardingMode, |                 |  throughputCapMps,   |
  |  coexistence,    |                 |  historySyncStatus,  |
  |  webhookSubsc)   |                 |  lastBizAppSyncAt)   |
  +------------------+                 +---------+------------+
                                                 | 1:N
                                                 v
  +------------------+       N:1       +----------------------+
  |  MetaRateCard    |---------------->|   MetaUsageLog       |
  | (countryCode,    |                 | (messageId,          |
  |  category,       |                 |  pricingModel='PMP', |
  |  rateInr/Usd,    |                 |  pricingType,        |
  |  effectiveFrom/To|                 |  category, billable, |
  +------------------+                 |  estCostInr)         |
                                       +----------------------+

  +------------------+                 +----------------------+
  | WebhookEventLog  |                 | Historical Wallet    |
  | (provider,       |                 | (wallets,            |
  |  eventId UNIQUE, |                 |  wallet_transactions)|
  |  eventType,      |                 | -> READ-ONLY ARCHIVE |
  |  status, payload)|                 +----------------------+
  +------------------+
```

---

## 5. Meta Embedded Signup v4 & Coexistence Flow Diagram

```
  [Business User clicks "Connect WhatsApp" in WhatsApp Wiz]
        |
        +--> Chooses Onboarding Path:
             (A) Option A: Existing WhatsApp Business App (Coexistence)
             (B) Option B: New / Existing Cloud API WABA
        |
        v
  [Consent & Eligibility Pre-Check UI]
   - Explains Coexistence rules (App >= v2.24.17, 14-day phone activity rule,
     ~20 MPS cap, companion devices reset, Channels/Broadcast list limits)
   - Explains Customer-Direct Meta Billing (customer adds card in Meta Billing Hub)
   - Never disconnects/migrates mobile app number without explicit confirmation
        |
        v
  [Register window.addEventListener('message', sessionInfoListener)]
   (Validates origin === facebook.com / web.facebook.com; listens for WA_EMBEDDED_SIGNUP)
        |
        v
  [Launch FB.login(..., { config_id, response_type: 'code', extras: { version: 'v4', ... } })]
   - Option A includes featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3'
   - Option B uses standard Embedded Signup v4 config_id
        |
        +---> [CANCEL / ERROR] -> Log reason; if Coexistence ineligible, show clear
        |     explanation & offer Option B (fresh number OR explicit migration choice)
        |
        +---> [FINISH / FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING / FINISH_ONLY_WABA]
              Captures: { code, waba_id (Messaging Account ID), business_id, phone_number_id }
        |
        v
  [Backend: POST /api/v1/waba/embedded-signup/complete]
   1. Server-to-Server Token Exchange:
      GET https://graph.facebook.com/v25.0/oauth/access_token?client_id&client_secret&code
   2. Fetch WABA / Messaging Account + Phone Numbers metadata from Graph API
   3. Encrypt Business Token using AES-256-GCM (store ciphertext + IV + authTag + keyVer)
   4. Upsert WabaAccount (tenant-scoped, store businessId, wabaId, waacId, onboardingMode)
   5. Subscribe App to Customer WABA Webhooks:
      POST https://graph.facebook.com/v25.0/{waba_id}/subscribed_apps
   6. Mode-specific activation:
      - Option B (Cloud API): POST /{phone_number_id}/register (if pending)
      - Option A (Coexistence): Do NOT overwrite app registration; trigger
        POST /{phone_number_id}/smb_app_data for sync_type="smb_app_state_sync"
        and sync_type="history" (if customer consented to chat history import)
        |
        v
  [Live Webhook Routing]
   - Verify X-Hub-Signature-256 (FAIL CLOSED if META_APP_SECRET missing)
   - Route strictly by entry.id (wabaId) + metadata.phone_number_id (NO Org #1 fallback)
   - Handle: messages, statuses (+ pricing object), history, smb_app_state_sync,
     smb_message_echoes (mobile app outbound sync), account_update
```

---

## 6. Razorpay SaaS Subscription Payment Flow (With Verified Limitations)

```
  [Customer chooses Plan (Monthly / Yearly) + Billing Cycle]
        |
        +--> Check Plan Total & Payment Method Constraints:
             * Total = Plan Base Price + 18% GST (exact paise match)
             * Note Razorpay UPI Autopay limit: plans > ₹15,000 require Card/eMandate
               or one-time Annual Order checkout; UPI Autopay cannot PATCH plan_id!
        |
        v
  [Backend: POST /api/v1/billing/subscribe]
   1. Ensure Organization billing profile + GST details
   2. Create Razorpay Subscription via POST /v1/subscriptions
      (plan_id, total_count, customer_notify: 0, notes: { organizationId, planId })
      OR (if annual one-time fallback) create Razorpay Order POST /v1/orders
   3. Save local Subscription (status: 'created') + PaymentAttempt (status: 'pending')
   4. Return subscription_id + razorpay key_id to frontend
        |
        v
  [Frontend opens Razorpay Checkout JS with subscription_id]
        |
        +---> [Payment Failed / Dismissed] -> Record attempt failed; keep current state
        |
        +---> [Authorized] -> Frontend calls POST /api/v1/billing/verify
              Backend verifies HMAC-SHA256(razorpay_payment_id + '|' + razorpay_subscription_id)
              using crypto.timingSafeEqual + checks payment/subscription via Razorpay API
              + checks notes.organizationId === user.organizationId
              -> Sets provisional status ('authenticated' / 'active' if captured)
        |
        v
  [Authoritative Lifecycle via POST /api/v1/billing/razorpay/webhook]
   1. Convert req.rawBody Buffer -> utf8; verify X-Razorpay-Signature (FAIL CLOSED)
   2. Deduplicate using X-Razorpay-Event-Id in webhook_events (UNIQUE constraint)
   3. Handle events inside DB transaction:
      - subscription.authenticated -> Update mandate / trial period
      - subscription.activated     -> Activate subscription + period dates
      - subscription.charged       -> Advance currentPeriodStart/End, record PaymentAttempt
                                      ('captured'), generate sequential GST Invoice
                                      where invoice.total === payment.amount / 100
      - subscription.pending       -> Mark 'past_due' + start configurable Grace Period
      - subscription.halted        -> Retries exhausted -> mark 'expired' / restrict sends
      - subscription.cancelled     -> Set cancelledAt / honor currentPeriodEnd
      - payment.failed             -> Record PaymentAttempt ('failed', error_reason)
      - refund.processed           -> Record Refund & update Invoice status
```

**Verified Razorpay Limitations Documented Before Implementation:**
1. **`PATCH /v1/subscriptions/{id}` does NOT work for UPI Autopay:** Razorpay returns `BAD_REQUEST_ERROR` ("subscriptions cannot be updated when payment mode is UPI"). Therefore, upgrade/downgrade logic will support direct `PATCH` only for Card/eMandate subscriptions, and automatically handle UPI Autopay changes by scheduling cycle-end cancellation of the old subscription + creating a new subscription checkout.
2. **UPI Autopay Account Activation & ₹15,000 Threshold:** UPI Autopay requires separate support activation for Test & Live modes on the Razorpay merchant account, and standard UPI Autopay checkout is hidden above ₹15,000 (up to ₹1,00,000/₹2,00,000 only for approved merchants). Plans above ₹15,000 must present Cards/eMandates or Razorpay Orders one-time annual payment.
3. **NPCI Settlement Delay:** Subsequent recurring UPI debits settle up to 9:00 PM IST on the debit date (+ `T+1` retries), so a `past_due` grace period (e.g., 3–5 days) is mandatory before cutting off message sending.

---

## 7. Phase-Wise Implementation Roadmap

| Phase | Scope & Key Deliverables | Exit Gate |
|---|---|---|
| **Phase 0 (Done)** | Codebase & audit verification, Meta/Razorpay official docs compliance check, architecture, ER diagram, flows, migration/rollback plan | Sign-off on Phase 0 docs & credentials plan |
| **Phase 1: Critical Security Hardening** | Fail-closed Razorpay & Meta webhook signatures, `rawBody` Buffer fix, `timingSafeEqual`, remove/protect `/webhooks/whatsapp/send-otp`, enforce `org.status`/`deletedAt` in auth & API keys, lock `org.status` edits to `super_admin`, remove Org #1 webhook fallback, remove 3 fake `scheduleStatus()` timers | Security unit/integration tests pass; zero critical vulns |
| **Phase 2: DB Schema & Embedded Signup v4** | Prisma migrations for `plans`, `subscriptions`, `payment_attempts`, `refunds`, `webhook_events`, `meta_rate_cards`, `meta_usage_logs`, and `waba_accounts`/`whatsapp_numbers` Account Model Evolution fields; AES-256-GCM encryption service; Embedded Signup v4 backend token exchange & frontend SDK launcher | Migration succeeds cleanly; two separate test orgs connect distinct WABAs |
| **Phase 3: Coexistence + Standard Onboarding** | Option A (`whatsapp_business_app_onboarding` v4, consent/eligibility UI, `history`, `smb_app_state_sync`, `smb_message_echoes` webhooks) + Option B (Cloud API WABA creation/selection & registration) | Eligible Business App test & ineligible error fallback verified |
| **Phase 4: Tenant-Isolated Messaging & Templates** | Refactor `MessengerService`, `MessagesService`, `BotEngineService`, `CampaignSchedulerService`, `TemplatesService` to resolve per-org decrypted WABA token & phoneNumberId; delete global `.env` fallback; route inbound webhooks strictly by `wabaId`/`phoneNumberId` | Two orgs send/receive/sync templates independently with zero cross-tenant bleed |
| **Phase 5: Retire Wallet Deductions (Read-Only Archive)** | Remove `wallet.debit()` from `MessagesService`, `BotEngineService`, `CampaignSchedulerService`; keep `wallets`, `wallet_transactions`, `invoices` untouched & read-only; add Super Admin Historical Wallet Balance & Transaction Report | Zero-balance org sends messages without block; historical rows intact |
| **Phase 6: Razorpay SaaS Subscriptions & GST Invoicing** | `PlansModule` + `BillingModule` (Razorpay SDK), monthly/yearly plans, trial/grace/expiry, `SubscriptionGuard`, upgrade/downgrade (handling UPI mandate limitation), cancel, idempotent webhook handler (`X-Razorpay-Event-Id`), sequential GST PDF invoices matching Razorpay charge exact to paisa | Razorpay Test Mode E2E test suite passes (success, fail, duplicate, cancel, expiry) |
| **Phase 7: Meta Usage Analytics & Cost Estimation** | Capture webhook `statuses[].pricing` (PMP), integrate Graph API `pricing_analytics` & `analytics` (NOT deprecated `conversation_analytics`), seed effective-dated `meta_rate_cards`, compute monthly/country/category estimates + mandatory disclaimer | Real delivery/read/pricing webhooks accurately populate usage & estimated spend |
| **Phase 8: Customer & Super Admin Dashboards** | Replace `/wallet` UI with `/billing` (plan, status, renewal/trial dates, upgrade/cancel, invoices PDF, connected WABA/number, usage & Meta cost estimates); upgrade `/admin` (MRR/ARR, active/trial/expired/suspended counts, plan editor, manual sub override, payment logs, historical wallets, masked WABA status) | UI E2E verification across `super_admin` and `org_admin` roles |
| **Phase 9: Automated Test Suite & Validation** | Jest + Supertest suite covering all 15 Acceptance Criteria, cross-tenant isolation, security regression, Razorpay Test Mode & Meta sandbox/test verification | All automated tests & Test Mode checks pass 100% |
| **Phase 10: Production Readiness & Rollout** | Production checklist, Meta App Review / Tech Provider approval check, Razorpay Live Mode activation check, backup/migration/rollback rehearsal | Go-live approval |

---

## 8. Meta Approvals, Permissions & External Dependencies Checklist

### A. Meta Platform Approvals & Credentials Required
| Item | Status | Notes / Action Needed |
|---|---|---|
| **Meta Business Portfolio Verification** | Pending Owner Verification | Must be verified for legal entity before App Review |
| **Tech Provider Registration** | Pending Owner Verification | Meta App Dashboard -> WhatsApp -> Use cases -> Tech Provider onboarding |
| **App Review: `whatsapp_business_management`** | Pending | Requires **Advanced Access** + demo screencast |
| **App Review: `whatsapp_business_messaging`** | Pending | Requires **Advanced Access** + demo screencast |
| **Facebook Login for Business Config (`config_id`)** | Pending | Configure for Embedded Signup v4 (v2/v3 deprecated Oct 15, 2026) |
| **Meta App ID & App Secret** | `META_APP_SECRET` set in `.env`; `META_APP_ID` missing | Add `META_APP_ID` and `META_EMBEDDED_SIGNUP_CONFIG_ID` to `.env` |
| **Webhook Callback & Fields** | Partial (`messages` active) | Must subscribe to `messages`, `message_template_status_update`, `account_update`, `history`, `smb_app_state_sync`, `smb_message_echoes` |

### B. Razorpay & Infrastructure Credentials / Approvals Required
| Item | Status | Notes / Action Needed |
|---|---|---|
| **Razorpay Test Keys (`rzp_test_*`)** | Placeholder in `.env` | Required for Phase 6 & Phase 9 Test Mode validation |
| **Razorpay Webhook Secret** | Placeholder in `.env` | Configure in Razorpay Dashboard for `/api/v1/billing/razorpay/webhook` |
| **Razorpay Subscriptions & UPI Autopay** | Pending Owner Verification | Must request UPI Autopay activation separately for Test and Live modes |
| **Token Encryption Key (`META_TOKEN_ENCRYPTION_KEY`)** | Missing in `.env` | 32-byte (256-bit) key for AES-256-GCM encryption of customer tokens |
| **PDF Invoice Library** | Not Installed | Add `pdfkit` (or similar pure-Node PDF generator) in Phase 6 |
| **Automated Test Runner** | Not Configured | Install/configure `@nestjs/testing`, `jest`, `ts-jest`, `supertest` in Phase 1/9 |

---

## 9. Database Migration & Rollback Plan

### Migration Safety Rules
1. **Zero Destructive Drops on Financial History:** `wallets`, `wallet_transactions`, and `invoices` are **never dropped or truncated**. Existing invoices retain their records; new subscription invoices use nullable `subscription_id` / `payment_attempt_id` foreign keys and sequential GST invoice numbers so legacy `INV-*` records remain valid.
2. **Pre-Migration Backup:** Mandatory `mysqldump --single-transaction --routines --triggers whatsappwiz > backup_pre_phaseX.sql` before running any Prisma migration.
3. **Additive-First Migrations:**
   - Phase 2 adds nullable columns to `waba_accounts` (`waac_id`, `messaging_account_id`, `onboarding_mode`, `is_coexistence`, `token_iv`, `token_tag`, `token_key_version`, `app_webhook_subscribed`) and `whatsapp_numbers` (`coexistence_active`, `throughput_cap_mps`, `history_sync_status`, `last_biz_app_sync_at`) — existing rows remain valid without downtime.
   - Phase 2/6 adds new tables (`plans`, `subscriptions`, `payment_attempts`, `refunds`, `webhook_events`, `meta_rate_cards`, `meta_usage_logs`).
   - Phase 5 stops invoking `wallet.debit()` in application services (no schema deletion required).
4. **Encrypted Token Backfill Script:** Any existing non-mock `WabaAccount` tokens are encrypted in-place in an idempotent migration script (`token_key_version IS NULL -> encrypt -> set version = 1`), keeping `backup_pre_phase2.sql` until verified.
5. **Rollback Plan:**
   - **Code Rollback:** Deploy previous tagged container/dist build (`git checkout <pre-phase-tag> && npm run build`).
   - **Schema Rollback:** Because new columns are additive/nullable and new tables are isolated, rolling back code does not crash existing queries; if schema rollback is required, execute the paired `down.sql` script (drop new tables / new columns) OR restore `backup_pre_phaseX.sql` in staging/maintenance window.
   - **Gateway Rollback:** Feature flags (`ENABLE_SAAS_SUBSCRIPTIONS`, `ENABLE_MULTI_TENANT_WABA`) allow controlled cutover per tenant during staging validation.

---

## 10. Official Documentation Compliance Checklist

| Reference | Official Standard / Version | Compliance Status |
|---|---|---|
| **Meta WhatsApp Overview** (`whatsapp/overview`) | Cloud API v25.0+ | Following; refactoring from global `.env` to per-org assets |
| **Become a Tech Provider** (`get-started-for-tech-providers`) | Business Verification + App Review (Advanced Access) | Documented; **Approval Pending (Owner Action)** |
| **Embedded Signup Overview & v4** (`embedded-signup/version-4`) | **Embedded Signup v4** (v2/v3 deprecated Oct 15, 2026) | Planned in Phase 2; v2/v3 strictly excluded |
| **Onboarding Customers** (`onboarding-customers-as-a-tech-provider`) | Server-side `/oauth/access_token` + `subscribed_apps` + `register` | Planned in Phase 2; replaces mock `WabaService` |
| **Business App Coexistence** (`onboarding-business-app-users`) | App >= 2.24.17, `whatsapp_business_app_onboarding`, `history`, `smb_app_state_sync`, `smb_message_echoes`, 14-day activity & 20 MPS limits | Planned in Phase 3; consent & eligibility gating included |
| **Account Model Evolution** (`account-model-evolution`) | WAAC vs Messaging Account (`waba_id` / `messaging_account_id`) | Schema designed in Phase 2 |
| **Permissions** (`whatsapp/permissions`) | `whatsapp_business_management`, `whatsapp_business_messaging` | **Advanced Access App Review Pending** |
| **Webhooks** (`webhooks/overview`) | `X-Hub-Signature-256` verification, fail-closed, status callbacks | Fail-closed & real status callbacks scheduled Phase 1 & 4 |
| **Official Pricing** (`whatsapp/pricing`) | Per-Message Pricing (`PMP`), country + category + 1,000 free monthly service messages + 72h CTWA free entry point | Effective-dated rate cards & webhook `pricing` object planned Phase 7 |
| **WhatsApp Analytics** (`whatsapp/analytics`) | `analytics` + `pricing_analytics` (`conversation_analytics` deprecated Nov 1, 2026) | `conversation_analytics` excluded; `pricing_analytics` planned Phase 7 |
| **Razorpay Subscriptions & Webhooks** (`subscriptions/*`, `webhooks/validate-test`) | Plans API, Subscriptions API, Cancel API, UPI limits documented, rawBody HMAC + `X-Razorpay-Event-Id` dedup | Planned Phase 1 & 6; Test Mode keys & UPI Autopay activation pending |
