import { formatARS } from '@ned/shared';
import PDFDocument from 'pdfkit';
import type { LineItemDoc, TotalsDoc } from '../orders/models';
import type { IssuerSnapshot, PartySnapshot, RemitoDoc } from './models';

// 12.3 Documentos PDF: membrete, recuadro con letra, datos del cliente, renglones y totales.
// Remito: dos copias (original y duplicado), leyenda, recuadro de cuenta corriente y firmas.
// Se dibuja igual que la demo (medidas en mm sobre A4) con las fuentes estándar del PDF.

export interface DocData {
  title: string;
  letter: string | null;
  code: string | null;
  legend: string | null;
  number: string;
  date: string;
  issuer: IssuerSnapshot['business'];
  party: { label: string; name: string; lines: string[] };
  meta: [string, string][];
  items: { code: string; desc: string; qty: number; unitCents: number; amountCents: number }[];
  totals: [string, number, boolean?][];
  cc: { previousCents: number; purchaseCents: number; totalCents: number } | null;
  notes: string[];
  signatures: boolean;
  copies: (string | null)[];
  footer: string;
}

const TZ = 'America/Argentina/Buenos_Aires';
export const dateAR = (d: Date | string) => new Intl.DateTimeFormat('es-AR', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(d));
/** Las fuentes estándar del PDF no tienen el signo menos ni algunos guiones tipográficos. */
const plain = (s: string) => s.replace(/\u2212/g, '-').replace(/[\u2009\u202f]/g, ' ');
const money = (c: number) => plain(formatARS(c));

const INK = '#13232B';
const MUTED = '#5B6E76';
const PETROL = '#0E6B74';
const MM = 72 / 25.4;

