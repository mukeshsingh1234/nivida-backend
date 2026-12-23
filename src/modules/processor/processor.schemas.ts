import { z } from 'zod';

/** The payload of tender.collected, as the collector publishes it (collector.md, Overview). */
export const collectedTenderSchema = z.object({
  correlation_id: z.string().min(1),
  source_id: z.number().int().positive(),
  external_id: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1),
  organisation: z.string(),
  /** The text the portal shows; see parsePortalDate. */
  closing_at: z.string().nullable(),
  detail_url: z.string().nullable(),
  document_urls: z.array(z.string()),
  collected_at: z.iso.datetime(),
});

export type CollectedTender = z.infer<typeof collectedTenderSchema>;

const TENDER_ID_MESSAGE = 'Tender id must be a positive whole number.';

/** Path parameter of /tenders/{id}. */
export const tenderIdParamsSchema = z.object({
  id: z.coerce
    .number({ error: TENDER_ID_MESSAGE })
    .int(TENDER_ID_MESSAGE)
    .positive(TENDER_ID_MESSAGE),
});

export type TenderIdParams = z.infer<typeof tenderIdParamsSchema>;
