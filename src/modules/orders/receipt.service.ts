import PDFDocument from 'pdfkit';
import { Response } from 'express';

export interface ReceiptPayload {
  orderId: string;
  transactionId: string;
  method: string;
  paidAt: Date;
  buyerName: string;
  buyerEmail: string;
  sellerName: string;
  sellerEmail: string;
  shippingAddress: {
    fullName: string;
    phone: string;
    street: string;
    area?: string;
    city: string;
  };
  itemTitle: string;
  itemCondition: string;
  amount: number;
  isRefunded?: boolean;
  refundedAt?: Date | null;
  refundReason?: string;
  refundTransactionId?: string;
}

export function streamOrderReceiptPdf(res: Response, data: ReceiptPayload) {
  const doc = new PDFDocument({ size: 'A4', margin: 48 });
  const isRefunded = Boolean(data.isRefunded);
  const filePrefix = isRefunded ? 'bechedaw-refund' : 'bechedaw-receipt';
  const headerColor = isRefunded ? '#7F1D1D' : '#0E5A46';
  const accentTextColor = isRefunded ? '#FECACA' : '#D1FAE5';
  const badgeText = isRefunded ? 'REFUND RECEIPT' : 'PAID RECEIPT';
  const statusText = isRefunded ? 'REFUNDED' : 'VERIFIED PAID';
  const totalBoxBg = isRefunded ? '#FEF2F2' : '#E6F2EE';
  const totalLabel = isRefunded ? 'TOTAL REFUNDED' : 'TOTAL PAID';

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${filePrefix}-${data.orderId.slice(-8)}.pdf"`,
  );

  doc.pipe(res);

  // Brand Header Band
  doc.rect(0, 0, doc.page.width, 96).fill(headerColor);
  doc.fillColor('#FFFFFF').fontSize(24).font('Helvetica-Bold').text('Bechedaw.com', 48, 30);
  doc
    .fillColor(accentTextColor)
    .fontSize(10)
    .font('Helvetica')
    .text(
      isRefunded
        ? 'Verified Community Buy & Sell Marketplace — Official Refund Memo'
        : 'Verified Community Buy & Sell Marketplace — Official Payment Receipt',
      48,
      60,
    );

  doc
    .fillColor('#FFFFFF')
    .fontSize(12)
    .font('Helvetica-Bold')
    .text(badgeText, doc.page.width - 180, 38, { width: 132, align: 'right' });

  doc.moveDown(3);

  // Meta Info Box
  const metaY = 122;
  const metaHeight = isRefunded ? 98 : 78;
  doc.roundedRect(48, metaY, doc.page.width - 96, metaHeight, 8).fillAndStroke('#F7F5F0', '#E4DFD4');
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold');
  doc.text('Order ID:', 64, metaY + 14);
  doc.text(isRefunded ? 'Original TXN:' : 'Transaction ID:', 64, metaY + 34);
  doc.text('Payment Method:', 64, metaY + 54);
  if (isRefunded) {
    doc.text('Refund Ref:', 64, metaY + 74);
  }

  doc.font('Helvetica').fillColor('#5B645F');
  doc.text(data.orderId, 175, metaY + 14);
  doc.text(data.transactionId, 175, metaY + 34);
  doc.text(data.method.toUpperCase(), 175, metaY + 54);
  if (isRefunded) {
    doc.fillColor('#7F1D1D').font('Helvetica-Bold').text(data.refundTransactionId || `REF-${data.orderId.slice(-8).toUpperCase()}`, 175, metaY + 74);
  }

  doc.font('Helvetica-Bold').fillColor('#141917');
  doc.text('Paid Date:', 355, metaY + 14);
  doc.text('Status:', 355, metaY + 34);
  if (isRefunded) {
    doc.text('Refunded:', 355, metaY + 54);
  }
  doc.font('Helvetica').fillColor('#5B645F');
  doc.text(data.paidAt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }), 420, metaY + 14);
  doc.fillColor(headerColor).font('Helvetica-Bold').text(statusText, 420, metaY + 34);
  if (isRefunded) {
    const rDate = data.refundedAt || new Date();
    doc.fillColor('#5B645F').font('Helvetica').text(
      rDate.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
      420,
      metaY + 54,
    );
  }

  // Buyer & Seller Columns
  const partyY = isRefunded ? 244 : 224;
  doc.fillColor(headerColor).fontSize(11).font('Helvetica-Bold').text('BUYER & SHIPPING', 48, partyY);
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold').text(data.buyerName, 48, partyY + 18);
  doc.fillColor('#5B645F').font('Helvetica').text(data.buyerEmail, 48, partyY + 33);
  doc.text(
    `${data.shippingAddress.street}${data.shippingAddress.area ? `, ${data.shippingAddress.area}` : ''}, ${data.shippingAddress.city}`,
    48,
    partyY + 48,
    { width: 225 },
  );
  doc.text(`Phone: ${data.shippingAddress.phone}`, 48, partyY + 76);

  doc.fillColor(headerColor).fontSize(11).font('Helvetica-Bold').text('VERIFIED SELLER', 320, partyY);
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold').text(data.sellerName, 320, partyY + 18);
  doc.fillColor('#5B645F').font('Helvetica').text(data.sellerEmail, 320, partyY + 33);

  // Item Table
  const tableY = isRefunded ? 355 : 335;
  doc.rect(48, tableY, doc.page.width - 96, 28).fill('#10211B');
  doc.fillColor('#FFFFFF').fontSize(10).font('Helvetica-Bold');
  doc.text('ITEM DESCRIPTION', 60, tableY + 9);
  doc.text('CONDITION', 330, tableY + 9);
  doc.text('AMOUNT (BDT)', 430, tableY + 9, { width: 105, align: 'right' });

  doc.rect(48, tableY + 28, doc.page.width - 96, 52).fillAndStroke('#FFFFFF', '#E4DFD4');
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold').text(data.itemTitle, 60, tableY + 42, { width: 255 });
  doc.fillColor('#5B645F').font('Helvetica').text(data.itemCondition.toUpperCase(), 330, tableY + 42);
  doc
    .fillColor(headerColor)
    .font('Helvetica-Bold')
    .text(`BDT ${data.amount.toLocaleString('en-IN')}`, 430, tableY + 42, { width: 105, align: 'right' });

  // Refund Reason Note (if refunded)
  if (isRefunded && data.refundReason) {
    const reasonY = tableY + 96;
    doc.roundedRect(48, reasonY, 255, 48, 8).fillAndStroke('#FEF2F2', '#FECACA');
    doc.fillColor('#7F1D1D').fontSize(8.5).font('Helvetica-Bold').text('REFUND REASON', 60, reasonY + 10);
    doc.fillColor('#450A0A').fontSize(9).font('Helvetica').text(data.refundReason, 60, reasonY + 23, { width: 230, height: 22 });
  }

  // Total Row
  const totalY = tableY + 96;
  doc.roundedRect(320, totalY, doc.page.width - 368, 44, 8).fill(totalBoxBg);
  doc
    .fillColor('#141917')
    .fontSize(isRefunded ? 9.5 : 10.5)
    .font('Helvetica-Bold')
    .text(totalLabel, 332, totalY + 16, { width: 102, lineBreak: false });
  doc
    .fillColor(headerColor)
    .fontSize(12.5)
    .font('Helvetica-Bold')
    .text(`BDT ${data.amount.toLocaleString('en-IN')}`, 428, totalY + 14, { width: 108, align: 'right' });

  // Footer Note
  doc
    .fillColor('#5B645F')
    .fontSize(9)
    .font('Helvetica')
    .text(
      isRefunded
        ? 'This official refund memo was generated electronically by Bechedaw.com after administrator approval. Keep this document for your refund tracking and records.'
        : 'This receipt was generated electronically by Bechedaw.com after server-side payment verification. Keep this document for order tracking and buyer protection.',
      48,
      doc.page.height - 90,
      { width: doc.page.width - 96, align: 'center' },
    );

  doc.end();
}

