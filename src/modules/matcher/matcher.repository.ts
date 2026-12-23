import type { Db } from '../../database/db';
import type { BusinessProfile, FeedbackReason, OpportunityType, Signal } from './matcher.types';

type ProfileRow = {
  description: string;
  states: string[];
  min_value: string | null;
  max_value: string | null;
  types: OpportunityType[];
  updated_at: Date;
};

const PROFILE_COLUMNS = 'description, states, min_value, max_value, types::text[], updated_at';

const toProfile = (row: ProfileRow): BusinessProfile => ({
  description: row.description,
  states: row.states,
  minValue: row.min_value === null ? null : Number(row.min_value),
  maxValue: row.max_value === null ? null : Number(row.max_value),
  types: row.types,
  updatedAt: row.updated_at,
});

/** business_profiles and feedback. Only this file has matcher SQL. */
export class MatcherRepository {
  constructor(private readonly db: Db) {}

  async findProfile(userId: number): Promise<BusinessProfile | undefined> {
    const { rows } = await this.db.query<ProfileRow>(
      `SELECT ${PROFILE_COLUMNS} FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    return rows[0] && toProfile(rows[0]);
  }

  async saveProfile(
    userId: number,
    profile: Omit<BusinessProfile, 'updatedAt'>,
  ): Promise<BusinessProfile> {
    const { rows } = await this.db.query<ProfileRow>(
      `INSERT INTO business_profiles (user_id, description, states, min_value, max_value, types)
       VALUES ($1, $2, $3, $4, $5, $6::text[]::opportunity_type[])
       ON CONFLICT (user_id) DO UPDATE
       SET description = excluded.description, states = excluded.states,
           min_value = excluded.min_value, max_value = excluded.max_value,
           types = excluded.types, updated_at = now()
       RETURNING ${PROFILE_COLUMNS}`,
      [
        userId,
        profile.description,
        profile.states,
        profile.minValue,
        profile.maxValue,
        profile.types,
      ],
    );
    return toProfile(rows[0]!);
  }

  /** The user's newest signals, at most 1,000. */
  async findSignals(userId: number): Promise<Signal[]> {
    const { rows } = await this.db.query<{
      tender_id: string;
      signal: Signal['signal'];
      reason: FeedbackReason | null;
    }>(
      `SELECT tender_id, signal, reason FROM feedback
       WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1000`,
      [userId],
    );
    return rows.map((row) => ({
      tenderId: Number(row.tender_id),
      signal: row.signal,
      reason: row.reason,
    }));
  }

  async setSaved(userId: number, tenderId: number, saved: boolean): Promise<void> {
    await this.db.query(
      saved
        ? `INSERT INTO feedback (user_id, tender_id, signal) VALUES ($1, $2, 'saved')
           ON CONFLICT DO NOTHING`
        : `DELETE FROM feedback WHERE user_id = $1 AND tender_id = $2 AND signal = 'saved'`,
      [userId, tenderId],
    );
  }

  /** The latest answer replaces the earlier one. */
  async saveAnswer(
    userId: number,
    tenderId: number,
    relevant: boolean,
    reason: FeedbackReason | null,
  ): Promise<Date> {
    const { rows } = await this.db.query<{ updated_at: Date }>(
      `INSERT INTO feedback (user_id, tender_id, signal, reason) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, tender_id) WHERE signal <> 'saved'
       DO UPDATE SET signal = excluded.signal, reason = excluded.reason, updated_at = now()
       RETURNING updated_at`,
      [userId, tenderId, relevant ? 'relevant' : 'not_relevant', reason],
    );
    return rows[0]!.updated_at;
  }

  /** Clears the answers; saved tenders stay saved. */
  async clearAnswers(userId: number): Promise<void> {
    await this.db.query(`DELETE FROM feedback WHERE user_id = $1 AND signal <> 'saved'`, [userId]);
  }
}
