import { Body, Controller, Get, Injectable, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { distributorSchema } from '@ned/shared';
import type { Request } from 'express';
import { isValidObjectId, Types, type Connection, type Model } from 'mongoose';
import type { z } from 'zod';
import { Auth, clientIp, RequirePermission, type AuthContext } from '../../common/auth-context';
import { notFound } from '../../common/errors';
import { withTransaction } from '../../common/transaction';
import { Zod } from '../../common/validation';
import { AuditService, type Actor } from '../audit/audit.service';
import type { DistributorDoc, ProductDoc } from './models';

type DistributorInput = z.infer<typeof distributorSchema>;

@Injectable()
export class DistributorsService {
  constructor(
    @InjectModel('Distributor') private readonly model: Model<DistributorDoc>,
    @InjectModel('Product') private readonly products: Model<ProductDoc>,
    @InjectConnection() private readonly conn: Connection,
    private readonly audit: AuditService,
  ) {}

  async list(includeInactive = false) {
    const [list, counts] = await Promise.all([
      this.model.find(includeInactive ? {} : { active: true }).sort({ name: 1 }).lean(),
      this.products.aggregate<{ _id: Types.ObjectId; products: number; alerts: number }>([
        { $match: { active: true, distributorId: { $ne: null } } },
        {
          $group: {
            _id: '$distributorId',
            products: { $sum: 1 },
            alerts: { $sum: { $cond: [{ $anyElementTrue: { $map: { input: '$variants', as: 'v', in: { $lt: ['$$v.stock', '$$v.minStock'] } } } }, 1, 0] } },
          },
        },
      ]),
    ]);
    const by = new Map(counts.map((c) => [String(c._id), c]));
    return list.map((d) => ({ ...view(d), products: by.get(String(d._id))?.products ?? 0, alerts: by.get(String(d._id))?.alerts ?? 0 }));
  }

  async get(id: string) {
    const d = isValidObjectId(id) ? await this.model.findById(id).lean() : null;
    if (!d) throw notFound('No existe ese distribuidor');
    return view(d);
  }

  async create(input: DistributorInput, actor: Actor) {
    const doc = await withTransaction(this.conn, async (session) => {
      const [d] = await this.model.create([{ ...input, createdBy: actor.userId, updatedBy: actor.userId }], { session });
      await this.audit.record(actor, { action: 'distributor.create', entity: 'distributor', entityId: String(d!._id), after: input }, session);
      return d!;
    });
    return view(doc.toObject());
  }

  async update(id: string, input: DistributorInput, actor: Actor) {
    if (!isValidObjectId(id)) throw notFound('No existe ese distribuidor');
    const doc = await withTransaction(this.conn, async (session) => {
      const d = await this.model.findById(id).session(session);
      if (!d) throw notFound('No existe ese distribuidor');
      const before = view(d.toObject());
      d.set({ ...input, updatedBy: actor.userId ? new Types.ObjectId(actor.userId) : null });
      await d.save({ session });
      await this.audit.record(actor, { action: 'distributor.update', entity: 'distributor', entityId: id, before, after: input }, session);
      return d;
    });
    return view(doc.toObject());
  }
}

const view = (d: DistributorDoc) => ({
  id: String(d._id),
  name: d.name,
  cuit: d.cuit,
  contactName: d.contactName,
  phone: d.phone,
  email: d.email,
  paymentTerms: d.paymentTerms,
  leadTimeDays: d.leadTimeDays,
  notes: d.notes,
  priceListUpdatedAt: d.priceListUpdatedAt,
  active: d.active,
});

const actor = (a: AuthContext, req: Request) => ({ userId: a.userId, ip: clientIp(req) });

@Controller('distributors')
export class DistributorsController {
  constructor(private readonly service: DistributorsService) {}

  @Get()
  list(@Query('includeInactive') includeInactive?: string) {
    return this.service.list(includeInactive === 'true');
  }

  @Get(':id')
  get(@Param('id') id: string) {
    return this.service.get(id);
  }

  @Post()
  @RequirePermission('purchasing.manage')
  create(@Body(new Zod(distributorSchema)) body: DistributorInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.create(body, actor(a, req));
  }

  @Patch(':id')
  @RequirePermission('purchasing.manage')
  update(@Param('id') id: string, @Body(new Zod(distributorSchema)) body: DistributorInput, @Auth() a: AuthContext, @Req() req: Request) {
    return this.service.update(id, body, actor(a, req));
  }
}
