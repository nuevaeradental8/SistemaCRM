import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { MongoBackend } from '@agendajs/mongo-backend';
import { Agenda } from 'agenda';
import type { Connection } from 'mongoose';
import { config } from '../../common/config';

type Handler = (data: Record<string, unknown>) => Promise<void>;
interface Def {
  handler: Handler;
  concurrency: number;
  every?: string;
}

/**
 * Cola de tareas con Agenda (2, 18.2): persiste en la colección `jobs` de Mongo y corre dentro de la API.
 * Cada módulo registra sus trabajos en `onModuleInit` con `define`; la cola arranca cuando la app terminó de iniciar.
 * Con `JOBS_PROCESS_EVERY_MS=0` no procesa (por ejemplo, en un CLI): los trabajos encolados quedan para la API.
 */
@Injectable()
export class JobsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Jobs');
  private agenda: Agenda | null = null;
  private readonly defs = new Map<string, Def>();
  private started = false;

  constructor(@InjectConnection() private readonly conn: Connection) {}

  define(name: string, handler: Handler, opts: { concurrency?: number; every?: string } = {}) {
    this.defs.set(name, { handler, concurrency: opts.concurrency ?? 1, every: opts.every });
  }

  private instance() {
    this.agenda ??= new Agenda({
      backend: new MongoBackend({ mongo: this.conn.db as never, collection: 'jobs' }),
      processEvery: config().JOBS_PROCESS_EVERY_MS || 60_000,
      defaultLockLifetime: 5 * 60_000,
    });
    return this.agenda;
  }

  async onApplicationBootstrap() {
    if (!config().JOBS_PROCESS_EVERY_MS) return;
    const agenda = this.instance();
    for (const [name, d] of this.defs) {
      agenda.define(name, async (job) => d.handler((job.attrs.data ?? {}) as Record<string, unknown>), { concurrency: d.concurrency, removeOnComplete: true });
    }
    agenda.on('fail', (err: Error, job: { attrs: { name: string } }) => this.log.error(`Falló el trabajo ${job.attrs.name}: ${err.message}`));
    await agenda.start();
    for (const [name, d] of this.defs) if (d.every) await agenda.every(d.every, name, {}, { timezone: 'America/Argentina/Buenos_Aires', skipImmediate: true });
    this.started = true;
  }

  async onModuleDestroy() {
    if (this.agenda && this.started) await this.agenda.stop();
    this.started = false;
  }

  /** Encola para ya. Llamar después del commit de la transacción que lo origina. */
  async now(name: string, data: Record<string, unknown>) {
    await this.instance().now(name, data);
  }

  /** Encola para más tarde (reintentos con espera). */
  async later(name: string, data: Record<string, unknown>, delayMs: number) {
    await this.instance().schedule(new Date(Date.now() + delayMs), name, data);
  }

  /** Para /health (18.5): la cola está procesando. */
  get running() {
    return this.started;
  }
}
