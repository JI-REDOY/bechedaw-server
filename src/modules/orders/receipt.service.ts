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
}

export function streamOrderReceiptPdf(res: Response, data: ReceiptPayload) {
  const doc = new PDFDocument({ size: 'A4', margin: 48 });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="bechedaw-receipt-${data.orderId.slice(-8)}.pdf"`,
  );

  doc.pipe(res);

  // Brand Header Band
  doc.rect(0, 0, doc.page.width, 96).fill('#0E5A46');
  doc.fillColor('#FFFFFF').fontSize(24).font('Helvetica-Bold').text('Bechedaw.com', 48, 30);
  doc
    .fillColor('#D1FAE5')
    .fontSize(10)
    .font('Helvetica')
    .text('Verified Community Buy & Sell Marketplace — Official Payment Receipt', 48, 60);

  doc
    .fillColor('#FFFFFF')
    .fontSize(12)
    .font('Helvetica-Bold')
    .text('PAID RECEIPT', doc.page.width - 170, 38, { width: 122, align: 'right' });

  doc.moveDown(3);

  // Meta Info Box
  const metaY = 122;
  doc.roundedRect(48, metaY, doc.page.width - 96, 78, 8).fillAndStroke('#F7F5F0', '#E4DFD4');
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold');
  doc.text('Order ID:', 64, metaY + 14);
  doc.text('Transaction ID:', 64, metaY + 34);
  doc.text('Payment Method:', 64, metaY + 54);

  doc.font('Helvetica').fillColor('#5B645F');
  doc.text(data.orderId, 175, metaY + 14);
  doc.text(data.transactionId, 175, metaY + 34);
  doc.text(data.method.toUpperCase(), 175, metaY + 54);

  doc.font('Helvetica-Bold').fillColor('#141917');
  doc.text('Date:', 360, metaY + 14);
  doc.text('Status:', 360, metaY + 34);
  doc.font('Helvetica').fillColor('#5B645F');
  doc.text(data.paidAt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }), 420, metaY + 14);
  doc.fillColor('#0E5A46').font('Helvetica-Bold').text('VERIFIED PAID', 420, metaY + 34);

  // Buyer & Seller Columns
  const partyY = 224;
  doc.fillColor('#0E5A46').fontSize(11).font('Helvetica-Bold').text('BUYER & SHIPPING', 48, partyY);
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold').text(data.buyerName, 48, partyY + 18);
  doc.fillColor('#5B645F').font('Helvetica').text(data.buyerEmail, 48, partyY + 33);
  doc.text(
    `${data.shippingAddress.street}${data.shippingAddress.area ? `, ${data.shippingAddress.area}` : ''}, ${data.shippingAddress.city}`,
    48,
    partyY + 48,
    { width: 225 },
  );
  doc.text(`Phone: ${data.shippingAddress.phone}`, 48, partyY + 76);

  doc.fillColor('#0E5A46').fontSize(11).font('Helvetica-Bold').text('VERIFIED SELLER', 320, partyY);
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold').text(data.sellerName, 320, partyY + 18);
  doc.fillColor('#5B645F').font('Helvetica').text(data.sellerEmail, 320, partyY + 33);

  // Item Table
  const tableY = 335;
  doc.rect(48, tableY, doc.page.width - 96, 28).fill('#10211B');
  doc.fillColor('#FFFFFF').fontSize(10).font('Helvetica-Bold');
  doc.text('ITEM DESCRIPTION', 60, tableY + 9);
  doc.text('CONDITION', 330, tableY + 9);
  doc.text('AMOUNT (BDT)', 430, tableY + 9, { width: 105, align: 'right' });

  doc.rect(48, tableY + 28, doc.page.width - 96, 52).fillAndStroke('#FFFFFF', '#E4DFD4');
  doc.fillColor('#141917').fontSize(10).font('Helvetica-Bold').text(data.itemTitle, 60, tableY + 42, { width: 255 });
  doc.fillColor('#5B645F').font('Helvetica').text(data.itemCondition.toUpperCase(), 330, tableY + 42);
  doc
    .fillColor('#0E5A46')
    .font('Helvetica-Bold')
    .text(`BDT ${data.amount.toLocaleString('en-IN')}`, 430, tableY + 42, { width: 105, align: 'right' });

  // Total Row
  const totalY = tableY + 96;
  doc.roundedRect(320, totalY, doc.page.width - 368, 44, 8).fill('#E6F2EE');
  doc.fillColor('#141917').fontSize(11).font('Helvetica-Bold').text('TOTAL PAID', 336, totalY + 15);
  doc
    .fillColor('#0E5A46')
    .fontSize(14)
    .font('Helvetica-Bold')
    .text(`BDT ${data.amount.toLocaleString('en-IN')}`, 425, totalY + 13, { width: 110, align: 'right' });

  // Footer Note
  doc
    .fillColor('#5B645F')
    .fontSize(9)
    .font('Helvetica')
    .text(
      'This receipt was generated electronically by Bechedaw.com after server-side payment verification. Keep this document for order tracking and buyer protection.',
      48,
      doc.page.height - 90,
      { width: doc.page.width - 96, align: 'center' },
    );

  doc.end();
}
