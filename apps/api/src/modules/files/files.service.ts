import { Controller, Get, Injectable, Module, Param, Query, Res } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Schema, type Model } from 'mongoose';
import { Public } from '../../common/auth-context';
import { config } from '../../common/config';
import { op } from '../../common/db';
import { hmac, safeEqual } from '../../common/crypto';
import { AppError, forbidden, notFound } from '../../common/errors';

// 16.5: archivos en el volumen `uploads`, fuera de la carpeta pública, con nombre UUID,
// servidos solo por URL firmada (HMAC, 5 minutos) que genera el backend después de verificar permisos.

export type FileKind = 'png' | 'jpeg' | 'webp' | 'pdf' | 'svg';
const MIME: Record<FileKind, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  pdf: 'application/pdf',
  svg: 'image/svg+xml',
};

/** Tipo real por magic bytes (16.6), sin confiar en la extensión ni en el Content-Type del navegador. */
export function detectKind(buf: Buffer): FileKind | null {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  const head = buf.subarray(0, 1024).toString('utf8').trimStart();
  // eslint-disable-next-line security/detect-unsafe-regex -- se aplica sobre 1 KB como máximo
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head)) {
    // Un SVG con scripts o manejadores de eventos se rechaza.
    const all = buf.toString('utf8');
    if (/<script|\son\w+\s*=|javascript:|<foreignObject/i.test(all)) return null;
    return 'svg';
  }
  return null;
}

export const fileSchema = new Schema(
  {
    _id: String,
    kind: { type: String, required: true },
    size: { type: Number, required: true },
    purpose: { type: String, required: true },
    createdBy: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, versionKey: false },
);

const URL_TTL_MS = 5 * 60_000;
const sign = (id: string, exp: number) => hmac(Buffer.from(config().FILE_URL_SIGNING_KEY, 'base64'), `${id}.${exp}`);

@Injectable()
export class FilesService {
  constructor(@InjectModel('File') private readonly files: Model<{ _id: string; kind: FileKind; size: number; purpose: string; createdBy: string | null }>) {}

  private dir() {
    return resolve(config().UPLOADS_DIR);
  }

  async save(buf: Buffer, opts: { purpose: string; allowed: FileKind[]; maxBytes: number; userId?: string }) {
    if (buf.length > opts.maxBytes) {
      throw new AppError('VALIDATION_ERROR', 413, `El archivo supera el máximo de ${Math.round(opts.maxBytes / 1024 / 1024)} MB`);
    }
    const kind = detectKind(buf);
    if (!kind || !opts.allowed.includes(kind)) {
      throw new AppError('VALIDATION_ERROR', 400, `Tipo de archivo no permitido. Se aceptan: ${opts.allowed.join(', ').toUpperCase()}`);
    }
    const id = randomUUID();
    // Rutas armadas con UPLOADS_DIR y un UUID generado acá o validado en read(): no hay datos del cliente.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    await mkdir(this.dir(), { recursive: true });
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    await writeFile(join(this.dir(), id), buf, { flag: 'wx' });
    await this.files.create({ _id: id, kind, size: buf.length, purpose: opts.purpose, createdBy: opts.userId ?? null });
    return id;
  }

  signedUrl(id: string) {
    const exp = Date.now() + URL_TTL_MS;
    return `/api/v1/files/${id}?exp=${exp}&sig=${sign(id, exp)}`;
  }

  /** Lectura interna (por ejemplo, el logo para los PDF). Sin firma: no se expone por HTTP. */
  async readById(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    const meta = await this.files.findById(id).lean();
    if (!meta) return null;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- id validado con regex de UUID
    return { kind: meta.kind, data: await readFile(join(this.dir(), id)) };
  }

  async read(id: string, exp: string, sig: string) {
    const expMs = Number(exp);
    if (!/^[0-9a-f-]{36}$/.test(id) || !Number.isFinite(expMs) || expMs < Date.now() || !safeEqual(sign(id, expMs), String(sig))) {
      throw forbidden('El enlace venció o no es válido');
    }
    const meta = await this.files.findById(id).lean();
    if (!meta) throw notFound();
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- id validado con regex de UUID
    return { kind: meta.kind, data: await readFile(join(this.dir(), id)) };
  }

  /** Borra el archivo y sus metadatos (conservación de conversaciones, 10.6.7). Devuelve los bytes liberados. */
  async remove(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) return 0;
    const meta = await this.files.findByIdAndDelete(id).lean();
    await rm(join(this.dir(), id), { force: true });
    return meta?.size ?? 0;
  }

  async sizes(ids: string[]) {
    const rows = await this.files.find({ _id: op({ $in: ids }) }, { size: 1 }).lean();
    return rows.reduce((a, r) => a + r.size, 0);
  }
}

@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}

  /** Público: lo autoriza la firma de la URL, generada después de verificar permisos. */
  @Public()
  @Get(':id')
  async get(@Param('id') id: string, @Query('exp') exp: string, @Query('sig') sig: string, @Res() res: Response) {
    const f = await this.files.read(id, exp, sig);
    res.setHeader('Content-Type', MIME[f.kind]);
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Content-Disposition', f.kind === 'pdf' ? 'attachment' : 'inline');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(f.data);
  }
}

@Module({
  imports: [MongooseModule.forFeature([{ name: 'File', schema: fileSchema }])],
  providers: [FilesService],
  controllers: [FilesController],
  exports: [FilesService],
})
export class FilesModule {}
