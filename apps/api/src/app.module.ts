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
import { MODELS } from './modules/users/models';
import { CatalogController, CatalogService } from './modules/inventory/catalog';
import { DistributorsController, DistributorsService } from './modules/inventory/distributors';
import { ImportCsvService } from './modules/inventory/import-csv';
import { INVENTORY_MODELS } from './modules/inventory/models';
import { ProductsController } from './modules/inventory/products.controller';
import { ProductsService } from './modules/inventory/products.service';
import { CustomersController, CustomersService } from './modules/customers/customers';
import { CUSTOMER_MODELS } from './modules/customers/models';
import { AccountController, AccountService } from './modules/customers/payments';
import { ORDER_MODELS } from './modules/orders/models';
import { OrdersController, OrdersService } from './modules/orders/orders';
import { QuotesController, QuotesService } from './modules/orders/quotes';
import { DeliveryRunsController, DeliveryRunsService } from './modules/orders/delivery-runs';
import { BILLING_MODELS } from './modules/billing/models';
import { DocumentsPreviewController, RemitosController, RemitosService } from './modules/billing/remitos';
import { CashRegisterController, PosController, PosService } from './modules/billing/pos';
import { INVOICING_MODELS } from './modules/invoicing/models';
import { ArcaController, ArcaService } from './modules/invoicing/arca.service';
import { InvoicesController, InvoicesService } from './modules/invoicing/invoices';
import { JobsService } from './modules/jobs/jobs.service';
import { PURCHASING_MODELS } from './modules/purchasing/models';
import { AiController, AiService } from './modules/ai/ai.service';
import { PurchasingController, PurchasingService } from './modules/purchasing/purchasing';
import { WHATSAPP_MODELS } from './modules/whatsapp/models';
import { RETURN_MODELS, ReturnsController, ReturnsService } from './modules/returns/returns';
import { DASHBOARD_MODELS, DashboardController, DashboardService } from './modules/dashboard/dashboard';
import { ConsumptionController, ConsumptionService } from './modules/customers/consumption';
import { ConversationsController, WhatsappService, WhatsappSettingsController, WhatsappWebhookController } from './modules/whatsapp/whatsapp.service';
import { AgentController, AgentService } from './modules/whatsapp/agent.service';
import { WebhooksController, WebhooksService } from './modules/whatsapp/webhooks.service';
import { RetentionController, RetentionService } from './modules/whatsapp/retention';
import { FollowupsController, FollowupsService } from './modules/whatsapp/followups';

/** Modelos compartidos entre módulos. */
@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      ...Object.entries({ ...MODELS, ...INVENTORY_MODELS, ...CUSTOMER_MODELS, ...ORDER_MODELS, ...BILLING_MODELS, ...INVOICING_MODELS, ...PURCHASING_MODELS, ...WHATSAPP_MODELS, ...RETURN_MODELS, ...DASHBOARD_MODELS }).map(([name, schema]) => ({ name, schema })),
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
  controllers: [HealthController, AuthController, MeController, UsersController, AuditController, SettingsController, ProductsController, DistributorsController, CatalogController, CustomersController, AccountController, OrdersController, QuotesController, DeliveryRunsController, RemitosController, DocumentsPreviewController, PosController, CashRegisterController, ArcaController, InvoicesController, AiController, PurchasingController, WhatsappWebhookController, ConversationsController, WhatsappSettingsController, AgentController, WebhooksController, RetentionController, FollowupsController, ReturnsController, DashboardController, ConsumptionController],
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
