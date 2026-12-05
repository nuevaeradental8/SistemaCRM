import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../../common/auth-context';
import { Zod } from '../../common/validation';
import { AuditService } from './audit.service';

const querySchema = z
  .object({
    userId: z.string().regex(/^[a-f0-9]{24}$/).optional(),
    action: z.string().max(60).optional(),
    entity: z.string().max(40).optional(),
    entityId: z.string().max(60).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
  })
  .strict();

@Controller('audit-log')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermission('audit.view')
  list(@Query(new Zod(querySchema)) q: z.infer<typeof querySchema>) {
    return this.audit.find(q);
  }
}
