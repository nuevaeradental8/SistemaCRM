import { Controller, Get, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { statfs } from 'node:fs/promises';
import type { Connection } from 'mongoose';
import { RequirePermission } from '../../common/auth-context';
import { config } from '../../common/config';
import { op } from '../../common/db';
import { ArcaService, notify } from '../invoicing/arca.service';
import { JobsService } from '../jobs/jobs.service';
import { MailService } from '../mail/mail.service';
import { SettingsService } from '../settings/settings.service';
import { BackupsService } from './backups';

const DISK_ALERT_PCT = 80;

/** 7.11.9 Estado del sistema (solo lectura) y 18.5 aviso de disco al 80 %. */
@Injectable()
export class SystemStatusService implements OnModuleInit {
  private readonly log = new Logger('System');
  constructor(
    @InjectConnection() private readonly conn: Connection,
    private readonly jobs: JobsService,
    private readonly backups: BackupsService,
    private readonly arca: ArcaService,
    private readonly settings: SettingsService,
    private readonly mail: MailService,
  ) {}

  onModuleInit() {
    this.jobs.define('system.disk', () => this.checkDisk(), { every: '1 hour' });
  }

  /** Espacio del volumen de archivos (el mismo disco que la base en el VPS). */
  async disk() {
    const s = await statfs(config().UPLOADS_DIR).catch(() => statfs('.'));
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { totalBytes: total, freeBytes: free, usedPct: total ? Math.round(((total - free) / total) * 100) : 0 };
  }

  async checkDisk() {
    const d = await this.disk();
    if (d.usedPct < DISK_ALERT_PCT) return;
    const since = new Date(Date.now() - 24 * 3_600_000);
    if (await this.conn.model('Notification').exists({ event: 'system.disk_full', at: op({ $gte: since }) })) return;
    await notify(this.conn, await this.settings.get(), this.mail, 'system.disk_full', `El disco del servidor está al ${d.usedPct} %`, `Quedan ${(d.freeBytes / 1e9).toFixed(1)} GB libres. Revisá los archivos de WhatsApp y la conservación (Configuración → Agente e integraciones) o ampliá el disco.`).catch((e: Error) => this.log.error(e.message));
  }

  async status() {
    let db = 'ok';
    await this.conn.db!.admin().ping().catch(() => (db = 'sin conexión'));
    const wa = await this.conn.model('WhatsappState').findById('main').lean<{ verifiedAt: Date | null; lastWebhookAt: Date | null }>();
    const arca = await this.arca.status();
    const caeErrors = await this.conn.model('Invoice').countDocuments({ 'arca.status': 'error' });
    return {
      version: config().APP_VERSION,
      db,
      jobs: this.jobs.running ? 'ok' : 'detenida',
      whatsapp: { verified: !!wa?.verifiedAt, lastWebhookAt: wa?.lastWebhookAt ?? null },
      arca: { mode: arca.mode, env: arca.env, hasCertificate: arca.hasCertificate, certExpiresAt: arca.expiresAt, daysLeft: arca.daysLeft, caeErrors },
      disk: await this.disk(),
      backup: await this.backups.summary(),
    };
  }
}

@Controller('system')
export class SystemController {
  constructor(private readonly service: SystemStatusService) {}

  @Get('status')
  @RequirePermission('settings.manage')
  status() {
    return this.service.status();
  }
}
