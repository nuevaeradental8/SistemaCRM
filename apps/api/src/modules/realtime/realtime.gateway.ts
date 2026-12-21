import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { OnGatewayConnection, OnGatewayDisconnect, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type { Connection, Model, mongo } from 'mongoose';
import type { Server, Socket } from 'socket.io';
import { AuthService } from '../auth/auth.service';
import { UsersService } from '../auth/users.service';
import { SettingsService } from '../settings/settings.service';
import type { UserDoc } from '../users/models';

export interface EntityChanged {
  entity: string;
  id: string;
  op: string;
}

/**
 * Sección 11: change streams de Mongo → Socket.IO → invalidación de queries en el cliente.
 * Etapa 1: `settings` y `users`. Etapa 2: productos, distribuidores, movimientos y cambios de precio.
 * La Etapa 9 suma el resto de las colecciones, salas por permiso y presencia.
 */
@WebSocketGateway({ cors: false })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect, OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Realtime');
  private streams: mongo.ChangeStream[] = [];
  private closed = false;
  /** Presencia (11): sockets abiertos por usuario. ponytail: en memoria, un solo proceso de API. */
  private readonly online = new Map<string, { name: string; sockets: number }>();
  @WebSocketServer() server!: Server;

  constructor(
    private readonly auth: AuthService,
    private readonly settings: SettingsService,
    private readonly users: UsersService,
    @InjectModel('Settings') private readonly settingsModel: Model<unknown>,
    @InjectModel('User') private readonly userModel: Model<UserDoc>,
    @InjectConnection() private readonly conn: Connection,
  ) {}

  /** Websocket autenticado con el access token en el handshake (16.5). */
  async handleConnection(socket: Socket) {
    try {
      const token = (socket.handshake.auth as { token?: unknown })?.token;
      if (typeof token !== 'string') throw new Error('sin token');
      const a = await this.auth.authenticate(token);
      socket.data.userId = a.userId;
      await socket.join(['all', `user:${a.userId}`]);
      const cur = this.online.get(a.userId);
      this.online.set(a.userId, { name: a.name, sockets: (cur?.sockets ?? 0) + 1 });
      if (!cur) this.broadcastPresence();
      else socket.emit('presence', this.presence());
    } catch {
      socket.emit('auth:error');
      socket.disconnect(true);
    }
  }

  handleDisconnect(socket: Socket) {
    const id = socket.data.userId as string | undefined;
    const cur = id ? this.online.get(id) : undefined;
    if (!id || !cur) return;
    if (cur.sockets > 1) this.online.set(id, { ...cur, sockets: cur.sockets - 1 });
    else {
      this.online.delete(id);
      this.broadcastPresence();
    }
  }

  presence() {
    return [...this.online].map(([id, u]) => ({ id, name: u.name })).sort((a, b) => a.name.localeCompare(b.name));
  }

  private broadcastPresence() {
    this.server?.to('all').emit('presence', this.presence());
  }

  onModuleInit() {
    this.watch('settings', this.settingsModel, () => this.settings.invalidate());
    this.watch('user', this.userModel, (id) => this.users.invalidate(id));
    // Etapa 2: inventario. Etapa 3: clientes y cuenta corriente. Etapa 4: pedidos, presupuestos y tandas.
    for (const [entity, model] of [['product', 'Product'], ['distributor', 'Distributor'], ['stockMovement', 'StockMovement'], ['priceChange', 'PriceChange'], ['customer', 'Customer'], ['ledgerEntry', 'LedgerEntry'], ['payment', 'Payment'], ['charge', 'Charge'], ['order', 'Order'], ['quote', 'Quote'], ['deliveryRun', 'DeliveryRun'], ['remito', 'Remito'], ['posDraft', 'PosDraft'], ['invoice', 'Invoice'], ['circuloInstallment', 'CirculoInstallment'], ['purchaseOrder', 'PurchaseOrder'], ['goodsReceipt', 'GoodsReceipt'], ['conversation', 'WhatsappConversation'], ['whatsappMessage', 'WhatsappMessage'], ['transferProof', 'TransferProof'], ['restockAlert', 'RestockAlert'], ['return', 'Return'], ['notification', 'Notification'], ['backup', 'Backup'], ['import', 'Import']] as const) {
      this.watch(entity, this.conn.model(model) as Model<unknown>, () => undefined);
    }
  }

  async onModuleDestroy() {
    this.closed = true;
    await Promise.all(this.streams.map((s) => s.close().catch(() => undefined)));
  }

  emit(ev: EntityChanged) {
    this.server?.to('all').emit('entity:changed', ev);
  }

  private watch(entity: string, model: Model<never> | Model<unknown> | Model<UserDoc>, onChange: (id: string) => void) {
    const start = () => {
      if (this.closed) return;
      const stream = (model as Model<unknown>).watch([], { fullDocument: 'default' });
      this.streams.push(stream);
      stream.on('change', (c) => {
        const id = 'documentKey' in c ? String((c.documentKey as { _id: unknown })._id) : '';
        onChange(id);
        this.emit({ entity, id, op: c.operationType });
      });
      stream.on('error', (e) => {
        if (this.closed) return;
        this.log.error(`Change stream de ${entity} cortado: ${e.message}. Reintento en 5 s.`);
        stream.close().catch(() => undefined);
        setTimeout(start, 5000);
      });
    };
    start();
  }
}
