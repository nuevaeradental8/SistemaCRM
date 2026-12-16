import { z } from 'zod';

// Sección 19 (copias de seguridad), 7.11.9 (Datos y sistema) y sección 20 (importación inicial).

const text = (max: number) => z.string().trim().max(max);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida (HH:MM)');

export const BACKUP_KINDS = [
  ['automatica', 'Automática'],
  ['manual', 'Manual'],
  ['operacion', 'Antes de una operación'],
  ['archivos', 'Archivos'],
] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number][0];
export const backupKindLabel = (k: string) => BACKUP_KINDS.find(([x]) => x === k)?.[1] ?? k;

export const BACKUP_STATUSES = ['pendiente', 'en_curso', 'ok', 'error'] as const;
export type BackupStatus = (typeof BACKUP_STATUSES)[number];

/** settings.backup (19.2 y 19.5). Horarios en hora Argentina. */
export const backupSettingsSchema = z
  .object({
    schedule: z
      .array(hhmm)
      .min(1, 'Dejá al menos un horario')
      .max(6)
      .refine((a) => new Set(a).size === a.length, 'Hay horarios repetidos'),
    filesSchedule: hhmm,
    retention: z
      .object({
        intraday: z.number().int().min(1).max(30),
        daily: z.number().int().min(1).max(90),
        weekly: z.number().int().min(1).max(52),
        monthly: z.number().int().min(1).max(120),
        manual: z.number().int().min(7).max(365),
      })
      .strict(),
    beforeRiskyOps: z.boolean(),
  })
  .strict();
export type BackupSettings = z.infer<typeof backupSettingsSchema>;

export const backupRequestSchema = z.object({ note: text(120).optional() }).strict();

/** Fecha y hora en Argentina (UTC−3 todo el año, sin horario de verano). */
export function arParts(d: Date) {
  const p = new Date(d.getTime() - 3 * 3_600_000);
  const iso = p.toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16), weekday: p.getUTCDay(), day: p.getUTCDate() };
}
const arDate = (date: string, time: string) => new Date(`${date}T${time}:00-03:00`);

/**
 * Turno programado que toca correr ahora: el último horario de hoy ya pasado, si pasó hace menos de `windowMin`.
 * La clave (`2026-12-16 13:30`) es única en la base: el mismo turno no corre dos veces.
 * ponytail: si el servidor estuvo apagado más que la ventana, ese turno se pierde (lo avisa el control de 12 h).
 */
export function dueSlot(schedule: readonly string[], now: Date, windowMin = 120): { key: string; time: string; date: string } | null {
  const { date } = arParts(now);
  const past = [...schedule].sort().filter((t) => {
    const ms = now.getTime() - arDate(date, t).getTime();
    return ms >= 0 && ms < windowMin * 60_000;
  });
  const time = past.at(-1);
  return time ? { key: `${date} ${time}`, time, date } : null;
}

/** Próximo horario programado después de `now`. */
export function nextSlot(schedule: readonly string[], now: Date): Date | null {
  if (!schedule.length) return null;
  const { date } = arParts(now);
  const sorted = [...schedule].sort();
  const today = sorted.map((t) => arDate(date, t)).find((d) => d > now);
  if (today) return today;
  const tomorrow = arParts(new Date(arDate(date, '12:00').getTime() + 86_400_000)).date;
  return arDate(tomorrow, sorted[0]!);
}

/**
 * Carpetas del almacenamiento externo según el tipo de copia (19.5). El vencimiento lo aplican las reglas de
 * cada carpeta en el almacenamiento (las credenciales del servidor no pueden borrar, decisión 197).
 * El primer horario del día es la copia "diaria"; los domingos también va a `semanal/` y el día 1 a `mensual/`.
 */
export function backupFolders(kind: BackupKind, slot: { time: string; date: string } | null, schedule: readonly string[]): string[] {
  if (kind === 'manual') return ['manual'];
  if (kind === 'operacion') return ['operacion'];
  if (kind === 'archivos') return ['archivos'];
  if (!slot || slot.time !== [...schedule].sort()[0]) return ['intradia'];
  const d = new Date(`${slot.date}T12:00:00Z`);
  return ['diaria', ...(d.getUTCDay() === 0 ? ['semanal'] : []), ...(d.getUTCDate() === 1 ? ['mensual'] : [])];
}

// --- 7.11.9 Exportaciones ---
export const EXPORT_KINDS = [
  ['clientes', 'Clientes'],
  ['productos', 'Productos y precios'],
  ['stock', 'Stock por variante'],
  ['comprobantes', 'Comprobantes del período'],
  ['iva-ventas-cbte', 'Libro IVA ventas · comprobantes'],
  ['iva-ventas-alicuotas', 'Libro IVA ventas · alícuotas'],
] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number][0];
export const exportQuerySchema = z
  .object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Período inválido (AAAA-MM)').optional() })
  .strict();

// --- Sección 20: importación inicial ---
export const IMPORT_ENTITIES = [
  ['clientes', 'Clientes'],
  ['stock', 'Stock inicial'],
  ['saldos', 'Saldos iniciales de cuenta corriente'],
] as const;
export type ImportEntity = (typeof IMPORT_ENTITIES)[number][0];

/** Columnas esperadas (encabezado del CSV, en cualquier orden; las marcadas con * son obligatorias). */
export const IMPORT_COLUMNS: Record<ImportEntity, readonly string[]> = {
  clientes: ['nombre*', 'cuit', 'condicion_iva*', 'telefono', 'email', 'domicilio', 'socio_circulo', 'matricula', 'tope'],
  stock: ['sku*', 'variante*', 'cantidad*'],
  saldos: ['cliente*', 'saldo*'],
};

export const importPreviewSchema = z
  .object({ cutoff: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha de corte inválida') })
  .strict();