export function renderDoc(d: DocData, logo: Buffer | null = null): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'A4', margin: 0, autoFirstPage: false, info: { Title: `${d.title} ${d.number}`, Author: d.issuer.name } });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  // T: texto con la línea de base en (x, y) mm, como en la demo.
  const T = (t: string, x: number, y: number, o: { size: number; font?: string; color?: string; align?: 'left' | 'right' | 'center'; width?: number }) => {
    const w = (o.width ?? 120) * MM;
    doc.font(o.font ?? 'Helvetica').fontSize(o.size).fillColor(o.color ?? INK);
    const left = o.align === 'right' ? x * MM - w : o.align === 'center' ? x * MM - w / 2 : x * MM;
    doc.text(plain(t), left, y * MM - o.size * 0.78, { width: w, align: o.align ?? 'left', lineBreak: false });
  };
  const line = (x1: number, y1: number, x2: number, y2: number, color: string, width: number) =>
    doc.moveTo(x1 * MM, y1 * MM).lineTo(x2 * MM, y2 * MM).lineWidth(width).strokeColor(color).stroke();

  const header = (copy: string | null) => {
    doc.addPage();
    doc.rect(0, 0, 210 * MM, 5 * MM).fill(PETROL);
    if (logo) {
      try {
        doc.image(logo, 15 * MM, 12 * MM, { fit: [16 * MM, 16 * MM] });
      } catch {
        logo = null; // formato que el PDF no admite (SVG): se usa el monograma
      }
    }
    if (!logo) {
      doc.roundedRect(15 * MM, 13 * MM, 14 * MM, 14 * MM, 3 * MM).fill(PETROL);
      T('NED', 22, 22, { size: 11, font: 'Helvetica-Bold', color: '#FFFFFF', align: 'center', width: 14 });
    }
    T(d.issuer.name, 33, 18, { size: 15, font: 'Helvetica-Bold', width: 62 });
    const sub = [d.issuer.legalName, d.issuer.address, d.issuer.phone, d.issuer.email].filter(Boolean);
    sub.slice(0, 4).forEach((s, i) => T(s, 33, 23 + i * 4, { size: 8.5, color: MUTED, width: 62 }));
    if (d.letter) {
      doc.rect(98 * MM, 11 * MM, 14 * MM, 14 * MM).lineWidth(0.5 * MM).strokeColor(INK).stroke();
      T(d.letter, 105, 21, { size: 20, font: 'Helvetica-Bold', align: 'center', width: 14 });
      if (d.code) T(`COD. ${d.code}`, 105, 29, { size: 6.5, align: 'center', width: 20 });
    }
    T(d.title, 195, 17, { size: 14, font: 'Helvetica-Bold', align: 'right', width: 80 });
    T(`N° ${d.number}`, 195, 22.5, { size: 10, font: 'Courier', align: 'right', width: 80 });
    const fiscal = [`Fecha: ${d.date}`, [d.issuer.cuit && `CUIT ${d.issuer.cuit}`, d.issuer.iibb && `IIBB ${d.issuer.iibb}`].filter(Boolean).join(' · '), d.issuer.activityStart && `Inicio de actividades: ${dateAR(`${d.issuer.activityStart}T12:00:00-03:00`)}`, d.issuer.ivaCondition].filter(Boolean) as string[];
    fiscal.slice(0, 4).forEach((s, i) => T(s, 195, 27 + i * 4, { size: 8, color: MUTED, align: 'right', width: 80 }));
    line(15, 44, 195, 44, INK, 0.6);
    if (copy) T(copy, 195, 9.5, { size: 8, font: 'Helvetica-Bold', color: PETROL, align: 'right', width: 120 });
  };

  const tableHead = (y: number) => {
    doc.rect(15 * MM, y * MM, 180 * MM, 7 * MM).fill('#E8EEF0');
    const o = { size: 7.5, font: 'Helvetica-Bold', color: MUTED };
    T('CÓD.', 17, y + 4.7, o);
    T('DESCRIPCIÓN', 47, y + 4.7, o);
    T('CANT.', 138, y + 4.7, { ...o, align: 'right', width: 20 });
    T('P. UNIT.', 164, y + 4.7, { ...o, align: 'right', width: 30 });
    T('IMPORTE', 193, y + 4.7, { ...o, align: 'right', width: 30 });
    return y + 7;
  };

  for (const copy of d.copies) {
    header(copy);
    let y = 49;
    if (d.legend) {
      T(d.legend.toUpperCase(), 105, y, { size: 8, color: '#B4610B', align: 'center', width: 180 });
      y += 5;
    }
    // Cliente y datos de la operación.
    doc.rect(15 * MM, y * MM, 180 * MM, 26 * MM).fill('#F3F6F7');
    T(d.party.label.toUpperCase(), 19, y + 5, { size: 7.5, color: MUTED });
    T(d.party.name, 19, y + 10.5, { size: 10.5, font: 'Helvetica-Bold', width: 90 });
    d.party.lines.slice(0, 3).forEach((l, k) => T(l, 19, y + 15 + k * 4, { size: 8, color: '#3C4B52', width: 90 }));
    d.meta.slice(0, 4).forEach(([k, v], i) => T(`${k}: ${v}`, 113, y + 6 + i * 5, { size: 8, color: '#3C4B52', width: 80 }));
    y = tableHead(y + 32);
    for (const i of d.items) {
      doc.font('Helvetica').fontSize(8.5);
      const h = Math.max(7, doc.heightOfString(plain(i.desc), { width: 82 * MM }) / MM + 3);
      if (y + h > 250) {
        header(copy);
        y = tableHead(49);
      }
      T(i.code, 17, y + 4.7, { size: 7.5, font: 'Courier', width: 29 });
      doc.font('Helvetica').fontSize(8.5).fillColor(INK).text(plain(i.desc), 47 * MM, (y + 4.7) * MM - 8.5 * 0.78, { width: 82 * MM });
      T(String(i.qty), 138, y + 4.7, { size: 8.5, align: 'right', width: 20 });
      T(money(i.unitCents), 164, y + 4.7, { size: 8.5, align: 'right', width: 30 });
      T(money(i.amountCents), 193, y + 4.7, { size: 8.5, align: 'right', width: 30 });
      y += h;
      line(15, y, 195, y, '#D5DEE1', 0.2);
    }
    y += 6;
    if (y + 30 > 255) {
      header(copy);
      y = 52;
    }
    const ty = y;
    if (d.cc) {
      doc.rect(15 * MM, (ty - 1) * MM, 80 * MM, 26 * MM).lineWidth(0.4 * MM).strokeColor(PETROL).stroke();
      T('CUENTA CORRIENTE', 19, ty + 4, { size: 8, font: 'Helvetica-Bold', color: PETROL });
      T('Saldo anterior', 19, ty + 10, { size: 8.5 });
      T(money(d.cc.previousCents), 91, ty + 10, { size: 8.5, align: 'right', width: 40 });
      T('Compra del día', 19, ty + 15, { size: 8.5 });
      T(money(d.cc.purchaseCents), 91, ty + 15, { size: 8.5, align: 'right', width: 40 });
      T('Saldo total', 19, ty + 21, { size: 8.5, font: 'Helvetica-Bold' });
      T(money(d.cc.totalCents), 91, ty + 21, { size: 8.5, font: 'Helvetica-Bold', align: 'right', width: 40 });
    }
    for (const [k, v, big] of d.totals) {
      T(`${k}: ${money(v)}`, 195, y + (big ? 2 : 0), { size: big ? 12 : 9, font: big ? 'Helvetica-Bold' : 'Helvetica', align: 'right', width: 95 });
      y += big ? 8 : 5;
    }
    y = Math.max(y, d.cc ? ty + 30 : y) + 2;
    for (const n of [...d.notes, d.footer].filter(Boolean)) {
      doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(plain(n), 15 * MM, y * MM, { width: 180 * MM });
      y = doc.y / MM + 1.5;
    }
    if (d.signatures) {
      for (const [a, b, t] of [
        [15, 70, 'Recibí conforme · Firma'],
        [80, 135, 'Aclaración'],
        [145, 195, 'DNI'],
      ] as const) {
        line(a, 262, b, 262, '#969696', 0.3);
        T(t, a, 266, { size: 7.5, color: MUTED });
      }
    }
    T([d.issuer.name, d.issuer.email].filter(Boolean).join(' · '), 105, 288, { size: 7, color: '#969696', align: 'center', width: 180 });
  }
  doc.end();
  return done;
}

