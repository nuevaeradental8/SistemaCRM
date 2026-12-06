import { Body, Controller, Get, Param, Patch, Post, Query, Req, UploadedFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import {
  bulkPriceSchema,
  importModeSchema,
  minStockSchema,
  objectIdSchema,
  pricePatchSchema,
  productCreateSchema,
  productFilterSchema,
  productUpdateSchema,
  stockAdjustSchema,
} from '@ned/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { Auth, clientIp, RequirePermission, type AuthContext } from '../../common/auth-context';
import { AuthService, type Authenticated } from '../auth/auth.service';
import { AppError } from '../../common/errors';
import { Zod } from '../../common/validation';
import { ImportCsvService } from './import-csv';
import { ProductsService } from './products.service';

const actor = (a: AuthContext, req: Request) => ({ userId: a.userId, ip: clientIp(req) });

const listQuery = productFilterSchema.extend({
  page: z.coerce.number().int().min(1).max(10_000).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
const historyQuery = z
  .object({ productId: objectIdSchema.optional(), variantId: objectIdSchema.optional(), limit: z.coerce.number().int().min(1).max(200).optional() })
  .strict();
const importBody = z.object({ mode: importModeSchema, distributorId: objectIdSchema, step: z.enum(['preview', 'apply']) }).strict();
const CSV_MAX = 5 * 1024 * 1024;

@Controller()
export class ProductsController {
  constructor(
    private readonly products: ProductsService,
    private readonly importer: ImportCsvService,
  ) {}

  @Get('products')
  list(@Query(new Zod(listQuery)) q: z.infer<typeof listQuery>) {
    const { page, limit, ...filter } = q;
    return this.products.list(filter, page, limit);
  }

  @Get('products/by-barcode/:code')
  byBarcode(@Param('code') code: string) {
    return this.products.byBarcode(code);
  }

  @Get('products/:id')
  get(@Param('id') id: string) {
    return this.products.get(id);
  }

  @Post('products')
  @RequirePermission('products.edit')
  create(@Body(new Zod(productCreateSchema)) body: z.infer<typeof productCreateSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.products.create(body, actor(a, req));
  }

  @Patch('products/:id')
  @RequirePermission('products.edit')
  update(@Param('id') id: string, @Body(new Zod(productUpdateSchema)) body: z.infer<typeof productUpdateSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.products.update(id, body, actor(a, req));
  }

  @Patch('products/:id/price')
  @RequirePermission('prices.edit')
  price(@Param('id') id: string, @Body(new Zod(pricePatchSchema)) body: z.infer<typeof pricePatchSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.products.setPrice(id, body.priceCents, body.version, actor(a, req));
  }

  @Patch('products/:id/min-stock')
  @RequirePermission('products.edit')
  minStock(@Param('id') id: string, @Body(new Zod(minStockSchema)) body: z.infer<typeof minStockSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.products.setMinStock(id, body.minStock, actor(a, req), body.variantId);
  }

  @Post('products/:id/stock-adjustments')
  @RequirePermission('stock.adjust')
  adjust(@Param('id') id: string, @Body(new Zod(stockAdjustSchema)) body: z.infer<typeof stockAdjustSchema>, @Auth() a: AuthContext, @Req() req: Request) {
    return this.products.adjustStock(id, body, actor(a, req));
  }

  @Post('products/:id/photo')
  @RequirePermission('products.edit')
  @UseInterceptors(FileFieldsInterceptor([{ name: 'photo', maxCount: 1 }, { name: 'thumb', maxCount: 1 }], { limits: { fileSize: 3 * 1024 * 1024 } }))
  photo(
    @Param('id') id: string,
    @UploadedFiles() files: { photo?: Express.Multer.File[]; thumb?: Express.Multer.File[] },
    @Auth() a: AuthContext,
    @Req() req: Request,
  ) {
    const photo = files?.photo?.[0];
    if (!photo) throw new AppError('VALIDATION_ERROR', 400, 'Elegí una foto');
    return this.products.setPhoto(id, photo.buffer, files.thumb?.[0]?.buffer, actor(a, req));
  }

  /** Cambio masivo de precios (6.12): `preview` no escribe; `apply` pide reconfirmar la contraseña (16.2). */
  @Post('products/bulk-price')
  @RequirePermission('prices.bulkUpdate')
  bulk(@Body(new Zod(bulkPriceSchema)) body: z.infer<typeof bulkPriceSchema>, @Auth() a: Authenticated, @Req() req: Request) {
    if (body.mode === 'apply') requireRecent(a);
    return this.products.bulkPrice(body, actor(a, req));
  }

  /** Carga de catálogo desde CSV (7.7): `preview` no escribe; `apply` es todo o nada y pide reconfirmar. */
  @Post('products/import-csv')
  @RequirePermission('catalog.import')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: CSV_MAX, files: 1 } }))
  import(@UploadedFile() file: Express.Multer.File | undefined, @Body() raw: unknown, @Auth() a: Authenticated, @Req() req: Request) {
    const body = new Zod(importBody).transform(raw);
    if (!file) throw new AppError('VALIDATION_ERROR', 400, 'Elegí el archivo CSV');
    if (body.step === 'apply') requireRecent(a);
    return this.importer.run(file.buffer, { mode: body.mode, distributorId: body.distributorId, apply: body.step === 'apply' }, actor(a, req));
  }

  @Get('price-lookup')
  lookup(@Query('q') q: unknown) {
    return this.products.priceLookup(typeof q === 'string' ? q.slice(0, 100) : '');
  }

  @Get('stock-movements')
  movements(@Query(new Zod(historyQuery)) q: z.infer<typeof historyQuery>) {
    return this.products.movementsList(q);
  }

  @Get('price-changes')
  priceChanges(@Query(new Zod(historyQuery)) q: z.infer<typeof historyQuery>) {
    return this.products.priceChangesList(q);
  }
}

function requireRecent(a: Authenticated) {
  if (!AuthService.recentlyAuthenticated(a)) throw new AppError('REAUTH_REQUIRED', 403, 'Confirmá tu contraseña para continuar');
}
