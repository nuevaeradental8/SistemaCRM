import { formatARS, invoiceTotals, vatOf } from '@ned/shared';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import type { InvoiceDoc } from '../invoicing/models';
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
  /** Pedido a distribuidor: solo cantidades, sin precios ni totales. */
  hidePrices?: boolean;
  /** Factura: CAE y su vencimiento, y el código QR de ARCA (RG 4892). */
  cae?: { cae: string; expiry: string; qr: Buffer | null } | null;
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
    if (!d.hidePrices) {
      T('P. UNIT.', 164, y + 4.7, { ...o, align: 'right', width: 30 });
      T('IMPORTE', 193, y + 4.7, { ...o, align: 'right', width: 30 });
    }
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
      if (!d.hidePrices) {
        T(money(i.unitCents), 164, y + 4.7, { size: 8.5, align: 'right', width: 30 });
        T(money(i.amountCents), 193, y + 4.7, { size: 8.5, align: 'right', width: 30 });
      }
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
    if (d.cae !== undefined) {
      line(15, 258, 195, 258, '#9AA6AA', 0.3);
      if (d.cae?.qr) doc.image(d.cae.qr, 15 * MM, 260 * MM, { width: 24 * MM });
      const x = d.cae?.qr ? 43 : 15;
      T(d.cae ? `CAE: ${d.cae.cae}   Vto. CAE: ${d.cae.expiry}` : 'CAE: pendiente de autorización de ARCA', x, 268, { size: 9, font: 'Courier', width: 120 });
      T(d.cae ? 'Comprobante autorizado por ARCA' : 'Sin CAE: no es válido como comprobante', x, 274, { size: 7.5, color: MUTED, width: 120 });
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

/** 12.3 Factura / nota de crédito: letra y código, CAE, QR de ARCA, remitos incluidos y leyenda de transparencia en las B. */
export async function invoiceDocData(i: InvoiceDoc, associatedLabel: string | null): Promise<DocData> {
  const title = i.type === 'factura' ? 'FACTURA' : i.type === 'nota_credito' ? 'NOTA DE CRÉDITO' : 'NOTA DE DÉBITO';
  const t = i.totals;
  const vatLabel = (rate: number) => `IVA ${String(rate / 100).replace('.', ',')}%`;
  // En la A los importes van sin IVA; en la B, con IVA incluido.
  const grossB = invoiceTotals(i.lines, 0).totalCents;
  const totals: [string, number, boolean?][] =
    i.letter === 'A'
      ? [
          ...(i.discountPct ? ([['Subtotal', t.grossCents], [`Descuento ${i.discountPct}%`, -t.discountCents]] as [string, number][]) : []),
          ['Neto gravado', t.netCents],
          ...t.vat.map((v) => [vatLabel(v.rate), v.vatCents] as [string, number]),
          ['Total', t.totalCents, true],
        ]
      : [...(i.discountPct ? ([['Subtotal', grossB], [`Descuento ${i.discountPct}%`, t.totalCents - grossB]] as [string, number][]) : []), ['Total', t.totalCents, true]];
  const pay =
    i.payment.method === 'circulo'
      ? `Círculo Odontológico · ${i.payment.installments} cuota(s) de ${formatARS(i.payment.installmentCents)}`
      : i.payment.method === 'cuenta_corriente'
        ? 'Cuenta corriente'
        : 'Contado';
  let qr: Buffer | null = null;
  if (i.arca.status === 'autorizado' && i.arca.cae && i.number) {
    const date = i.arca.cbteDate ?? '';
    const payload = {
      ver: 1,
      fecha: date.length === 8 ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}` : date,
      cuit: Number(i.issuer.arcaCuit || 0),
      ptoVta: i.pointOfSale,
      tipoCmp: i.cbteTipo,
      nroCmp: i.number,
      importe: i.totals.totalCents / 100,
      moneda: 'PES',
      ctz: 1,
      tipoDocRec: i.receptor.docTipo,
      nroDocRec: Number(i.receptor.docNro),
      tipoCodAut: 'E',
      codAut: Number(i.arca.cae),
    };
    qr = await QRCode.toBuffer(`https://www.arca.gob.ar/fe/qr/?p=${Buffer.from(JSON.stringify(payload)).toString('base64')}`, { margin: 0, width: 240 });
  }
  return {
    title,
    letter: i.letter,
    code: String(i.cbteTipo).padStart(2, '0'),
    legend: i.arca.status === 'autorizado' ? null : 'Pendiente de autorización de ARCA',
    number: i.formatted,
    date: dateAR(i.issuedAt),
    issuer: i.issuer.business,
    party: { label: 'Cliente', name: i.customer.name, lines: partyLines(i.customer) },
    meta: [
      ['Condición de venta', pay],
      ...(i.remitoNumbers.length ? ([['Remitos', i.remitoNumbers.map((r) => `R ${r}`).join(', ')]] as [string, string][]) : []),
      ...(associatedLabel ? ([['Comprobante asociado', associatedLabel]] as [string, string][]) : []),
    ],
    items: i.lines.map((l) => ({ code: l.sku, desc: l.description, qty: l.qty, unitCents: i.letter === 'A' ? l.unitPriceCents : l.unitPriceCents + vatOf(l.unitPriceCents, l.vatRate), amountCents: i.letter === 'A' ? l.netCents : l.netCents + vatOf(l.netCents, l.vatRate) })),
    totals,
    cc: null,
    notes: i.letter === 'B' ? [`Régimen de Transparencia Fiscal al Consumidor (Ley 27.743) · IVA contenido: ${formatARS(t.vatCents)}`] : [],
    signatures: false,
    copies: [null],
    footer: i.issuer.footer,
    cae: i.arca.status === 'autorizado' && i.arca.cae ? { cae: i.arca.cae, expiry: i.arca.caeExpiry ? dateAR(`${i.arca.caeExpiry}T12:00:00-03:00`) : '', qr } : null,
  };
}
