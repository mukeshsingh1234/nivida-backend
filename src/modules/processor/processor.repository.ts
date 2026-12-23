import type { Db, DbClient } from '../../database/db';
import type {
  DocumentResult,
  MatchFilter,
  MatchTender,
  NormalizedTender,
  ProtectionStatus,
  StoredTender,
  TenderAi,
  TenderChange,
  TenderDetail,
} from './processor.types';
import type { AiInput } from './stages/ai-prompt';
import { COLLECTED_EVENT } from './tender-status';
import type { TenderEvent, TenderStatus } from './tender-status';

type TenderRow = {
  id: string;
  status: TenderStatus;
  title: string;
  organisation: string;
  state: string | null;
  closing_at: Date | null;
  fingerprint: string;
  url: string | null;
  document_urls: string[];
  last_seen_at: Date;
};

/** NUMERIC comes as text. */
const toNumber = (value: string | null) => (value === null ? null : Number(value));

/** tenders and its child tables. Only this file has processor SQL. */
export class ProcessorRepository {
  constructor(private readonly db: Db) {}

  /**
   * Saves a new tender as received, with its source, version 1, documents and first history row.
   * Returns undefined, and saves nothing, when the source already has this external id.
   */
  async insertTender(tx: DbClient, tender: NormalizedTender): Promise<number | undefined> {
    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO tenders (source_id, external_id, fingerprint, title, organisation, state, closing_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (source_id, external_id) DO NOTHING
       RETURNING id`,
      [
        tender.sourceId,
        tender.externalId,
        tender.fingerprint,
        tender.title,
        tender.organisation,
        tender.state,
        tender.closingAt,
      ],
    );
    if (!rows[0]) return undefined;
    const id = Number(rows[0].id);
    await tx.query(
      `INSERT INTO tender_sources (source_id, external_id, tender_id, url, first_seen_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $5)`,
      [tender.sourceId, tender.externalId, id, tender.url, tender.collectedAt],
    );
    await tx.query('INSERT INTO tender_versions (tender_id, version_no) VALUES ($1, 1)', [id]);
    await this.setDocuments(tx, id, tender.documentUrls);
    await this.addHistory(tx, id, null, 'received', COLLECTED_EVENT);
    return id;
  }

  /** The tender of this source and external id, locked until the transaction ends. */
  async findForUpdate(
    tx: DbClient,
    sourceId: number,
    externalId: string,
  ): Promise<StoredTender | undefined> {
    const { rows } = await tx.query<TenderRow>(
      `SELECT t.id, t.status, t.title, t.organisation, t.state, t.closing_at, t.fingerprint,
              s.url, s.last_seen_at,
              ARRAY(SELECT d.url FROM tender_documents d
                    JOIN tender_versions v ON v.id = d.version_id
                    WHERE v.tender_id = t.id AND v.version_no = t.current_version
                    ORDER BY d.id) AS document_urls
       FROM tender_sources s JOIN tenders t ON t.id = s.tender_id
       WHERE s.source_id = $1 AND s.external_id = $2
       FOR UPDATE OF s, t`,
      [sourceId, externalId],
    );
    const row = rows[0];
    return row
      ? {
          id: Number(row.id),
          status: row.status,
          title: row.title,
          organisation: row.organisation,
          state: row.state,
          closingAt: row.closing_at,
          fingerprint: row.fingerprint,
          url: row.url,
          documentUrls: row.document_urls,
          lastSeenAt: row.last_seen_at,
        }
      : undefined;
  }

  async markSeen(tx: DbClient, tender: NormalizedTender): Promise<void> {
    await tx.query(
      `UPDATE tender_sources SET last_seen_at = $3, url = $4
       WHERE source_id = $1 AND external_id = $2`,
      [tender.sourceId, tender.externalId, tender.collectedAt, tender.url],
    );
  }

  /** Overwrites the listing data of a tender that no user has seen yet; the AI reads it again. */
  async replaceListing(tx: DbClient, id: number, tender: NormalizedTender): Promise<void> {
    await tx.query(
      `UPDATE tenders SET title = $2, organisation = $3, state = $4, closing_at = $5,
         fingerprint = $6, district = NULL, value_inr = NULL, emd_inr = NULL, published_at = NULL,
         updated_at = now()
       WHERE id = $1`,
      [id, tender.title, tender.organisation, tender.state, tender.closingAt, tender.fingerprint],
    );
    await tx.query('DELETE FROM tender_ai WHERE tender_id = $1', [id]);
    await this.setDocuments(tx, id, tender.documentUrls);
  }

  /** Starts the next version; its documents are set by replaceListing. */
  async addVersion(tx: DbClient, id: number): Promise<void> {
    await tx.query(
      `WITH next AS (
         UPDATE tenders SET current_version = current_version + 1 WHERE id = $1
         RETURNING id, current_version
       )
       INSERT INTO tender_versions (tender_id, version_no) SELECT id, current_version FROM next`,
      [id],
    );
  }

  async addChanges(tx: DbClient, id: number, changes: TenderChange[]): Promise<void> {
    await tx.query(
      `UPDATE tender_versions v
       SET changes_json = coalesce(v.changes_json, '[]'::jsonb) || $2::jsonb
       FROM tenders t
       WHERE t.id = $1 AND v.tender_id = t.id AND v.version_no = t.current_version`,
      [id, JSON.stringify(changes)],
    );
  }

  async lockTender(
    tx: DbClient,
    id: number,
  ): Promise<{ id: number; status: TenderStatus; version: number } | undefined> {
    const { rows } = await tx.query<{ status: TenderStatus; current_version: number }>(
      'SELECT status, current_version FROM tenders WHERE id = $1 FOR UPDATE',
      [id],
    );
    return rows[0] && { id, status: rows[0].status, version: rows[0].current_version };
  }

  /** Tenders still in the pipeline that nothing has touched since `before` (a time in ms). */
  async findWaiting(before: number): Promise<number[]> {
    const { rows } = await this.db.query<{ id: string }>(
      `SELECT id FROM tenders WHERE status IN ('received', 'amended') AND updated_at < $1
       ORDER BY id LIMIT 5000`,
      [new Date(before)],
    );
    return rows.map((row) => Number(row.id));
  }

  async findExpired(now: Date): Promise<number[]> {
    const { rows } = await this.db.query<{ id: string }>(
      `SELECT id FROM tenders WHERE status = 'open' AND closing_at < $1 ORDER BY id LIMIT 5000`,
      [now],
    );
    return rows.map((row) => Number(row.id));
  }

  async findDetail(id: number): Promise<TenderDetail | undefined> {
    const { rows } = await this.db.query<{
      title: string;
      organisation: string;
      state: string | null;
      value_inr: string | null;
      emd_inr: string | null;
      published_at: Date | null;
      closing_at: Date | null;
      status: TenderStatus;
      summary: string | null;
      fields_json: Record<string, unknown> | null;
    }>(
      `SELECT t.title, t.organisation, t.state, t.value_inr, t.emd_inr, t.published_at,
              t.closing_at, t.status, a.summary, a.fields_json
       FROM tenders t LEFT JOIN tender_ai a ON a.tender_id = t.id
       WHERE t.id = $1`,
      [id],
    );
    const row = rows[0];
    if (!row) return undefined;
    const [documents, sources, versions] = await Promise.all([
      this.db.query<{ url: string; protection: ProtectionStatus }>(
        `SELECT d.url, d.protection_status AS protection
         FROM tenders t
         JOIN tender_versions v ON v.tender_id = t.id AND v.version_no = t.current_version
         JOIN tender_documents d ON d.version_id = v.id
         WHERE t.id = $1 AND d.protection_status IS NOT NULL
         ORDER BY d.id`,
        [id],
      ),
      this.db.query<{ portal: string; url: string }>(
        `SELECT s.name AS portal, coalesce(ts.url, s.base_url) AS url
         FROM tender_sources ts JOIN sources s ON s.id = ts.source_id
         WHERE ts.tender_id = $1
         ORDER BY ts.first_seen_at`,
        [id],
      ),
      this.db.query<{ at: Date; changes: TenderChange[] | null }>(
        `SELECT created_at AS at, changes_json AS changes FROM tender_versions
         WHERE tender_id = $1 AND version_no > 1
         ORDER BY version_no DESC`,
        [id],
      ),
    ]);
    return {
      id,
      title: row.title,
      organisation: row.organisation,
      state: row.state,
      valueInr: toNumber(row.value_inr),
      emdInr: toNumber(row.emd_inr),
      publishedAt: row.published_at,
      closingAt: row.closing_at,
      status: row.status,
      summary: row.summary,
      fields: row.fields_json,
      documents: documents.rows,
      sources: sources.rows,
      amendments: versions.rows.map(({ at, changes }) => ({ at, changes: changes ?? [] })),
    };
  }

  /** Open and amended tenders that are not over, newest first. Unknown values pass a filter. */
  async findForMatching(filter: MatchFilter, now: Date): Promise<MatchTender[]> {
    const { rows } = await this.db.query<{
      id: string;
      title: string;
      organisation: string;
      state: string | null;
      district: string | null;
      value_inr: string | null;
      closing_at: Date | null;
      created_at: Date;
      status: 'open' | 'amended';
      about: string;
    }>(
      `SELECT t.id, t.title, t.organisation, t.state, t.district, t.value_inr, t.closing_at,
              t.created_at, t.status,
              concat_ws(' ', a.summary, a.fields_json #>> '{work,category}',
                        a.fields_json #>> '{work,work_description}',
                        a.fields_json #>> '{work,keywords}') AS about
       FROM tenders t LEFT JOIN tender_ai a ON a.tender_id = t.id
       WHERE t.status IN ('open', 'amended')
         AND (t.closing_at IS NULL OR t.closing_at > $1)
         AND ($2::text[] IS NULL OR t.state IS NULL OR t.state = ANY ($2))
         AND ($3::text[] IS NULL OR t.type::text = ANY ($3))
         AND ($4::numeric IS NULL OR t.value_inr IS NULL OR t.value_inr >= $4)
         AND ($5::numeric IS NULL OR t.value_inr IS NULL OR t.value_inr <= $5)
         AND ($6::timestamptz IS NULL OR t.closing_at <= $6)
         AND ($7::bigint[] IS NULL OR t.id = ANY ($7))
       ORDER BY t.id DESC
       LIMIT 5000`,
      [
        now,
        filter.states ?? null,
        filter.types ?? null,
        filter.minValue ?? null,
        filter.maxValue ?? null,
        filter.closingBefore ?? null,
        filter.ids ?? null,
      ],
    );
    return rows.map((row) => ({
      id: Number(row.id),
      title: row.title,
      organisation: row.organisation,
      state: row.state,
      district: row.district,
      valueInr: toNumber(row.value_inr),
      closingAt: row.closing_at,
      createdAt: row.created_at,
      status: row.status,
      about: row.about,
    }));
  }

  /** Changes the status only if it is still `from`. Returns false when it is not. */
  async updateStatus(
    tx: DbClient,
    id: number,
    from: TenderStatus,
    to: TenderStatus,
    event: TenderEvent,
  ): Promise<boolean> {
    const { rowCount } = await tx.query(
      'UPDATE tenders SET status = $3, updated_at = now() WHERE id = $1 AND status = $2',
      [id, from, to],
    );
    if (!rowCount) return false;
    await this.addHistory(tx, id, from, to, event);
    return true;
  }

  /** Documents of the current version that were not downloaded yet. */
  async findPendingDocuments(tenderId: number): Promise<{ id: number; url: string }[]> {
    const { rows } = await this.db.query<{ id: string; url: string }>(
      `SELECT d.id, d.url
       FROM tenders t
       JOIN tender_versions v ON v.tender_id = t.id AND v.version_no = t.current_version
       JOIN tender_documents d ON d.version_id = v.id
       WHERE t.id = $1 AND d.protection_status IS NULL
       ORDER BY d.id`,
      [tenderId],
    );
    return rows.map((row) => ({ id: Number(row.id), url: row.url }));
  }

  /** Does nothing when the document was removed from the tender during its download. */
  async saveDocument(id: number, document: DocumentResult): Promise<void> {
    await this.db.query(
      `UPDATE tender_documents
       SET protection_status = $2, storage_path = $3, sha256 = $4, size_bytes = $5
       WHERE id = $1`,
      [id, document.protectionStatus, document.storagePath, document.sha256, document.sizeBytes],
    );
  }

  /** Readable documents of the current version whose text was not read yet. */
  async findDocumentsWithoutText(tenderId: number): Promise<{ id: number; storagePath: string }[]> {
    const { rows } = await this.db.query<{ id: string; storage_path: string }>(
      `SELECT d.id, d.storage_path
       FROM tenders t
       JOIN tender_versions v ON v.tender_id = t.id AND v.version_no = t.current_version
       JOIN tender_documents d ON d.version_id = v.id
       WHERE t.id = $1 AND d.protection_status = 'readable' AND d.storage_path IS NOT NULL
         AND d.extracted_text IS NULL
       ORDER BY d.id`,
      [tenderId],
    );
    return rows.map((row) => ({ id: Number(row.id), storagePath: row.storage_path }));
  }

  async saveText(documentId: number, text: string): Promise<void> {
    await this.db.query('UPDATE tender_documents SET extracted_text = $2 WHERE id = $1', [
      documentId,
      text,
    ]);
  }

  /** What the AI stage reads, or undefined when the tender has an AI result already. */
  async findAiInput(tenderId: number): Promise<AiInput | undefined> {
    const { rows } = await this.db.query<{
      title: string;
      organisation: string;
      closing_at: Date | null;
      texts: string[];
      documents_locked: boolean;
    }>(
      `SELECT t.title, t.organisation, t.closing_at,
              coalesce(array_agg(d.extracted_text ORDER BY d.id)
                       FILTER (WHERE d.extracted_text <> ''), '{}') AS texts,
              coalesce(bool_or(d.protection_status IN ('protected', 'login_required')), false)
                AS documents_locked
       FROM tenders t
       JOIN tender_versions v ON v.tender_id = t.id AND v.version_no = t.current_version
       LEFT JOIN tender_documents d ON d.version_id = v.id
       WHERE t.id = $1 AND NOT EXISTS (SELECT 1 FROM tender_ai a WHERE a.tender_id = t.id)
       GROUP BY t.id`,
      [tenderId],
    );
    const row = rows[0];
    return row
      ? {
          title: row.title,
          organisation: row.organisation,
          closingAt: row.closing_at,
          texts: row.texts,
          documentsLocked: row.documents_locked,
        }
      : undefined;
  }

  /** Saves the AI result and fills the columns of the tender that are still empty. */
  async saveAi(tx: DbClient, tenderId: number, ai: TenderAi): Promise<void> {
    await tx.query(
      `INSERT INTO tender_ai (tender_id, summary, fields_json, schema_version, model)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tender_id) DO UPDATE
       SET summary = excluded.summary, fields_json = excluded.fields_json,
           schema_version = excluded.schema_version, model = excluded.model, created_at = now()`,
      [tenderId, ai.summary, JSON.stringify(ai.fields), ai.schemaVersion, ai.model],
    );
    const { state, district, valueInr, emdInr, publishedAt, closingAt } = ai.listing;
    await tx.query(
      `UPDATE tenders
       SET state = coalesce(state, $2), district = coalesce(district, $3),
           value_inr = coalesce(value_inr, $4), emd_inr = coalesce(emd_inr, $5),
           published_at = coalesce(published_at, $6), closing_at = coalesce(closing_at, $7),
           updated_at = now()
       WHERE id = $1`,
      [tenderId, state, district, valueInr, emdInr, publishedAt, closingAt],
    );
  }

  /** Makes the current version's documents exactly these URLs; rows that stay are untouched. */
  private async setDocuments(tx: DbClient, tenderId: number, urls: string[]): Promise<void> {
    await tx.query(
      `DELETE FROM tender_documents d USING tender_versions v, tenders t
       WHERE d.version_id = v.id AND v.tender_id = t.id AND v.version_no = t.current_version
         AND t.id = $1 AND d.url <> ALL ($2::text[])`,
      [tenderId, urls],
    );
    await tx.query(
      `INSERT INTO tender_documents (version_id, url)
       SELECT v.id, u.url
       FROM tenders t
       JOIN tender_versions v ON v.tender_id = t.id AND v.version_no = t.current_version
       CROSS JOIN unnest($2::text[]) WITH ORDINALITY AS u(url, n)
       WHERE t.id = $1
       ORDER BY u.n
       ON CONFLICT (version_id, url) DO NOTHING`,
      [tenderId, urls],
    );
  }

  private async addHistory(
    tx: DbClient,
    tenderId: number,
    from: TenderStatus | null,
    to: TenderStatus,
    event: TenderEvent | typeof COLLECTED_EVENT,
  ): Promise<void> {
    await tx.query(
      `INSERT INTO tender_status_history (tender_id, from_status, to_status, event)
       VALUES ($1, $2, $3, $4)`,
      [tenderId, from, to, event],
    );
  }
}
