import type { BackupKind, BackupStatus } from '@ned/shared';
import { Schema, type Types } from 'mongoose';

// Modelos de Datos y sistema (sección 19 y 20). Sin dependencias de Nest: los usa también el contenedor de respaldos.

export interface BackupDoc {
  _id: Types.ObjectId;
  kind: BackupKind;
  status: BackupStatus;
  /** true mientras está pendiente o en curso: índice único parcial = una sola copia a la vez (19.3). */
  active: boolean;
  /** Turno programado (`2026-12-16 13:30`), único: el mismo turno no corre dos veces. */
  slot: string | null;
  note: string;
  requestedBy: Types.ObjectId | null;
  requestedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  durationMs: number | null;
  sizeBytes: number | null;
  /** Archivo cifrado en BACKUP_DIR (se borra a las 48 h). */
  file: string | null;
  /** Carpetas del almacenamiento externo donde quedó. */
  remote: string[];
  step: string;
  error: string | null;
  /** La vigilancia ya la revisó (aviso de falla o de tamaño). */
  checkedAt: Date | null;
}

export const backupSchema = new Schema<BackupDoc>(
  {
    kind: { type: String, required: true },
    status: { type: String, required: true },
    active: { type: Boolean, required: true },
    slot: { type: String, default: null },
    note: { type: String, default: '' },
    requestedBy: { type: Schema.Types.ObjectId, default: null },
    requestedAt: { type: Date, required: true },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    durationMs: { type: Number, default: null },
    sizeBytes: { type: Number, default: null },
    file: { type: String, default: null },
    remote: { type: [String], default: [] },
    step: { type: String, default: '' },
    error: { type: String, default: null },
    checkedAt: { type: Date, default: null },
  },
  { versionKey: false, collection: 'backups' },
);
backupSchema.index({ active: 1 }, { unique: true, partialFilterExpression: { active: true } });
backupSchema.index({ slot: 1 }, { unique: true, partialFilterExpression: { slot: { $type: 'string' } } });
backupSchema.index({ requestedAt: -1 });


/** Sección 20: cada importación queda registrada con su vista previa, sus errores y el resultado. */
export interface ImportRow {
  line: number;
  data: Record<string, unknown>;
  action: 'crear' | 'ajustar' | 'omitir' | 'error';
  note: string;
}
export interface ImportDoc {
  _id: Types.ObjectId;
  entity: 'clientes' | 'stock' | 'saldos';
  status: 'vista_previa' | 'aplicada';
  cutoff: string;
  filename: string;
  rows: ImportRow[];
  summary: { rows: number; apply: number; skip: number; errors: number };
  createdBy: Types.ObjectId | null;
  createdAt: Date;
  appliedAt: Date | null;
  appliedBy: Types.ObjectId | null;
  backupId: string | null;
}

export const importSchema = new Schema<ImportDoc>(
  {
    entity: { type: String, required: true },
    status: { type: String, required: true },
    cutoff: { type: String, required: true },
    filename: { type: String, default: '' },
    rows: { type: Schema.Types.Mixed, default: [] },
    summary: { type: Schema.Types.Mixed, required: true },
    createdBy: { type: Schema.Types.ObjectId, default: null },
    createdAt: { type: Date, required: true },
    appliedAt: { type: Date, default: null },
    appliedBy: { type: Schema.Types.ObjectId, default: null },
    backupId: { type: String, default: null },
  },
  { versionKey: false, collection: 'imports' },
);
importSchema.index({ createdAt: -1 });

export const SYSTEM_MODELS = { Backup: backupSchema, Import: importSchema } as const;
