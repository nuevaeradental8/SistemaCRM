import { Body, Controller, Get, Injectable, Post, Put, Req, type OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { arcaCertificateSchema, arcaCsrSchema, CBTE_TIPO } from '@ned/shared';
import type { Request } from 'express';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import forge from 'node-forge';
import type { Connection, Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { decryptField, encryptField, type EncryptedField } from '../../common/crypto';
import { op } from '../../common/db';
import { AppError } from '../../common/errors';
import { Zod } from '../../common/validation';
import { AuditService } from '../audit/audit.service';
import { JobsService } from '../jobs/jobs.service';
import { MailService } from '../mail/mail.service';
import { SettingsService } from '../settings/settings.service';
import { DEFAULT_SETTINGS, type SettingsData } from '../settings/settings.model';
import * as arca from '../arca/client';

type ArcaCert = NonNullable<SettingsData['arcaCert']> & { csrKeyEnc?: EncryptedField | null };

/** ARCA (7.11.2): certificado y clave (cifrada), CSR, credenciales del WSAA y prueba de conexión. */
@Injectable()
export class ArcaService implements OnModuleInit {
  constructor(
    @InjectModel('ArcaToken') private readonly tokens: Model<{ _id: string; token: string; sign: string; expiresAt: Date }>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly jobs: JobsService,
    private readonly mail: MailService,
  ) {}

  onModuleInit() {
    // 7.11.2: aviso 30 días antes del vencimiento del certificado.
    this.jobs.define('arca.certExpiring', () => this.warnExpiring(), { every: '0 8 * * *' });
  }

  private async cert(): Promise<ArcaCert | null> {
    return ((await this.settings.get()).arcaCert as ArcaCert | undefined) ?? null;
  }

  private async saveCert(patch: Partial<ArcaCert>) {
    const cur = (await this.cert()) ?? { certPem: null, keyEnc: null, expiresAt: null, subject: '', updatedAt: new Date(), pendingCsr: false };
    await this.conn.collection('settings').updateOne({ _id: 'main' as never }, { $set: { arcaCert: { ...cur, ...patch, updatedAt: new Date() } }, $inc: { version: 1 } });
    this.settings.invalidate();
    await this.tokens.deleteMany({});
  }

  /** Estado visible del certificado (sin la clave). */
  async status() {
    const c = await this.cert();
    const s = (await this.settings.get()).arca;
    const days = c?.expiresAt ? Math.floor((+new Date(c.expiresAt) - Date.now()) / 86_400_000) : null;
    return { hasCertificate: !!c?.certPem && !!c.keyEnc, subject: c?.subject ?? '', expiresAt: c?.expiresAt ?? null, daysLeft: days, pendingCsr: !!c?.csrKeyEnc, mode: s.mode, env: s.env };
  }

  /** "Generar clave y pedido de certificado": la clave se crea acá y nunca sale del servidor. */
  async csr(input: z.infer<typeof arcaCsrSchema>, who: { userId: string; ip?: string }) {
    const { cuit } = (await this.settings.get()).arca;
    if (!cuit) throw new AppError('VALIDATION_ERROR', 400, 'Cargá primero el CUIT en Configuración → ARCA.');
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const csr = forge.pki.createCertificationRequest();
    csr.publicKey = keys.publicKey;
    csr.setSubject([
      { shortName: 'C', value: 'AR' },
      { shortName: 'O', value: input.organization },
      { shortName: 'CN', value: input.commonName },
      { name: 'serialNumber', value: `CUIT ${cuit}` },
    ]);
    csr.sign(keys.privateKey, forge.md.sha256.create());
    await this.saveCert({ csrKeyEnc: encryptField(forge.pki.privateKeyToPem(keys.privateKey)) });
    await this.audit.record(who, { action: 'arca.csr', entity: 'settings', entityId: 'arca', details: { organization: input.organization, commonName: input.commonName } });
    return { csrPem: forge.pki.certificationRequestToPem(csr) };
  }

  /** Sube el certificado que entregó ARCA (y la clave, si no se generó acá). Verifica que correspondan. */
  async putCertificate(input: z.infer<typeof arcaCertificateSchema>, who: { userId: string | null; ip?: string }) {
    const cur = await this.cert();
    let x509: X509Certificate;
    try {
      x509 = new X509Certificate(input.certPem);
    } catch {
      throw new AppError('VALIDATION_ERROR', 400, 'El certificado no es válido (formato PEM).');
    }
    const keyPem = input.keyPem ?? (cur?.csrKeyEnc ? decryptField(cur.csrKeyEnc) : null);
    if (!keyPem) throw new AppError('VALIDATION_ERROR', 400, 'Falta la clave privada: pegala o generá el pedido de certificado (CSR) desde acá.');
    let matches = false;
    try {
      matches = x509.checkPrivateKey(createPrivateKey(keyPem));
    } catch {
      throw new AppError('VALIDATION_ERROR', 400, 'La clave privada no es válida (formato PEM).');
    }
    if (!matches) throw new AppError('VALIDATION_ERROR', 400, 'El certificado no corresponde a la clave privada.');
    const expiresAt = new Date(x509.validTo);
    await this.saveCert({ certPem: input.certPem, keyEnc: encryptField(keyPem), csrKeyEnc: null, expiresAt, subject: x509.subject.replace(/\n/g, ', '), pendingCsr: false });
    await this.audit.record(who, { action: 'arca.certificate', entity: 'settings', entityId: 'arca', details: { subject: x509.subject.replace(/\n/g, ', '), expiresAt } });
    return this.status();
  }

  /** Token y firma del WSAA, guardados hasta su vencimiento (9.1). */
  async credentials() {
    const s = (await this.settings.get()).arca;
    const c = await this.cert();
    if (!c?.certPem || !c.keyEnc) throw new arca.ArcaError('Falta el certificado de ARCA. Cargalo en Configuración → ARCA o usá el modo manual.');
    if (!s.cuit) throw new arca.ArcaError('Falta el CUIT en Configuración → ARCA.');
    const id = `${s.env}:${s.cuit}`;
    const cached = await this.tokens.findById(id).lean();
    if (cached && +cached.expiresAt - Date.now() > 10 * 60_000) return { env: s.env, cuit: s.cuit, creds: { token: cached.token, sign: cached.sign, expiresAt: cached.expiresAt } };
    const creds = await arca.login(s.env, c.certPem, decryptField(c.keyEnc as EncryptedField));
    await this.tokens.updateOne({ _id: id }, { $set: { token: creds.token, sign: creds.sign, expiresAt: creds.expiresAt } }, { upsert: true });
    return { env: s.env, cuit: s.cuit, creds };
  }

  /** "Probar conexión" (WSAA + FEDummy). */
  async test() {
    const s = (await this.settings.get()).arca;
    try {
      const dummy = await arca.dummy(s.env);
      const { creds } = await this.credentials();
      return { ok: true, env: s.env, dummy, tokenExpiresAt: creds.expiresAt };
    } catch (e) {
      return { ok: false, env: s.env, message: (e as Error).message };
    }
  }

  /** Último número autorizado por tipo de comprobante en el punto de venta de webservice. */
  async lastNumbers() {
    const s = (await this.settings.get()).arca;
    const { creds, env, cuit } = await this.credentials();
    const out: { type: string; letter: string; cbteTipo: number; last: number }[] = [];
    for (const type of ['factura', 'nota_credito'] as const) {
      for (const letter of ['A', 'B'] as const) {
        const cbteTipo = CBTE_TIPO[type][letter];
        out.push({ type, letter, cbteTipo, last: await arca.lastAuthorized(env, creds, cuit, s.pointOfSale, cbteTipo) });
      }
    }
    return { pointOfSale: s.pointOfSale, items: out };
  }

  /** Aviso por email (Configuración → Avisos, evento `arca.cert_expiring`). */
  async warnExpiring() {
    const c = await this.cert();
    if (!c?.expiresAt) return;
    const days = Math.floor((+new Date(c.expiresAt) - Date.now()) / 86_400_000);
    if (days > 30) return;
    await notify(this.conn, await this.settings.get(), this.mail, 'arca.cert_expiring', `El certificado de ARCA vence en ${Math.max(days, 0)} días`, `El certificado de ARCA (${c.subject}) vence el ${new Date(c.expiresAt).toLocaleDateString('es-AR')}. Renovalo en Configuración → ARCA para seguir facturando por webservice.`);
  }
}

/** Adónde lleva cada aviso desde Inicio. */
const NOTIFICATION_LINKS: Record<string, string> = {
  'order.whatsapp_new': '/pedidos',
  'order.over_limit': '/pedidos',
  'payment.transfer_to_confirm': '/facturacion/cobranzas',
  'stock.below_min': '/inventario/reposicion',
  'arca.cae_error': '/facturacion/remitos',
  'arca.cert_expiring': '/configuracion/arca',
  'backup.failed': '/configuracion/datos',
  'system.disk_full': '/configuracion/datos',
  'ai.key_error': '/configuracion/agente',
  'ai.budget': '/configuracion/agente',
  'security.account_locked': '/configuracion/usuarios',
};

/** Avisos según Configuración → Avisos: en la app (Inicio → "Para atender") y por email. */
export async function notify(conn: Connection, s: SettingsData, mail: MailService, event: string, subject: string, text: string) {
  // Un evento que sumó una etapa posterior a la configuración guardada usa la regla por defecto.
  const rule = s.notifications.rules.find((r) => r.event === event) ?? DEFAULT_SETTINGS.notifications.rules.find((r) => r.event === event);
  if (rule?.inApp.length) {
    await conn.model('Notification').create({ event, title: subject, text, roles: rule.inApp, link: NOTIFICATION_LINKS[event] ?? null, at: new Date() });
  }
  if (!rule?.email.length) return;
  const users = await conn.model('User').find({ role: op({ $in: rule.email }), active: true }, { email: 1 }).lean<{ email: string }[]>();
  for (const u of users) mail.sendInBackground({ to: u.email, subject, text });
}

@Controller('settings/arca')
export class ArcaController {
  constructor(private readonly arca: ArcaService) {}

  @Get('status')
  @RequirePermission('settings.manage')
  status() {
    return this.arca.status();
  }

  @Post('csr')
  @RequirePermission('settings.manage')
  @RequireRecentAuth()
  csr(@Body(new Zod(arcaCsrSchema)) body: z.infer<typeof arcaCsrSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.arca.csr(body, { userId: a.userId, ip: clientIp(req) });
  }

  @Put('certificate')
  @RequirePermission('settings.manage')
  @RequireRecentAuth()
  certificate(@Body(new Zod(arcaCertificateSchema)) body: z.infer<typeof arcaCertificateSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.arca.putCertificate(body, { userId: a.userId, ip: clientIp(req) });
  }

  @Post('test')
  @RequirePermission('settings.manage')
  test() {
    return this.arca.test();
  }

  @Get('last-numbers')
  @RequirePermission('settings.manage')
  async lastNumbers() {
    try {
      return await this.arca.lastNumbers();
    } catch (e) {
      throw new AppError('ARCA_ERROR', 502, (e as Error).message);
    }
  }
}
