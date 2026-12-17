import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

const PERMISSIONS = [
  'user.manage', 'user.view',
  'org.manage',
  'waba.manage', 'waba.view',
  'contacts.manage', 'contacts.view',
  'templates.manage', 'templates.view',
  'messages.send', 'messages.view',
  'conversations.manage', 'conversations.view',
  'campaigns.manage', 'campaigns.view',
  'bots.manage',
  'wallet.view', 'wallet.manage',
  'reports.view',
  'invoices.view',
  'audit.view',
];

const ROLE_PERMS: Record<string, string[]> = {
  super_admin: [...PERMISSIONS],
  org_admin: [...PERMISSIONS],
  supervisor: [
    'user.view',
    'waba.view',
    'contacts.manage', 'contacts.view',
    'templates.manage', 'templates.view',
    'messages.send', 'messages.view',
    'conversations.manage', 'conversations.view',
    'campaigns.manage', 'campaigns.view',
    'bots.manage',
    'wallet.view',
    'reports.view',
  ],
  agent: [
    'waba.view',
    'contacts.view',
    'messages.send', 'messages.view',
    'conversations.manage', 'conversations.view',
  ],
  reseller: ['wallet.manage', 'wallet.view', 'reports.view', 'contacts.view'],
};

async function seedPermissions() {
  const byName = new Map<string, number>();
  for (const name of PERMISSIONS) {
    const p = await prisma.permission.upsert({
      where: { code: name },
      create: { code: name, description: name },
      update: {},
    });
    byName.set(name, Number(p.id));
  }
  return byName;
}

async function seedRoles(orgId: bigint, perms: Map<string, number>) {
  const roles = new Map<string, bigint>();
  for (const [code, permNames] of Object.entries(ROLE_PERMS)) {
    let role = await prisma.role.findFirst({
      where: { organizationId: orgId, name: code },
    });
    if (!role) {
      role = await prisma.role.create({
        data: {
          organizationId: orgId,
          name: code,
          description: code.replace(/_/g, ' '),
        },
      });
    }
    await prisma.rolePermission.deleteMany({ where: { roleId: role.id } });
    await prisma.rolePermission.createMany({
      data: permNames.map((name) => ({
        roleId: role.id,
        permissionId: BigInt(perms.get(name)!),
      })),
    });
    roles.set(code, role.id);
  }
  return roles;
}

