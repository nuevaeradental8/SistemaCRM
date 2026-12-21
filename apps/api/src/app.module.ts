import { Controller, Get, Global, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { InjectConnection, MongooseModule } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { LoggerModule } from 'nestjs-pino';
import { Public } from './common/auth-context';
import { config, isProd } from './common/config';
import { ErrorFilter } from './common/errors';
import { RejectUnsafeKeys } from './common/validation';
import { AuditController } from './modules/audit/audit.controller';
import { AuditService } from './modules/audit/audit.service';
import { AuthController } from './modules/auth/auth.controller';
import { AuthGuard } from './modules/auth/auth.guard';
import { AuthService } from './modules/auth/auth.service';
import { MeController } from './modules/auth/me.controller';
import { UsersController } from './modules/auth/users.controller';
import { UsersService } from './modules/auth/users.service';
import { FilesModule } from './modules/files/files.service';
import { MailModule } from './modules/mail/mail.service';
import { RealtimeGateway } from './modules/realtime/realtime.gateway';
import { SettingsController } from './modules/settings/settings.controller';
import { settingsSchema } from './modules/settings/settings.model';
import { SettingsService } from './modules/settings/settings.service';
import { ALL_MODELS } from './models';
import { CatalogController, CatalogService } from './modules/inventory/catalog';
import { DistributorsController, DistributorsService } from './modules/inventory/distributors';
import { ImportCsvService } from './modules/inventory/import-csv';
import { ProductsController } from './modules/inventory/products.controller';
import { ProductsService } from './modules/inventory/products.service';
import { CustomersController, CustomersService } from './modules/customers/customers';
import { AccountController, AccountService } from './modules/customers/payments';
import { OrdersController, OrdersService } from './modules/orders/orders';
import { QuotesController, QuotesService } from './modules/orders/quotes';
import { DeliveryRunsController, DeliveryRunsService } from './modules/orders/delivery-runs';
import { DocumentsPreviewController, RemitosController, RemitosService } from './modules/billing/remitos';
import { CashRegisterController, PosController, PosService } from './modules/billing/pos';
import { ArcaController, ArcaService } from './modules/invoicing/arca.service';
import { InvoicesController, InvoicesService } from './modules/invoicing/invoices';
import { JobsService } from './modules/jobs/jobs.service';
import { AiController, AiService } from './modules/ai/ai.service';
import { PurchasingController, PurchasingService } from './modules/purchasing/purchasing';
import { ReturnsController, ReturnsService } from './modules/returns/returns';
import { DashboardController, DashboardService } from './modules/dashboard/dashboard';
import { ConsumptionController, ConsumptionService } from './modules/customers/consumption';
import { ConversationsController, WhatsappService, WhatsappSettingsController, WhatsappWebhookController } from './modules/whatsapp/whatsapp.service';
import { AgentController, AgentService } from './modules/whatsapp/agent.service';
import { WebhooksController, WebhooksService } from './modules/whatsapp/webhooks.service';
import { RetentionController, RetentionService } from './modules/whatsapp/retention';
import { FollowupsController, FollowupsService } from './modules/whatsapp/followups';
import { BackupsController, BackupsService } from './modules/system/backups';
import { SystemController, SystemStatusService } from './modules/system/status';
import { ExportsController, ExportsService } from './modules/system/exports';
import { ImportsController, ImportsService } from './modules/system/imports';

/** Modelos compartidos entre módulos. */
@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      ...Object.entries(ALL_MODELS).map(([name, schema]) => ({ name, schema })),
      { name: 'Settings', schema: settingsSchema },
    ]),
  ],
  providers: [AuditService],
  exports: [MongooseModule, AuditService],
})
class DbModule {}

@Controller('health')
class HealthController {
  constructor(
    @InjectConnection() private readonly conn: Connection,
    private readonly jobs: JobsService,
  ) {}

  @Public()
  @Get()
  async health() {
    await this.conn.db!.admin().ping();
    // 18.5: también que la cola de tareas esté procesando.
    return { ok: true, db: 'ok', jobs: this.jobs.running ? 'ok' : 'detenida' };
  }
}

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: process.env.NODE_ENV === 'test' ? 'silent' : 'info',
        genReqId: (req) => (req.headers['x-request-id'] as string) ?? crypto.randomUUID(),
        // 16.9: nunca contraseñas, tokens, cookies ni secretos en los logs.
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'res.headers["set-cookie"]',
            '*.password',
            '*.currentPassword',
            '*.newPassword',
            '*.pin',
            '*.token',
            '*.accessToken',
            '*.apiKey',
            '*.appSecret',
          ],
          censor: '[oculto]',
        },
        autoLogging: { ignore: (req) => req.url === '/api/v1/health' },
      },
    }),
    MongooseModule.forRootAsync({ useFactory: () => ({ uri: config().MONGODB_URI, autoIndex: !isProd() }) }),
    DbModule,
    MailModule,
    FilesModule,
  ],
  controllers: [HealthController, BackupsController, SystemController, ExportsController, ImportsController, AuthController, MeController, UsersController, AuditController, SettingsController, ProductsController, DistributorsController, CatalogController, CustomersController, AccountController, OrdersController, QuotesController, DeliveryRunsController, RemitosController, DocumentsPreviewController, PosController, CashRegisterController, ArcaController, InvoicesController, AiController, PurchasingController, WhatsappWebhookController, ConversationsController, WhatsappSettingsController, AgentController, WebhooksController, RetentionController, FollowupsController, ReturnsController, DashboardController, ConsumptionController],
  providers: [
    AuthService,
    UsersService,
    SettingsService,
    ProductsService,
    DistributorsService,
    CatalogService,
    ImportCsvService,
    CustomersService,
    AccountService,
    OrdersService,
    QuotesService,
    DeliveryRunsService,
    RemitosService,
    PosService,
    JobsService,
    ArcaService,
    InvoicesService,
    AiService,
    PurchasingService,
    WhatsappService,
    AgentService,
    WebhooksService,
    RetentionService,
    FollowupsService,
    ReturnsService,
    DashboardService,
    ConsumptionService,
    BackupsService,
    SystemStatusService,
    ExportsService,
    ImportsService,
    RealtimeGateway,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: ErrorFilter },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RejectUnsafeKeys).forRoutes('*');
  }
}
