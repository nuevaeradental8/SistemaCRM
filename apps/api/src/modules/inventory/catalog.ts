import { Body, Controller, Delete, Get, HttpCode, Injectable, Param, Patch, Post, Req } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { CATALOG_LIST_FIELD, CATALOG_LISTS, catalogItemSchema, catalogRenameSchema, type CatalogList } from '@ned/shared';
import type { Request } from 'express';
import type { ClientSession, Connection, Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, type AuthContext } from '../../common/auth-context';
import { AppError, notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService, type Actor } from '../audit/audit.service';
import type { SettingsData } from '../settings/settings.model';
import { SettingsService } from '../settings/settings.service';
import type { ProductDoc } from './models';

const sortEs = (a: string, b: string) => a.localeCompare(b, 'es', { sensitivity: 'base' });

/** Listas de categorías, marcas y unidades (7.11 Inventario): agregar, renombrar, fusionar; no se borran si están en uso. */
@Injectable()
export class CatalogService {
  constructor(
    @InjectModel('Settings') private readonly settingsModel: Model<SettingsData>,
    @InjectModel('Product') private readonly products: Model<ProductDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  async all() {
    const lists = (await this.settings.get()).catalogLists;
    const out: Record<string, { name: string; products: number }[]> = {};
    for (const list of CATALOG_LISTS) {
      const field = CATALOG_LIST_FIELD[list];
      const counts = await this.products.aggregate<{ _id: string; n: number }>([{ $group: { _id: `$${field}`, n: { $sum: 1 } } }]);
      const by = new Map(counts.map((c) => [c._id, c.n]));
      out[list] = [...lists[list]].sort(sortEs).map((name) => ({ name, products: by.get(name) ?? 0 }));
    }
    return out;
  }

  /** Suma valores a las listas si no están (alta de producto, importación). Dentro de la transacción. */
  async ensureValues(values: Partial<Record<CatalogList, string[]>>, session: ClientSession) {
    const $addToSet: Record<string, unknown> = {};
    for (const [list, names] of Object.entries(values)) {
      const clean = [...new Set((names ?? []).map((n) => n.trim()).filter(Boolean))];
      if (clean.length) $addToSet[`catalogLists.${list}`] = { $each: clean };
    }
    if (Object.keys($addToSet).length) {
      await this.settingsModel.updateOne({ _id: 'main' }, { $addToSet }, { session });
      this.settings.invalidate();
    }
  }

  async add(list: CatalogList, name: string, actor: Actor) {
    await withTransaction(this.conn, async (session) => {
      await this.settingsModel.updateOne({ _id: 'main' }, { $addToSet: { [`catalogLists.${list}`]: name }, $inc: { version: 1 } }, { session });
      await this.audit.record(actor, { action: 'catalog.add', entity: 'catalog', entityId: list, after: name }, session);
    });
    this.settings.invalidate();
  }

  /** Renombra. Si el nombre nuevo ya existe, fusiona: los productos pasan al existente. */
  async rename(list: CatalogList, from: string, to: string, actor: Actor) {
    if (from === to) return { merged: false, products: 0 };
    const field = CATALOG_LIST_FIELD[list];
    const r = await withTransaction(this.conn, async (session) => {
      const s = await this.settingsModel.findById('main').session(session).lean<SettingsData>().orFail();
      const current = s.catalogLists[list];
      if (!current.includes(from)) throw notFound(`No existe "${from}"`);
      const merged = current.includes(to);
      const next = [...current.filter((x) => x !== from && x !== to), to];
      await this.settingsModel.updateOne({ _id: 'main' }, { $set: { [`catalogLists.${list}`]: next }, $inc: { version: 1 } }, { session });
      const products = await this.products.updateMany({ [field]: from }, { $set: { [field]: to } }, { session });
      await this.audit.record(
        actor,
        { action: merged ? 'catalog.merge' : 'catalog.rename', entity: 'catalog', entityId: list, before: from, after: to, details: { products: products.modifiedCount } },
        session,
      );
      return { merged, products: products.modifiedCount };
    });
    this.settings.invalidate();
    return r;
  }

  async remove(list: CatalogList, name: string, actor: Actor) {
    const field = CATALOG_LIST_FIELD[list];
    await withTransaction(this.conn, async (session) => {
      const used = await this.products.countDocuments({ [field]: name }).session(session);
      if (used) throw new AppError('VALIDATION_ERROR', 409, `No se puede quitar "${name}": la usan ${used} productos. Podés renombrarla o fusionarla.`);
      await this.settingsModel.updateOne({ _id: 'main' }, { $pull: { [`catalogLists.${list}`]: name }, $inc: { version: 1 } }, { session });
      await this.audit.record(actor, { action: 'catalog.remove', entity: 'catalog', entityId: list, before: name }, session);
    });
    this.settings.invalidate();
  }
}

const assertList = (list: string): CatalogList => {
  if (!(CATALOG_LISTS as readonly string[]).includes(list)) throw notFound('No existe esa lista');
  return list as CatalogList;
};
const actor = (a: AuthContext, req: Request) => ({ userId: a.userId, ip: clientIp(req) });

@Controller('catalog-lists')
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  /** Lectura para cualquier usuario: se usa en filtros y formularios. */
  @Get()
  all() {
    return this.catalog.all();
  }

  @Post(':list')
  @RequirePermission('settings.manage')
  @HttpCode(204)
  add(@Param('list') list: string, @Body(new Zod(catalogItemSchema)) body: z.infer<typeof catalogItemSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.catalog.add(assertList(list), body.name, actor(a, req));
  }

  @Patch(':list')
  @RequirePermission('settings.manage')
  rename(@Param('list') list: string, @Body(new Zod(catalogRenameSchema)) body: z.infer<typeof catalogRenameSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.catalog.rename(assertList(list), body.from, body.to, actor(a, req));
  }

  @Delete(':list/:name')
  @RequirePermission('settings.manage')
  @HttpCode(204)
  remove(@Param('list') list: string, @Param('name') name: string, @Auth() a: AuthContext, @Req() req: Request) {
    return this.catalog.remove(assertList(list), name, actor(a, req));
  }
}