export interface BrandPromoReceiptPayload {
  promotionId: string;
  transactionId: string;
  brandName: string;
  planKey: string;
  durationDays: number;
  amount: number;
  sellerName: string;
  sellerEmail: string;
  startsAt: Date;
  expiresAt: Date;
  paidAt: Date;
}

export function streamBrandPromoReceiptPdf(res: Response, data: BrandPromoReceiptPayload) {
  const doc = new PDFDocument({ size: 'A4', margin: 48 });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="bechedaw-promo-${data.promotionId.slice(-8)}.pdf"`,
  );

  doc.pipe(res);

  // Brand Header Band
  doc.rect(0, 0, doc.page.width, 96).fill('#0E5A46');
  doc.fillColor('#FFFFFF').fontSize(24).font('Helvetica-Bold').text('Bechedaw.com', 48, 30);
  doc
    .fillColor('#D1FAE5')
    .fontSize(10)
    .font('Helvetica')
    .text('Homepage Brand Marquee Subscription — Official Payment Receipt', 48, 60);

  doc
    .fillColor('#F6CA70')
    .fontSize(11)
    .font('Helvetica-Bold')
    .text('PROMO RECEIPT', doc.page.width - 180, 38, { width: 132, align: 'right' });

  // Meta Info Box
  const metaY = 122;
  doc.roundedRect(48, metaY, doc.page.width - 96, 84, 8).fillAndStroke('#F7F5F0', '#E4DFD4');
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold');
  doc.text('Subscription ID:', 64, metaY + 14);
  doc.text('Transaction ID:', 64, metaY + 36);
  doc.text('Payment Method:', 64, metaY + 58);

  doc.font('Helvetica').fillColor('#5B645F');
  doc.text(data.promotionId, 175, metaY + 14);
  doc.text(data.transactionId, 175, metaY + 36);
  doc.text('STRIPE (CARD)', 175, metaY + 58);

  doc.font('Helvetica-Bold').fillColor('#141917');
  doc.text('Paid On:', 360, metaY + 14);
  doc.text('Status:', 360, metaY + 36);
  doc.font('Helvetica').fillColor('#5B645F');
  doc.text(
    data.paidAt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
    420,
    metaY + 14,
  );
  doc.fillColor('#0E5A46').font('Helvetica-Bold').text('VERIFIED PAID', 420, metaY + 36);

  // Seller & Schedule Columns
  const partyY = 230;
  doc.fillColor('#0E5A46').fontSize(11).font('Helvetica-Bold').text('BILLED TO SELLER', 48, partyY);
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold').text(data.sellerName, 48, partyY + 18);
  doc.fillColor('#5B645F').font('Helvetica').text(data.sellerEmail, 48, partyY + 34);
  doc.text(`Display Brand: ${data.brandName}`, 48, partyY + 52);

  doc.fillColor('#0E5A46').fontSize(11).font('Helvetica-Bold').text('SPOTLIGHT WINDOW', 320, partyY);
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold').text(`${data.durationDays} Day(s) Active`, 320, partyY + 18);
  doc
    .fillColor('#5B645F')
    .font('Helvetica')
    .text(`Start: ${data.startsAt.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`, 320, partyY + 34);
  doc.text(
    `Expires: ${data.expiresAt.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}`,
    320,
    partyY + 50,
  );

  // Line Item Table
  const tableY = 326;
  doc.rect(48, tableY, doc.page.width - 96, 28).fill('#0E5A46');
  doc.fillColor('#FFFFFF').fontSize(10).font('Helvetica-Bold');
  doc.text('DESCRIPTION', 64, tableY + 9);
  doc.text('DURATION', 330, tableY + 9);
  doc.text('AMOUNT (BDT)', doc.page.width - 158, tableY + 9, { width: 100, align: 'right' });

  doc.rect(48, tableY + 28, doc.page.width - 96, 48).stroke('#E4DFD4');
  doc.fillColor('#141917').fontSize(10.5).font('Helvetica-Bold');
  doc.text(`Brand Marquee Promotion — ${data.brandName}`, 64, tableY + 42, { width: 255 });
  doc.font('Helvetica').fillColor('#5B645F');
  doc.text(`${data.durationDays} Day(s) (${data.planKey.toUpperCase()})`, 330, tableY + 44);
  doc
    .fillColor('#141917')
    .font('Helvetica-Bold')
    .text(`BDT ${data.amount.toLocaleString()}`, doc.page.width - 158, tableY + 44, {
      width: 100,
      align: 'right',
    });

  // Total Band
  const totalY = tableY + 96;
  doc.roundedRect(doc.page.width - 258, totalY, 210, 44, 6).fill('#E8F5F0');
  doc.fillColor('#0E5A46').fontSize(11).font('Helvetica-Bold').text('TOTAL PAID', doc.page.width - 242, totalY + 15);
  doc
    .fillColor('#0E5A46')
    .fontSize(14)
    .font('Helvetica-Bold')
    .text(`BDT ${data.amount.toLocaleString()}`, doc.page.width - 160, totalY + 13, {
      width: 98,
      align: 'right',
    });

  // Footer note
  doc
    .fillColor('#7B8782')
    .fontSize(9)
    .font('Helvetica')
    .text(
      'This brand promotion automatically expires at the end of the spotlight window listed above. Thank you for promoting with Bechedaw.com!',
      48,
      doc.page.height - 96,
      { align: 'center', width: doc.page.width - 96 },
    );

  doc.end();
}