const lineRows = (items: LineItemDoc[]) =>
  items.map((i) => ({
    code: i.sku,
    desc: `${i.name} — ${i.variantName}${i.discountPct ? ` (desc. ${i.discountPct}%)` : ''}`,
    qty: i.qty,
    unitCents: i.unitPriceCents,
    amountCents: i.lineNetCents,
  }));

function totalRows(t: TotalsDoc, discountPct: number, items: LineItemDoc[]): [string, number, boolean?][] {
  const rates = [...new Set(items.map((i) => i.vatRate))];
  const vatLabel = rates.length === 1 ? `IVA ${`${String(rates[0]! / 100).replace('.', ',')}%`}` : 'IVA';
  return [
    ...(discountPct ? ([['Subtotal', t.grossCents], [`Descuento ${discountPct}%`, -t.discountCents]] as [string, number][]) : []),
    ['Neto', t.netCents],
    [vatLabel, t.vatCents],
    ['Total', t.totalCents, true],
  ];
}

const partyLines = (c: PartySnapshot) =>
  [[c.cuit && `CUIT/DNI ${c.cuit}`, c.ivaCondition, c.circulo && `Socio Círculo ${c.circulo}`].filter(Boolean).join(' · '), c.address && `Entrega: ${c.address}`, c.phone && `WhatsApp: ${c.phone}`].filter(Boolean) as string[];

const bankNote = (b: IssuerSnapshot['bank']) =>
  b.alias || b.cbu ? `Transferencias: ${[b.alias && `alias ${b.alias}`, b.cbu && `CBU ${b.cbu}`, b.bankName, b.holder && `titular ${b.holder}`].filter(Boolean).join(' · ')}` : '';

export function remitoDocData(r: Pick<RemitoDoc, 'formatted' | 'issuedAt' | 'issuer' | 'customer' | 'orderNumber' | 'payment' | 'delivery' | 'items' | 'totals' | 'discountPct' | 'accountSnapshot' | 'voided'>): DocData {
  const cai = r.issuer.remitoMode?.mode === 'cai' && r.issuer.remitoMode.cai ? `CAI N° ${r.issuer.remitoMode.cai}${r.issuer.remitoMode.caiExpiry ? ` · Vto. ${dateAR(`${r.issuer.remitoMode.caiExpiry}T12:00:00-03:00`)}` : ''}` : '';
  return {
    title: 'REMITO',
    letter: 'R',
    code: '91',
    legend: r.voided ? 'Anulado · Documento no válido como factura' : 'Documento no válido como factura',
    number: r.formatted,
    date: dateAR(r.issuedAt),
    issuer: r.issuer.business,
    party: { label: 'Cliente', name: r.customer.name, lines: partyLines(r.customer) },
    meta: [
      ['Pedido', r.orderNumber],
      ['Condición de venta', r.payment.label],
      ['Entrega', r.delivery],
    ],
    items: lineRows(r.items),
    totals: totalRows(r.totals, r.discountPct, r.items),
    cc:
      r.accountSnapshot && r.issuer.showCcBox
        ? { previousCents: r.accountSnapshot.previousBalanceCents, purchaseCents: r.accountSnapshot.purchaseCents, totalCents: r.accountSnapshot.newBalanceCents }
        : null,
    notes: [cai, bankNote(r.issuer.bank)].filter(Boolean),
    signatures: true,
    copies: r.issuer.copies.length ? r.issuer.copies : [null],
    footer: r.issuer.footer,
  };
}

export function quoteDocData(
  q: { number: string; issuedAt: Date; validUntil: Date; items: LineItemDoc[]; totals: TotalsDoc; discountPct: number; notes: string },
  customer: PartySnapshot,
  issuer: IssuerSnapshot,
): DocData {
  return {
    title: 'PRESUPUESTO',
    letter: null,
    code: null,
    legend: null,
    number: q.number,
    date: dateAR(q.issuedAt),
    issuer: issuer.business,
    party: { label: 'Cliente', name: customer.name, lines: partyLines(customer) },
    meta: [['Válido hasta', dateAR(q.validUntil)]],
    items: lineRows(q.items),
    totals: totalRows(q.totals, q.discountPct, q.items),
    cc: null,
    notes: [q.notes, 'Precios sujetos a disponibilidad de stock. Entrega en la tanda de reparto según día y franja horaria.', bankNote(issuer.bank)].filter(Boolean),
    signatures: false,
    copies: [null],
    footer: issuer.footer,
  };
}
