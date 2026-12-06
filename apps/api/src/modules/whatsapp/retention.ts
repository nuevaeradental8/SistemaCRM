import { Controller, Delete, Get, Injectable, Logger, Param, Query, Req, type OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { RETENTION_OPTIONS, type RetentionSettings } from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type Connection, type Model } from 'mongoose';
import { Auth, clientIp, RequirePermission, RequireRecentAuth, type AuthContext } from '../../common/auth-context';
import { op } from '../../common/db';
import { AppError, notFound } from '../../common/errors';
import { AuditService } from '../audit/audit.service';
import { FilesService } from '../files/files.service';
import { JobsService } from '../jobs/jobs.service';
import { todayAR } from '../orders/lines';
import { SettingsService } from '../settings/settings.service';
import type { ConversationDoc, MessageDoc, TransferProofDoc } from './models';

const monthsAgo = (m: number) => {
  const d = new Date();
  d.setMonth(d.getMonth() - m);
  return d;
};

/**
 * 10.6.7: limpieza nocturna (04:00) de conversaciones según los plazos de Configuración. No toca las conversaciones
 * abiertas (atendidas por una persona o con mensajes sin leer), las que tienen un pedido sin entregar, ni las
 * marcadas "Conservar hasta…". Los pedidos guardan su propia copia, así que nunca se pierde un pedido.
 */
@Injectable()
export class RetentionService implements OnModuleInit {
  private readonly log = new Logger('Conservación');

  constructor(
    @InjectModel('WhatsappConversation') private readonly convs: Model<ConversationDoc>,
    @InjectModel('WhatsappMessage') private readonly msgs: Model<MessageDoc>,
    @InjectModel('TransferProof') private readonly proofs: Model<TransferProofDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly files: FilesService,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    this.jobs.define('whatsapp.retention', async () => void (await this.run()), { every: '0 4 * * *' });
  }

  /** Conversaciones que no se tocan todavía. */
  private async protectedIds() {
    const open = await this.convs.find({ anonymizedAt: null, $or: [{ status: 'humano' }, { unread: op({ $gt: 0 }) }, { keepUntil: op({ $gte: todayAR() }) }] }, { _id: 1 }).lean();
    const withOrders = await this.conn.collection('orders').distinct('whatsappConversationId', { whatsappConversationId: op({ $ne: null }), status: op({ $in: ['nuevo', 'preparando', 'en_tanda'] }) });
    return [...open.map((c) => c._id), ...(withOrders as Types.ObjectId[])];
  }

  /** Qué se eliminaría con estos plazos (para la vista previa antes de guardar uno más corto). */
  private async select(r: RetentionSettings) {
    const prot = await this.protectedIds();
    const convs = r.textMonths === null ? [] : await this.convs.find({ anonymizedAt: null, lastMessageAt: op({ $lt: monthsAgo(r.textMonths) }), _id: op({ $nin: prot }) }, { _id: 1 }).lean();
    const convIds = convs.map((c) => c._id);
    // Las fotos de comprobantes ya asociados a un cobro se conservan con el cobro.
    const keepMsgs = await this.proofs.distinct('messageId', { status: 'confirmado' });
    const mediaQ = (cut: Date | null) => ({
      'media.fileId': op({ $type: 'string' }),
      mediaPurgedAt: null,
      _id: op({ $nin: keepMsgs }),
      $or: [{ conversationId: op({ $in: convIds }) }, ...(cut ? [{ at: op({ $lt: cut }), conversationId: op({ $nin: prot }) }] : [])],
    });
    const media = await this.msgs.find(mediaQ(r.mediaMonths === null ? null : monthsAgo(r.mediaMonths)), { media: 1 }).lean();
    return { convIds, media, prot };
  }

  async preview(r: RetentionSettings) {
    const { convIds, media } = await this.select(r);
    const messages = await this.msgs.countDocuments({ conversationId: op({ $in: convIds }) });
    const bytes = await this.files.sizes(media.map((m) => m.media!.fileId!));
    return { conversations: convIds.length, messages, files: media.length, mb: Math.round((bytes / 1024 / 1024) * 10) / 10 };
  }

