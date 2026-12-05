import PDFDocument from 'pdfkit';

const NAVY = '#0B2545';
const GREY = '#5B6575';
const LINE = '#D9DEE7';

export const inr = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `Rs. ${Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function toBuffer(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

function header(doc: PDFKit.PDFDocument, orgName: string, title: string, subtitle: string, isDemo: boolean) {
  doc.rect(0, 0, doc.page.width, 70).fill(NAVY);
  doc.fillColor('#FFFFFF').fontSize(16).font('Helvetica-Bold').text(orgName, 40, 22);
  doc.fontSize(9).font('Helvetica').text('ALL INDIA ELEVATORS COMPANY — Elevator Business Operating System', 40, 44);
  doc.fontSize(14).font('Helvetica-Bold').text(title, 300, 22, { width: doc.page.width - 340, align: 'right' });
  doc.fontSize(9).font('Helvetica').text(subtitle, 300, 44, { width: doc.page.width - 340, align: 'right' });
  if (isDemo) {
    doc.save().fillColor('#C0392B').fontSize(9).text('DEMO DATA — NOT A REAL DOCUMENT', 40, 78).restore();
  }
  doc.fillColor('#000000').moveDown(2);
  doc.y = 100;
}

function table(doc: PDFKit.PDFDocument, cols: { label: string; width: number; align?: 'left' | 'right' }[], data: string[][]) {
  const x0 = 40;
  let y = doc.y;
  const drawRow = (cells: string[], bold: boolean) => {
    let x = x0;
    const heights = cells.map((c, i) => doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5).heightOfString(c, { width: cols[i].width - 8 }));
    const h = Math.max(...heights, 12) + 6;
    if (y + h > doc.page.height - 60) {
      doc.addPage();
      y = 50;
    }
    cells.forEach((c, i) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5).fillColor(bold ? NAVY : '#111111')
        .text(c, x + 4, y + 3, { width: cols[i].width - 8, align: cols[i].align ?? 'left' });
      x += cols[i].width;
    });
    y += h;
    doc.moveTo(x0, y).lineTo(x0 + cols.reduce((a, c) => a + c.width, 0), y).strokeColor(LINE).lineWidth(0.5).stroke();
  };
  drawRow(cols.map((c) => c.label), true);
  for (const r of data) drawRow(r, false);
  doc.y = y + 10;
  doc.x = x0;
}

function kv(doc: PDFKit.PDFDocument, pairs: [string, string][], x = 40, width = 250) {
  for (const [k, v] of pairs) {
    const y = doc.y;
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor(GREY).text(k, x, y, { width: 110 });
    doc.font('Helvetica').fillColor('#111111').text(v || '—', x + 112, y, { width: width - 112 });
    doc.moveDown(0.25);
  }
}

export interface QuotationPdfData {
  orgName: string;
  isDemo: boolean;
  number: string;
  version_no: number;
  status: string;
  title: string;
  date: string;
  valid_until: string | null;
  customer: { name: string; address?: string | null; city?: string | null; phone?: string | null; email?: string | null };
  site: string | null;
  specs: { label: string; value: string }[];
  lines: { category: string; description: string; quantity: number; unit_price: number; amount: number }[];
  subtotal: number;
  discount_amount: number;
  tax_breakdown: { rate: number; taxable: number; tax: number }[];
  total: number;
  schedule: { name: string; percentage: number; amount: number }[];
  delivery_weeks: number | null;
  installation_weeks: number | null;
  warranty_months: number | null;
  exclusions: string | null;
  terms: string | null;
  special_conditions: string | null;
}

export async function quotationPdf(d: QuotationPdfData): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `${d.number} v${d.version_no}`, Author: d.orgName } });
  header(doc, d.orgName, 'QUOTATION', `${d.number} · Version ${d.version_no} · ${d.status.toUpperCase()}`, d.isDemo);
  const top = doc.y;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text('Customer', 40, top);
  doc.moveDown(0.3);
  kv(doc, [['Name', d.customer.name], ['Address', [d.customer.address, d.customer.city].filter(Boolean).join(', ')], ['Phone', d.customer.phone ?? ''], ['Email', d.customer.email ?? ''], ['Site', d.site ?? '']]);
  const afterLeft = doc.y;
  doc.y = top;
  doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text('Quotation', 320, top);
  doc.moveDown(0.3);
  kv(doc, [['Subject', d.title], ['Date', d.date], ['Valid until', d.valid_until ?? 'On issue'], ['Delivery', d.delivery_weeks ? `${d.delivery_weeks} weeks` : ''],
    ['Installation', d.installation_weeks ? `${d.installation_weeks} weeks` : ''], ['Warranty', d.warranty_months ? `${d.warranty_months} months` : '']], 320, 235);
  doc.y = Math.max(afterLeft, doc.y) + 10;
  doc.x = 40;
  doc.font('Helvetica-Bold').fontSize(11).fillColor(NAVY).text('Technical specification');
  doc.moveDown(0.3);
  table(doc, [{ label: 'Parameter', width: 200 }, { label: 'Specification', width: 315 }], d.specs.map((s) => [s.label, s.value]));
  doc.font('Helvetica-Bold').fontSize(11).fillColor(NAVY).text('Commercial offer');
  doc.moveDown(0.3);
  table(doc, [{ label: 'Category', width: 85 }, { label: 'Description', width: 200 }, { label: 'Qty', width: 40, align: 'right' }, { label: 'Unit price', width: 95, align: 'right' }, { label: 'Amount', width: 95, align: 'right' }],
    d.lines.map((l) => [l.category, l.description, String(l.quantity), inr(l.unit_price), inr(l.amount)]));
  const totals: [string, string][] = [['Subtotal', inr(d.subtotal)]];
  if (d.discount_amount > 0) totals.push(['Discount', `- ${inr(d.discount_amount)}`]);
  for (const t of d.tax_breakdown) totals.push([`Tax @ ${t.rate}% on ${inr(t.taxable)}`, inr(t.tax)]);
  totals.push(['TOTAL', inr(d.total)]);
  for (const [k, v] of totals) {
    const y = doc.y;
    const bold = k === 'TOTAL';
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 11 : 9).fillColor(bold ? NAVY : '#111111').text(k, 300, y, { width: 150, align: 'right' });
    doc.text(v, 455, y, { width: 100, align: 'right' });
    doc.moveDown(0.2);
  }
  doc.moveDown(0.8);
  doc.x = 40;
  doc.font('Helvetica-Bold').fontSize(11).fillColor(NAVY).text('Payment schedule');
  doc.moveDown(0.3);
  table(doc, [{ label: 'Milestone', width: 300 }, { label: '%', width: 60, align: 'right' }, { label: 'Amount', width: 155, align: 'right' }],
    d.schedule.map((s) => [s.name, `${s.percentage}%`, inr(s.amount)]));
  for (const [title, body] of [['Exclusions', d.exclusions], ['Special conditions', d.special_conditions], ['Terms and conditions', d.terms]] as const) {
    if (!body) continue;
    doc.font('Helvetica-Bold').fontSize(10).fillColor(NAVY).text(title);
    doc.font('Helvetica').fontSize(8.5).fillColor('#111111').text(body, { width: 515 });
    doc.moveDown(0.6);
  }
  doc.moveDown(1);
  doc.font('Helvetica').fontSize(8).fillColor(GREY).text('This quotation is system-generated. Acceptance is recorded electronically with the accepting party\'s name and timestamp.', { width: 515 });
  return toBuffer(doc);
}

export async function simplePdf(opts: {
  orgName: string;
  isDemo: boolean;
  title: string;
  subtitle: string;
  sections: ({ heading: string; pairs: [string, string][] } | { heading: string; columns: { label: string; width: number; align?: 'left' | 'right' }[]; rows: string[][] })[];
  footer?: string;
}): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 40, layout: 'portrait' });
  header(doc, opts.orgName, opts.title, opts.subtitle, opts.isDemo);
  for (const s of opts.sections) {
    doc.x = 40;
    doc.font('Helvetica-Bold').fontSize(11).fillColor(NAVY).text(s.heading);
    doc.moveDown(0.3);
    if ('pairs' in s) kv(doc, s.pairs, 40, 515);
    else table(doc, s.columns, s.rows);
    doc.moveDown(0.6);
  }
  if (opts.footer) doc.font('Helvetica').fontSize(8).fillColor(GREY).text(opts.footer, 40, doc.y, { width: 515 });
  return toBuffer(doc);
}
