import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import PDFDocument = require('pdfkit');

export interface InvoicePdfInput {
  invoiceNumber: string;
  invoiceType: string;
  status: string;
  issuedAt: Date;
  paidAt?: Date | null;
  currency: string;
  subtotal: number;
  gstRate?: number | null;
  cgst: number;
  sgst: number;
  igst: number;
  tax: number;
  total: number;
  customerGstin?: string | null;
  billingName?: string | null;
  billingAddress?: string | null;
  razorpayPaymentId?: string | null;
  organizationName: string;
  planName?: string | null;
  billingInterval?: string | null;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  lineItems?: Array<{
    description?: string;
    quantity?: number;
    unitPrice?: number;
    amount?: number;
    sacCode?: string;
  }> | null;
}

@Injectable()
export class InvoicePdfService {
  constructor(private config: ConfigService) {}

  private formatInr(amount: number, currency = 'INR'): string {
    const prefix = currency === 'INR' ? 'INR ' : `${currency} `;
    return `${prefix}${Number(amount || 0).toFixed(2)}`;
  }

  private formatDate(d?: Date | null): string {
    if (!d) return '-';
    return new Date(d).toISOString().slice(0, 10);
  }

  async generatePdfBuffer(invoice: InvoicePdfInput): Promise<Buffer> {
    const sellerName = this.config.get<string>(
      'SELLER_LEGAL_NAME',
      'Talelight Media Private Limited (Tale Talk)',
    );
    const sellerGstin = this.config.get<string>('SELLER_GSTIN', 'UNREGISTERED / PROVISIONAL');
    const sellerState = this.config.get<string>('SELLER_STATE', 'Gujarat (24)');
    const sellerAddress = this.config.get<string>(
      'SELLER_ADDRESS',
      'A-502, Krishna Complex, Premchand Nagar Road, Satellite, Ahmedabad, Gujarat-380015 | Support: mail@talelightmedia.in | +91 76239 83591',
    );

    return new Promise((resolve, reject) => {
      const doc = new PDFDocument({ size: 'A4', margin: 48 });
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      // Header
      doc
        .fontSize(20)
        .fillColor('#0f172a')
        .text('TAX INVOICE', { align: 'left' })
        .fontSize(10)
        .fillColor('#475569')
        .text('SaaS Software Subscription Invoice (Excludes Direct Meta WhatsApp Messaging Charges)')
        .moveDown(0.75);

      // Seller & Invoice Meta
      const topY = doc.y;
      doc
        .fontSize(10)
        .fillColor('#0f172a')
        .text(sellerName, 48, topY, { continued: false })
        .fontSize(9)
        .fillColor('#475569')
        .text(`GSTIN: ${sellerGstin}`)
        .text(`State: ${sellerState}`)
        .text(sellerAddress, { width: 250 });

      doc
        .fontSize(9)
        .fillColor('#0f172a')
        .text(`Invoice No: ${invoice.invoiceNumber}`, 330, topY, { align: 'right' })
        .text(`Issue Date: ${this.formatDate(invoice.issuedAt)}`, 330, doc.y, { align: 'right' })
        .text(`Status: ${(invoice.status || 'paid').toUpperCase()}`, 330, doc.y, { align: 'right' })
        .text(`SAC Code: 998314`, 330, doc.y, { align: 'right' });

      if (invoice.razorpayPaymentId) {
        doc.text(`Payment Ref: ${invoice.razorpayPaymentId}`, 330, doc.y, { align: 'right' });
      }

      doc.moveDown(1.5);
      doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor('#cbd5e1').stroke();
      doc.moveDown(0.8);

      // Bill To
      doc
        .fontSize(9)
        .fillColor('#64748b')
        .text('BILL TO')
        .fontSize(11)
        .fillColor('#0f172a')
        .text(invoice.billingName || invoice.organizationName)
        .fontSize(9)
        .fillColor('#475569');

      if (invoice.customerGstin) {
        doc.text(`Customer GSTIN: ${invoice.customerGstin}`);
      }
      if (invoice.billingAddress) {
        doc.text(invoice.billingAddress);
      }
      if (invoice.periodStart || invoice.periodEnd) {
        doc.text(
          `Billing Period: ${this.formatDate(invoice.periodStart)} to ${this.formatDate(invoice.periodEnd)}`,
        );
      }

      doc.moveDown(1.2);

      // Table Header
      const tableY = doc.y;
      doc.rect(48, tableY, 499, 22).fill('#f1f5f9');
      doc
        .fillColor('#0f172a')
        .fontSize(9)
        .text('Description', 56, tableY + 7, { width: 280 })
        .text('Qty', 345, tableY + 7, { width: 45, align: 'right' })
        .text('Amount', 410, tableY + 7, { width: 128, align: 'right' });

      let rowY = tableY + 30;
      const items =
        Array.isArray(invoice.lineItems) && invoice.lineItems.length > 0
          ? invoice.lineItems
          : [
              {
                description:
                  invoice.planName
                    ? `Tale Talk SaaS Subscription - ${invoice.planName} (${invoice.billingInterval || 'recurring'})`
                    : 'Tale Talk SaaS Platform Charge',
                quantity: 1,
                amount: invoice.subtotal,
              },
            ];

      for (const item of items) {
        doc
          .fillColor('#1e293b')
          .fontSize(9)
          .text(item.description || 'SaaS Subscription', 56, rowY, { width: 280 })
          .text(String(item.quantity ?? 1), 345, rowY, { width: 45, align: 'right' })
          .text(this.formatInr(Number(item.amount ?? invoice.subtotal), invoice.currency), 410, rowY, {
            width: 128,
            align: 'right',
          });
        rowY += 22;
      }

      doc.moveTo(48, rowY + 4).lineTo(547, rowY + 4).strokeColor('#e2e8f0').stroke();
      rowY += 16;

      // Totals breakdown
      const addTotalRow = (label: string, value: string, bold = false) => {
        doc
          .fontSize(bold ? 11 : 9)
          .fillColor(bold ? '#0f172a' : '#475569')
          .text(label, 310, rowY, { width: 110, align: 'right' })
          .text(value, 425, rowY, { width: 115, align: 'right' });
        rowY += bold ? 22 : 16;
      };

      addTotalRow('Taxable Subtotal:', this.formatInr(invoice.subtotal, invoice.currency));
      if (invoice.igst > 0) {
        addTotalRow(
          `IGST (${Number(invoice.gstRate ?? 18)}%):`,
          this.formatInr(invoice.igst, invoice.currency),
        );
      } else {
        const halfRate = Number(invoice.gstRate ?? 18) / 2;
        addTotalRow(
          `CGST (${halfRate}%):`,
          this.formatInr(invoice.cgst, invoice.currency),
        );
        addTotalRow(
          `SGST (${halfRate}%):`,
          this.formatInr(invoice.sgst, invoice.currency),
        );
      }
      addTotalRow('Total Paid:', this.formatInr(invoice.total, invoice.currency), true);

      doc.moveDown(2);
      doc
        .fontSize(8)
        .fillColor('#64748b')
        .text(
          'Important Notice: This tax invoice covers Tale Talk (Talelight Media Private Limited) SaaS software subscription access only. WhatsApp Cloud API conversation/template messaging fees are billed directly by Meta Platforms, Inc. to your own connected WhatsApp Business Account.',
          48,
          rowY + 28,
          { width: 499 },
        );

      doc.end();
    });
  }
}
