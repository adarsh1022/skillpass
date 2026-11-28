import QRCode from 'qrcode';
import type { Prisma } from '../../generated/prisma';

type CertificateRow = Prisma.CertificateGetPayload<object>;

/** The URL inside the QR code: the public verify page, with the possession code (ADR-014). */
export function verifyUrl(baseUrl: string, c: Pick<CertificateRow, 'certificateNumber' | 'verificationCode'>): string {
  return `${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(c.certificateNumber)}?code=${encodeURIComponent(c.verificationCode)}`;
}

/**
 * Render the certificate PDF on demand from the database row. Generation is a pure function of
 * committed data, so there is no half-written file to recover after a crash and the same
 * certificate version always renders the same content (moment M5).
 * pdfkit 0.21 is loaded with import(): its fontkit dependency is ESM-only.
 */
export async function renderCertificatePdf(c: CertificateRow, baseUrl: string): Promise<Buffer> {
  const { default: PDFDocument } = await import('pdfkit');
  const url = verifyUrl(baseUrl, c);
  const qr = await QRCode.toBuffer(url, { errorCorrectionLevel: 'M', margin: 1, width: 360 });

  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margin: 48,
    info: { Title: `SkillPass certificate ${c.certificateNumber}`, Author: 'Navodaya Skills Mission', Subject: c.courseName },
  });
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const W = doc.page.width;
  const H = doc.page.height;
  doc.lineWidth(3).strokeColor('#1f3a5f').rect(24, 24, W - 48, H - 48).stroke();
  doc.lineWidth(1).rect(32, 32, W - 64, H - 64).stroke();

  doc.fillColor('#1f3a5f').font('Helvetica-Bold').fontSize(14).text('NAVODAYA SKILLS MISSION', 0, 64, { align: 'center' });
  doc.font('Helvetica').fontSize(30).text('Certificate of Skill', 0, 92, { align: 'center' });
  doc.fillColor('#333').fontSize(13).text('This is to certify that', 0, 150, { align: 'center' });
  doc.font('Helvetica-Bold').fontSize(28).fillColor('#000').text(c.holderName, 0, 174, { align: 'center' });
  doc.font('Helvetica').fontSize(13).fillColor('#333').text(`Enrollment ${c.enrollmentNo}  ·  ${c.trainingCenterName}`, 0, 216, { align: 'center' });
  doc.text('has successfully completed and qualified in', 0, 246, { align: 'center' });
  doc.font('Helvetica-Bold').fontSize(20).fillColor('#1f3a5f').text(`${c.courseName} (${c.courseCode})`, 0, 270, { align: 'center' });

  doc.font('Helvetica').fontSize(11).fillColor('#333');
  doc.text(`Certificate number: ${c.certificateNumber}`, 72, H - 150);
  doc.text(`Issued: ${c.issuedAt.toISOString().slice(0, 10)}`, 72, H - 132);
  doc.text(`Batch: ${c.batchCode}  ·  Qualifying rules version ${c.ruleSetVersion}`, 72, H - 114);
  if (c.issuanceReason !== 'INITIAL') doc.text(`Issued as a ${c.issuanceReason.toLowerCase()} of an earlier certificate`, 72, H - 96);
  doc.fontSize(9).fillColor('#555').text('Scan the QR code or visit the verification page to check this certificate is genuine.', 72, H - 74, { width: 420 });

  doc.image(qr, W - 72 - 130, H - 72 - 150, { width: 130 });
  doc.fontSize(8).fillColor('#555').text('Verify', W - 72 - 130, H - 72 - 16, { width: 130, align: 'center' });

  if (c.status !== 'ISSUED') {
    // A stale copy of a revoked or replaced certificate must never look genuine (N4).
    doc.save().rotate(-20, { origin: [W / 2, H / 2] });
    doc.font('Helvetica-Bold').fontSize(72).fillColor('#c0392b').opacity(0.35);
    doc.text(c.status === 'REVOKED' ? 'CANCELLED' : 'REPLACED', 0, H / 2 - 40, { align: 'center' });
    doc.restore();
  }

  doc.end();
  return done;
}
