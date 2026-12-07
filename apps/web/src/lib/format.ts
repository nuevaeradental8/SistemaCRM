export { formatARS } from '@ned/shared';

// 3.2: se guarda en UTC y se muestra en hora de Argentina.
const TZ = 'America/Argentina/Buenos_Aires';

const dateTime = new Intl.DateTimeFormat('es-AR', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' });
const time = new Intl.DateTimeFormat('es-AR', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export const fmtDateTime = (d: string | Date | null | undefined) => (d ? dateTime.format(new Date(d)) : '—');
export const fmtTime = (d: string | Date) => time.format(new Date(d));

export function describeDevice(userAgent?: string) {
  if (!userAgent) return 'Dispositivo desconocido';
  const os = /iPhone|iPad/.test(userAgent) ? 'iPhone/iPad' : /Android/.test(userAgent) ? 'Android' : /Mac/.test(userAgent) ? 'Mac' : /Windows/.test(userAgent) ? 'Windows' : 'Linux';
  const browser = /Edg\//.test(userAgent) ? 'Edge' : /Chrome\//.test(userAgent) ? 'Chrome' : /Firefox\//.test(userAgent) ? 'Firefox' : /Safari\//.test(userAgent) ? 'Safari' : 'Navegador';
  return `${browser} en ${os}`;
}

/** Envío de un comprobante (email o WhatsApp por la cola de envíos, 10.4). */
export function sendLabel(s: { channel: string; to?: string; status?: string }) {
  if (s.channel === 'email') return `email a ${s.to ?? ''}`;
  if (s.status === 'manual') return 'WhatsApp (registrado a mano)';
  if (s.status === 'en_cola') return 'WhatsApp (en cola)';
  if (s.status === 'error') return 'WhatsApp (no se pudo enviar)';
  return `WhatsApp${s.to ? ` a ${s.to}` : ''}`;
}
