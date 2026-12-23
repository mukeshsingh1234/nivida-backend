import { Router } from 'express';

import { requireAuth } from '../../shared/middleware/auth';
import { validate } from '../../shared/middleware/validate-request';
import { tenderIdParamsSchema } from './processor.schemas';
import type { TenderIdParams } from './processor.schemas';
import type { ProcessorService } from './processor.service';
import { tenderBody } from './tender-view.schemas';

export type TenderRouterDeps = { service: ProcessorService; jwtSecret: string };

/** GET /tenders/{id} (api-contracts.md, Tenders and recommendations). */
export function createTenderRouter({ service, jwtSecret }: TenderRouterDeps): Router {
  const router = Router();
  router.get(
    '/tenders/:id',
    requireAuth(jwtSecret),
    validate({ params: tenderIdParamsSchema }),
    async (req, res, next) => {
      const { id } = req.params as unknown as TenderIdParams;
      const result = await service.getTender(id);
      result.match((tender) => res.json(tenderBody(tender)), next);
    },
  );
  return router;
}