async function main() {
  const perms = await seedPermissions();

  // Super admin user (global, attached to an internal org)
  let adminOrg = await prisma.organization.findFirst({
    where: { slug: 'whatsappwiz' },
  });
  if (!adminOrg) {
    adminOrg = await prisma.organization.create({
      data: { name: 'Whatsapp Wiz', slug: 'whatsappwiz' },
    });
  }
  const adminRoles = await seedRoles(adminOrg.id, perms);

  const adminEmail = process.env.SEED_ADMIN_EMAIL || 'admin@whatsappwiz.io';
  let admin = await prisma.user.findUnique({ where: { email: adminEmail } });
  if (!admin) {
    admin = await prisma.user.create({
      data: {
        email: adminEmail,
        passwordHash: await bcrypt.hash('Admin@123', 10),
        firstName: 'System',
        lastName: 'Admin',
        organizationId: adminOrg.id,
        roleId: adminRoles.get('super_admin')!,
        status: 'active',
      },
    });
    console.log(`Created super admin: ${adminEmail} / Admin@123`);
  }

  // Demo organization
  let demoOrg = await prisma.organization.findFirst({
    where: { slug: 'demo' },
  });
  if (!demoOrg) {
    demoOrg = await prisma.organization.create({
      data: { name: 'Demo Company', slug: 'demo' },
    });
  }
  const demoRoles = await seedRoles(demoOrg.id, perms);

  const users: { email: string; password: string; firstName: string; lastName: string; role: string }[] = [
    { email: 'admin@demo.com', password: 'Admin@123', firstName: 'Demo', lastName: 'Admin', role: 'org_admin' },
    { email: 'supervisor@demo.com', password: 'Supervisor@123', firstName: 'Demo', lastName: 'Supervisor', role: 'supervisor' },
    { email: 'agent@demo.com', password: 'Agent@123', firstName: 'Demo', lastName: 'Agent', role: 'agent' },
    { email: 'reseller@demo.com', password: 'Reseller@123', firstName: 'Demo', lastName: 'Reseller', role: 'reseller' },
  ];

  const userIds: number[] = [];
  for (const u of users) {
    const user = await prisma.user.upsert({
      where: { email: u.email },
      create: {
        email: u.email,
        passwordHash: await bcrypt.hash(u.password, 10),
        firstName: u.firstName,
        lastName: u.lastName,
        organizationId: demoOrg.id,
        roleId: demoRoles.get(u.role)!,
        status: 'active',
      },
      update: {},
    });
    userIds.push(Number(user.id));
    console.log(`Ensured user ${u.email} (${u.role})`);
  }

  // Demo wallet with a healthy balance
  const wallet = await prisma.wallet.upsert({
    where: { organizationId: demoOrg.id },
    create: { organizationId: demoOrg.id, balance: 5000, currency: 'INR' },
    update: {},
  });
  console.log(`Demo wallet balance: ${wallet.balance} ${wallet.currency}`);

  // Demo WABA + numbers
  let waba = await prisma.wabaAccount.findFirst({
    where: { organizationId: demoOrg.id },
  });
  if (!waba) {
    waba = await prisma.wabaAccount.create({
      data: {
        organizationId: demoOrg.id,
        businessId: 'BUS-001',
        wabaId: 'WABA-001',
        accessToken: `EAAG${'d'.repeat(40)}`,
        tokenExpiry: new Date(Date.now() + 90 * 86400000),
        status: 'connected',
        qualityRating: 'GREEN',
      },
    });
    await prisma.whatsappNumber.createMany({
      data: [
        { organizationId: demoOrg.id, wabaAccountId: waba.id, phoneNumber: '919000000001', phoneNumberId: 'PHONE-001', displayName: 'Sales', verificationStatus: 'verified', qualityRating: 'GREEN' },
        { organizationId: demoOrg.id, wabaAccountId: waba.id, phoneNumber: '919000000002', phoneNumberId: 'PHONE-002', displayName: 'Support', verificationStatus: 'verified', qualityRating: 'GREEN' },
      ],
    });
    console.log('Created demo WABA + 2 numbers');
  }

  // Demo contacts
  const contactCount = await prisma.contact.count({
    where: { organizationId: demoOrg.id },
  });
  if (contactCount === 0) {
    const names = ['Ravi Kumar', 'Priya Sharma', 'Amit Patel', 'Sneha Gupta', 'Vikram Singh'];
    const phones = ['919111111111', '919222222222', '919333333333', '919444444444', '919555555555'];
    for (let i = 0; i < names.length; i++) {
      const [first, ...rest] = names[i].split(' ');
      await prisma.contact.create({
        data: {
          organizationId: demoOrg.id,
          firstName: first,
          lastName: rest.join(' '),
          mobile: phones[i],
          optIn: true,
          source: 'seed',
        },
      });
    }
    console.log('Created 5 demo contacts');
  }

  // Approved templates for campaigns
  const templateCount = await prisma.template.count({
    where: { organizationId: demoOrg.id },
  });
  if (templateCount === 0) {
    await prisma.template.createMany({
      data: [
        { organizationId: demoOrg.id, name: 'welcome_message', language: 'en', category: 'MARKETING', body: 'Hi {{1}}, welcome to Demo Company! Enjoy your day.', status: 'approved' },
        { organizationId: demoOrg.id, name: 'order_confirmation', language: 'en', category: 'UTILITY', body: 'Hi {{1}}, your order has been confirmed. Order ID: {{2}}.', status: 'approved' },
      ],
    });
    console.log('Created 2 approved demo templates');
  }

  // Draft inactive SaaS subscription plans (awaiting founder approval before activation)
  const draftPlans = [
    {
      code: 'starter_monthly',
      name: 'Starter (Monthly)',
      description: 'Draft monthly plan for small businesses connecting 1 WhatsApp number.',
      billingInterval: 'monthly',
      priceInr: 499,
      gstRate: 18,
      gstInclusive: false,
      trialDays: 7,
      graceDays: 3,
      sortOrder: 1,
      limits: { maxNumbers: 1, maxUsers: 3, maxCampaignsPerMonth: 20, coexistenceAllowed: true, apiAccess: false },
    },
    {
      code: 'starter_yearly',
      name: 'Starter (Yearly)',
      description: 'Draft annual plan for small businesses connecting 1 WhatsApp number.',
      billingInterval: 'yearly',
      priceInr: 4999,
      gstRate: 18,
      gstInclusive: false,
      trialDays: 7,
      graceDays: 3,
      sortOrder: 2,
      limits: { maxNumbers: 1, maxUsers: 3, maxCampaignsPerMonth: 20, coexistenceAllowed: true, apiAccess: false },
    },
    {
      code: 'growth_monthly',
      name: 'Growth (Monthly)',
      description: 'Draft monthly plan for growing teams with chatbots and automation.',
      billingInterval: 'monthly',
      priceInr: 999,
      gstRate: 18,
      gstInclusive: false,
      trialDays: 7,
      graceDays: 3,
      sortOrder: 3,
      limits: { maxNumbers: 3, maxUsers: 10, maxCampaignsPerMonth: 100, coexistenceAllowed: true, apiAccess: true },
    },
    {
      code: 'growth_yearly',
      name: 'Growth (Yearly)',
      description: 'Draft annual plan for growing teams with chatbots and automation.',
      billingInterval: 'yearly',
      priceInr: 9999,
      gstRate: 18,
      gstInclusive: false,
      trialDays: 7,
      graceDays: 3,
      sortOrder: 4,
      limits: { maxNumbers: 3, maxUsers: 10, maxCampaignsPerMonth: 100, coexistenceAllowed: true, apiAccess: true },
    },
    {
      code: 'pro_monthly',
      name: 'Pro (Monthly)',
      description: 'Draft monthly plan for high-volume automation and multi-number teams.',
      billingInterval: 'monthly',
      priceInr: 1999,
      gstRate: 18,
      gstInclusive: false,
      trialDays: 7,
      graceDays: 3,
      sortOrder: 5,
      limits: { maxNumbers: 10, maxUsers: 50, maxCampaignsPerMonth: 1000, coexistenceAllowed: true, apiAccess: true },
    },
    {
      code: 'pro_yearly',
      name: 'Pro (Yearly)',
      description: 'Draft annual plan for high-volume automation and multi-number teams.',
      billingInterval: 'yearly',
      priceInr: 19999,
      gstRate: 18,
      gstInclusive: false,
      trialDays: 7,
      graceDays: 3,
      sortOrder: 6,
      limits: { maxNumbers: 10, maxUsers: 50, maxCampaignsPerMonth: 1000, coexistenceAllowed: true, apiAccess: true },
    },
  ];

  for (const p of draftPlans) {
    await prisma.plan.upsert({
      where: { code: p.code },
      create: {
        code: p.code,
        name: p.name,
        description: p.description,
        billingInterval: p.billingInterval,
        priceInr: p.priceInr,
        gstRate: p.gstRate,
        gstInclusive: p.gstInclusive,
        trialDays: p.trialDays,
        graceDays: p.graceDays,
        limits: p.limits,
        isActive: false, // Draft only until approved
        isDraft: true,
        sortOrder: p.sortOrder,
      },
      update: {},
    });
  }
  console.log('Ensured 6 draft inactive SaaS subscription plans');

  // Configurable Monthly Platform Access Fee plan (default ₹1 INR testing fee, GST-inclusive)
  const platformPlan = await prisma.plan.upsert({
    where: { code: 'platform_monthly' },
    create: {
      code: 'platform_monthly',
      name: 'WABA Platform Monthly Access',
      description: 'Mandatory monthly platform access fee unlocking all WABA SaaS features.',
      billingInterval: 'monthly',
      priceInr: 1.0,
      gstRate: 18.0,
      gstInclusive: true,
      trialDays: 0,
      graceDays: 3,
      limits: {
        maxNumbers: 10,
        maxUsers: 50,
        maxCampaignsPerMonth: 1000,
        coexistenceAllowed: true,
        apiAccess: true,
      },
      isActive: true,
      isDraft: false,
      sortOrder: 0,
    },
    update: {},
  });

  await prisma.platformBillingConfig.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      monthlyFeeInr: 1.0,
      gstRate: 18.0,
      gstInclusive: true,
      billingCycle: 'monthly',
      gracePeriodDays: 3,
      mandatoryPaymentGate: true,
      platformPlanId: platformPlan.id,
    },
    update: {},
  });
  console.log('Ensured configurable Monthly Platform Fee plan (platform_monthly)');

  // Effective-dated informational Meta rate cards (for cost estimation only - NOT billed by WhatsApp Wiz)
  const existingRateCards = await prisma.metaRateCard.count();
  if (existingRateCards === 0) {
    const effectiveFrom = new Date('2026-01-01T00:00:00.000Z');
    await prisma.metaRateCard.createMany({
      data: [
        { countryCode: '91', countryName: 'India', category: 'MARKETING', rateInr: 0.7846, rateUsd: 0.0094, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (India)' },
        { countryCode: '91', countryName: 'India', category: 'UTILITY', rateInr: 0.1150, rateUsd: 0.0014, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (India)' },
        { countryCode: '91', countryName: 'India', category: 'AUTHENTICATION', rateInr: 0.1150, rateUsd: 0.0014, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (India)' },
        { countryCode: '91', countryName: 'India', category: 'SERVICE', rateInr: 0.0000, rateUsd: 0.0000, effectiveFrom, sourceNote: 'Informational Meta PMP service window estimate' },
        { countryCode: '1', countryName: 'North America (US/CA)', category: 'MARKETING', rateInr: 2.1000, rateUsd: 0.0250, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (US/CA)' },
        { countryCode: '1', countryName: 'North America (US/CA)', category: 'UTILITY', rateInr: 0.3400, rateUsd: 0.0040, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (US/CA)' },
        { countryCode: '1', countryName: 'North America (US/CA)', category: 'AUTHENTICATION', rateInr: 1.1300, rateUsd: 0.0135, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (US/CA)' },
        { countryCode: '1', countryName: 'North America (US/CA)', category: 'SERVICE', rateInr: 0.0000, rateUsd: 0.0000, effectiveFrom, sourceNote: 'Informational Meta PMP service window estimate' },
        { countryCode: '44', countryName: 'United Kingdom', category: 'MARKETING', rateInr: 4.4400, rateUsd: 0.0529, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (UK)' },
        { countryCode: '44', countryName: 'United Kingdom', category: 'UTILITY', rateInr: 1.8500, rateUsd: 0.0220, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (UK)' },
        { countryCode: '44', countryName: 'United Kingdom', category: 'AUTHENTICATION', rateInr: 3.0000, rateUsd: 0.0358, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (UK)' },
        { countryCode: '44', countryName: 'United Kingdom', category: 'SERVICE', rateInr: 0.0000, rateUsd: 0.0000, effectiveFrom, sourceNote: 'Informational Meta PMP service window estimate' },
        { countryCode: '971', countryName: 'United Arab Emirates', category: 'MARKETING', rateInr: 2.8500, rateUsd: 0.0340, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (UAE)' },
        { countryCode: '971', countryName: 'United Arab Emirates', category: 'UTILITY', rateInr: 1.3200, rateUsd: 0.0157, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (UAE)' },
        { countryCode: '971', countryName: 'United Arab Emirates', category: 'AUTHENTICATION', rateInr: 1.3200, rateUsd: 0.0157, effectiveFrom, sourceNote: 'Informational Meta PMP rate card (UAE)' },
        { countryCode: '971', countryName: 'United Arab Emirates', category: 'SERVICE', rateInr: 0.0000, rateUsd: 0.0000, effectiveFrom, sourceNote: 'Informational Meta PMP service window estimate' },
        { countryCode: 'GLOBAL', countryName: 'Rest of World (Fallback)', category: 'MARKETING', rateInr: 5.0000, rateUsd: 0.0600, effectiveFrom, sourceNote: 'Fallback informational estimate' },
        { countryCode: 'GLOBAL', countryName: 'Rest of World (Fallback)', category: 'UTILITY', rateInr: 1.5000, rateUsd: 0.0180, effectiveFrom, sourceNote: 'Fallback informational estimate' },
        { countryCode: 'GLOBAL', countryName: 'Rest of World (Fallback)', category: 'AUTHENTICATION', rateInr: 2.5000, rateUsd: 0.0300, effectiveFrom, sourceNote: 'Fallback informational estimate' },
        { countryCode: 'GLOBAL', countryName: 'Rest of World (Fallback)', category: 'SERVICE', rateInr: 0.0000, rateUsd: 0.0000, effectiveFrom, sourceNote: 'Fallback informational estimate' },
      ],
    });
    console.log('Seeded informational Meta rate cards');
  }

  console.log('Seed completed.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
