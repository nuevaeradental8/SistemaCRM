import { Controller, Get, Injectable, Param, Query, Req, Res } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ARCA_VAT_ID, EXPORT_KINDS, exportQuerySchema, formatCuit, invoiceTypeLabel, type ExportKind } from '@ned/shared';
import type { Request, Response } from 'express';
import type { Connection } from 'mongoose';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, type AuthContext } from '../../common/auth-context';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import type { CustomerDoc } from '../customers/models';
import type { DistributorDoc, ProductDoc } from '../inventory/models';
import type { InvoiceDoc } from '../invoicing/models';

// 7.11.9 Exportaciones: CSV que abre Excel en Argentina (`;`, coma decimal, marca UTF-8) y el Libro IVA Digital.
// Toda exportación queda en la auditoría.

const BOM = '﻿';
const cell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Evita la inyección de fórmulas al abrir en Excel (=, +, -, @ al principio).
  // eslint-disable-next-line security/detect-unsafe-regex -- sin repeticiones anidadas
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(,\d+)?$/.test(s) ? `'${s}` : s;
  return /[;"\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const toCsv = (head: string[], rows: unknown[][]) => BOM + [head, ...rows].map((r) => r.map(cell).join(';')).join('\r\n') + '\r\n';
/** Centavos → "1234,56" (solo para mostrar en la planilla; los importes se guardan siempre en centavos). */
export const money = (c: number) => `${c < 0 ? '-' : ''}${Math.floor(Math.abs(c) / 100)},${String(Math.abs(c) % 100).padStart(2, '0')}`;

const arDate = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 10);
const periodRange = (period: string) => {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return { from: new Date(`${period}-01T00:00:00-03:00`), to: new Date(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01T00:00:00-03:00`) };
};

// --- Libro IVA Digital, ventas (RG 4597): registros de ancho fijo. TODO(confirmar) 7.11.9: revisarlo con el contador. ---
const num = (n: number | string, w: number) => String(n).replace(/\D/g, '').slice(-w).padStart(w, '0');
const amt = (cents: number, w = 15) => num(Math.abs(cents), w);
const alpha = (s: string, w: number) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7E]/g, ' ').slice(0, w).padEnd(w, ' ');

export function ivaVentasCbte(i: Pick<InvoiceDoc, 'cbteTipo' | 'pointOfSale' | 'number' | 'receptor' | 'customer' | 'totals' | 'issuedAt' | 'arca'>): string {
  const date = i.arca.cbteDate ?? arDate(i.issuedAt).replace(/-/g, '');
  const n = i.number ?? 0;
  const exempt = i.totals.vat.filter((v) => v.rate === 0).reduce((s, v) => s + v.baseCents, 0);
  const rates = i.totals.vat.filter((v) => v.rate !== 0).length;
  return [
    num(date, 8),
    num(i.cbteTipo, 3),
    num(i.pointOfSale, 5),
    num(n, 20),
    num(n, 20),
    num(i.receptor.docTipo, 2),
    num(i.receptor.docNro, 20),
    alpha(i.customer.name, 30),
    amt(i.totals.totalCents),
    amt(0), // conceptos que no integran el neto gravado
    amt(0), // percepción a no categorizados
    amt(exempt),
    amt(0), // percepciones nacionales
    amt(0), // percepciones de IIBB
    amt(0), // percepciones municipales
    amt(0), // impuestos internos
    'PES',
    '0001000000', // tipo de cambio 1,000000
    num(Math.max(rates, 1), 1),
    rates ? ' ' : 'E', // código de operación: exenta si no hay alícuotas gravadas
    amt(0), // otros tributos
    '00000000', // vencimiento de pago
  ].join('');
}

export function ivaVentasAlicuotas(i: Pick<InvoiceDoc, 'cbteTipo' | 'pointOfSale' | 'number' | 'totals'>): string[] {
  const gravadas = i.totals.vat.filter((v) => v.rate !== 0);
  return (gravadas.length ? gravadas : [{ rate: 0, baseCents: 0, vatCents: 0 }]).map((v) => [num(i.cbteTipo, 3), num(i.pointOfSale, 5), num(i.number ?? 0, 20), amt(v.baseCents), num(ARCA_VAT_ID[v.rate] ?? 3, 4), amt(v.vatCents)].join(''));
}

@Injectable()
export class ExportsService {
  constructor(@InjectConnection() private readonly conn: Connection) {}

  private col(name: string) {
    return this.conn.model(name).collection;
  }

  private async invoices(period: string) {
    const { from, to } = periodRange(period);
    return this.col('Invoice')
      .find<InvoiceDoc>({ issuedAt: op({ $gte: from, $lt: to }), 'arca.status': 'autorizado' })
      .sort({ pointOfSale: 1, cbteTipo: 1, number: 1 })
      .toArray();
  }

  async build(kind: ExportKind, q: z.infer<typeof exportQuerySchema>): Promise<{ filename: string; contentType: string; body: string; rows: number }> {
    const csv = (name: string, head: string[], rows: unknown[][]) => ({ filename: `${name}.csv`, contentType: 'text/csv; charset=utf-8', body: toCsv(head, rows), rows: rows.length });
    const today = arDate(new Date());
    switch (kind) {
      case 'clientes': {
        const cs = await this.col('Customer').find<CustomerDoc>({ system: op({ $ne: true }) }).sort({ code: 1 }).toArray();
        return csv(`clientes-${today}`, ['codigo', 'nombre', 'cuit', 'condicion_iva', 'telefono', 'email', 'domicilio', 'socio_circulo', 'matricula', 'tope', 'saldo', 'activo'], cs.map((c) => [c.code, c.name, c.cuit ? formatCuit(c.cuit) : '', c.ivaCondition, c.phone ?? '', c.email, c.deliveryAddress, c.circulo.member ? 'si' : 'no', c.circulo.license, money(c.creditLimitCents), money(c.balanceCents), c.active ? 'si' : 'no']));
      }
      case 'productos':
      case 'stock': {
        const ps = await this.col('Product').find<ProductDoc>({}).sort({ sku: 1 }).toArray();
        if (kind === 'stock') return csv(`stock-${today}`, ['sku', 'nombre', 'variante', 'stock', 'minimo'], ps.flatMap((p) => p.variants.map((v) => [p.sku, p.name, v.name, v.stock, v.minStock])));
        const ds = new Map((await this.col('Distributor').find<DistributorDoc>({}).toArray()).map((d) => [String(d._id), d.name]));
        return csv(`productos-${today}`, ['sku', 'nombre', 'marca', 'categoria', 'distribuidor', 'variante', 'codigo_barras', 'precio', 'iva', 'costo', 'minimo', 'activo'], ps.flatMap((p) => p.variants.map((v) => [p.sku, p.name, p.brand, p.category, p.distributorId ? (ds.get(String(p.distributorId)) ?? '') : '', v.name, v.barcode ?? '', money(p.priceCents), `${p.vatRate / 100}%`, p.lastCostCents === null ? '' : money(p.lastCostCents), v.minStock, p.active ? 'si' : 'no'])));
      }
      case 'comprobantes': {
        const period = this.period(q);
        const { from, to } = periodRange(period);
        const is = await this.col('Invoice').find<InvoiceDoc>({ issuedAt: op({ $gte: from, $lt: to }) }).sort({ issuedAt: 1 }).toArray();
        return csv(`comprobantes-${period}`, ['fecha', 'tipo', 'letra', 'numero', 'cliente', 'cuit_dni', 'neto', 'iva', 'total', 'estado_arca', 'cae', 'anulada'], is.map((i) => [arDate(i.issuedAt), invoiceTypeLabel(i.type), i.letter, i.formatted, i.customer.name, i.receptor.docNro === '0' ? '' : i.receptor.docNro, money(i.totals.netCents), money(i.totals.vatCents), money(i.totals.totalCents), i.arca.status, i.arca.cae ?? '', i.voided ? 'si' : 'no']));
      }
      case 'iva-ventas-cbte':
      case 'iva-ventas-alicuotas': {
        const period = this.period(q);
        const is = await this.invoices(period);
        const lines = kind === 'iva-ventas-cbte' ? is.map(ivaVentasCbte) : is.flatMap(ivaVentasAlicuotas);
        return { filename: `${kind === 'iva-ventas-cbte' ? 'LIBRO_IVA_DIGITAL_VENTAS_CBTE' : 'LIBRO_IVA_DIGITAL_VENTAS_ALICUOTAS'}_${period.replace('-', '')}.txt`, contentType: 'text/plain; charset=us-ascii', body: lines.map((l) => `${l}\r\n`).join(''), rows: lines.length };
      }
    }
  }

  private period(q: z.infer<typeof exportQuerySchema>) {
    if (!q.period) throw new AppError('VALIDATION_ERROR', 400, 'Elegí el período (mes) a exportar.');
    return q.period;
  }
}

@Controller('exports')
export class ExportsController {
  constructor(
    private readonly service: ExportsService,
    private readonly audit: AuditService,
  ) {}

  @Get(':kind')
  @RequirePermission('exports.run')
  async export(@Param('kind') kind: string, @Query(new Zod(exportQuerySchema)) q: z.infer<typeof exportQuerySchema>, @Auth() a: AuthContext, @Req() req: Request, @Res() res: Response) {
    if (!EXPORT_KINDS.some(([k]) => k === kind)) throw notFound('No existe esa exportación');
    const f = await this.service.build(kind as ExportKind, q);
    await this.audit.record({ userId: a.userId, ip: clientIp(req) }, { action: 'export.run', entity: 'export', entityId: kind, details: { period: q.period ?? null, rows: f.rows } });
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.body);
  }
}