  async run() {
    const r = (await this.settings.get()).retention as RetentionSettings;
    const { convIds, media, prot } = await this.select(r);
    let bytes = 0;
    for (const m of media) {
      bytes += await this.files.remove(m.media!.fileId!);
      await this.msgs.updateOne({ _id: m._id }, { $set: { 'media.fileId': null, mediaPurgedAt: new Date() } });
    }
    let messages = 0;
    if (convIds.length) {
      if (r.action === 'borrar') {
        messages = (await this.msgs.deleteMany({ conversationId: op({ $in: convIds }) })).deletedCount;
        await this.convs.deleteMany({ _id: op({ $in: convIds }) });
      } else {
        // Anonimizar: se borran texto, teléfono y archivos; queda que hubo una conversación, su fecha y su pedido.
        messages = (await this.msgs.updateMany({ conversationId: op({ $in: convIds }) }, { $set: { body: '', media: null, agentRun: null, error: '' } })).modifiedCount;
        await this.convs.updateMany({ _id: op({ $in: convIds }) }, { $set: { phone: '', profileName: '', lastPreview: '', anonymizedAt: new Date() } });
      }
    }
    let agentRuns = 0;
    if (r.agentRunMonths !== null) {
      agentRuns = (await this.msgs.updateMany({ agentRun: op({ $ne: null }), at: op({ $lt: monthsAgo(r.agentRunMonths) }), conversationId: op({ $nin: prot }) }, { $set: { 'agentRun.toolCalls': [] } })).modifiedCount;
    }
    const result = { conversations: convIds.length, action: r.action, messages, files: media.length, mbFreed: Math.round((bytes / 1024 / 1024) * 10) / 10, agentRuns };
    await this.audit.record({ userId: null }, { action: 'whatsapp.retention', entity: 'whatsapp', entityId: 'retention', details: result });
    if (convIds.length || media.length) this.log.log(`Conservación: ${JSON.stringify(result)}`);
    return result;
  }

  /** Ley 25.326: el cliente pide borrar sus conversaciones. Los pedidos y comprobantes quedan. */
  async deleteForCustomer(customerId: string, who: { userId: string; ip?: string }) {
    if (!isValidObjectId(customerId) || !(await this.conn.model('Customer').exists({ _id: customerId }))) throw notFound('No existe ese cliente');
    const convs = await this.convs.find({ customerId: new Types.ObjectId(customerId) }, { _id: 1 }).lean();
    const ids = convs.map((c) => c._id);
    const withMedia = await this.msgs.find({ conversationId: op({ $in: ids }), 'media.fileId': op({ $type: 'string' }) }, { media: 1 }).lean();
    for (const m of withMedia) await this.files.remove(m.media!.fileId!);
    const messages = (await this.msgs.deleteMany({ conversationId: op({ $in: ids }) })).deletedCount;
    await this.convs.deleteMany({ _id: op({ $in: ids }) });
    await this.audit.record(who, { action: 'whatsapp.delete_customer_conversations', entity: 'customer', entityId: customerId, details: { conversations: ids.length, messages, files: withMedia.length } });
    return { conversations: ids.length, messages };
  }
}

const months = (v: string | undefined) => {
  if (v === undefined || v === '' || v === 'null') return null;
  const n = Number(v);
  if (!(RETENTION_OPTIONS as readonly number[]).includes(n)) throw new AppError('VALIDATION_ERROR', 400, 'Plazo inválido');
  return n;
};

@Controller()
export class RetentionController {
  constructor(private readonly retention: RetentionService) {}

  @Get('settings/retention/preview')
  @RequirePermission('settings.agent')
  preview(@Query('textMonths') t?: string, @Query('mediaMonths') m?: string) {
    return this.retention.preview({ textMonths: months(t), mediaMonths: months(m), agentRunMonths: null, action: 'anonimizar' });
  }

  @Delete('customers/:id/conversations')
  @RequirePermission('settings.agent')
  @RequireRecentAuth()
  remove(@Param('id') id: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.retention.deleteForCustomer(id, { userId: a.userId, ip: clientIp(req) });
  }
}
