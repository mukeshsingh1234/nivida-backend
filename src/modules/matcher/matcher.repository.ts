import type { Db, DbClient } from '../../database/db';
import type {
  Answer,
  BusinessProfile,
  FeedbackChannel,
  FeedbackReason,
  FeedbackStats,
  Match,
  OpportunityType,
  ProfileInput,
  UserState,
} from './matcher.types';

type ProfileRow = {
  user_id: string;
  description: string;
  states: string[];
  min_value: string | null;
  max_value: string | null;
  types: OpportunityType[];
  match_threshold: number;
  feedback_stats: FeedbackStats;
  updated_at: Date;
};

// types is an array of an enum: pg returns it as text unless it is cast.
const PROFILE_COLUMNS = `user_id, description, states, min_value, max_value, types::text[] AS types,
  match_threshold, feedback_stats, updated_at`;

const toProfile = (row: ProfileRow): BusinessProfile => ({
  userId: Number(row.user_id),
  description: row.description,
  states: row.states,
  minValue: row.min_value === null ? null : Number(row.min_value),
  maxValue: row.max_value === null ? null : Number(row.max_value),
  types: row.types,
  matchThreshold: row.match_threshold,
  stats: row.feedback_stats,
  updatedAt: row.updated_at,
});

/** business_profiles, matches and feedback. Only this file has matcher SQL. */
export class MatcherRepository {
  constructor(private readonly db: Db) {}

  async findProfile(userId: number): Promise<BusinessProfile | undefined> {
    const { rows } = await this.db.query<ProfileRow>(
      `SELECT ${PROFILE_COLUMNS} FROM business_profiles WHERE user_id = $1`,
      [userId],
    );
    return rows[0] ? toProfile(rows[0]) : undefined;
  }

  /** Profiles after this user id, for going through all of them in batches. */
  async listProfiles(afterUserId: number, limit: number): Promise<BusinessProfile[]> {
    const { rows } = await this.db.query<ProfileRow>(
      `SELECT ${PROFILE_COLUMNS} FROM business_profiles WHERE user_id > $1 ORDER BY user_id LIMIT $2`,
      [afterUserId, limit],
    );
    return rows.map(toProfile);
  }

  async saveProfile(tx: DbClient, userId: number, input: ProfileInput): Promise<BusinessProfile> {
    const { rows } = await tx.query<ProfileRow>(
      `INSERT INTO business_profiles (user_id, description, states, min_value, max_value, types)
       VALUES ($1, $2, $3, $4, $5, $6::opportunity_type[])
       ON CONFLICT (user_id) DO UPDATE
       SET description = excluded.description, states = excluded.states,
           min_value = excluded.min_value, max_value = excluded.max_value,
           types = excluded.types, updated_at = now()
       RETURNING ${PROFILE_COLUMNS}`,
      [userId, input.description, input.states, input.minValue, input.maxValue, input.types],
    );
    return toProfile(rows[0]!);
  }

  async saveStats(userId: number, stats: FeedbackStats): Promise<void> {
    await this.db.query('UPDATE business_profiles SET feedback_stats = $2 WHERE user_id = $1', [
      userId,
      JSON.stringify(stats),
    ]);
  }

  /** Saves the match. True when it did not exist before. */
  async upsertMatch(tx: DbClient, userId: number, match: Match): Promise<boolean> {
    const { rows } = await tx.query<{ created: boolean }>(
      `INSERT INTO matches (user_id, tender_id, score, reasons) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, tender_id) DO UPDATE
       SET score = excluded.score, reasons = excluded.reasons, updated_at = now()
       RETURNING (xmax = 0) AS created`,
      [userId, match.tenderId, match.score, match.reasons],
    );
    return rows[0]!.created;
  }

  /**
   * Users who matched the tender before it changed, or saved it, without those who marked it not
   * relevant. Later matches are new to the user and get the alert of a new tender instead.
   */
  async listUsersToTell(tenderId: number, changedAt: Date): Promise<number[]> {
    const { rows } = await this.db.query<{ user_id: string }>(
      `SELECT user_id FROM (
         SELECT user_id FROM matches WHERE tender_id = $1 AND created_at < $2
         UNION
         SELECT user_id FROM feedback WHERE tender_id = $1 AND signal = 'saved') AS known
       WHERE NOT EXISTS (
         SELECT 1 FROM feedback f
         WHERE f.user_id = known.user_id AND f.tender_id = $1 AND f.signal = 'not_relevant')
       ORDER BY user_id`,
      [tenderId, changedAt],
    );
    return rows.map((row) => Number(row.user_id));
  }

  async deleteMatches(tx: DbClient, tenderId: number, userIds: number[]): Promise<void> {
    await tx.query('DELETE FROM matches WHERE tender_id = $1 AND user_id = ANY ($2::bigint[])', [
      tenderId,
      userIds,
    ]);
  }

  /** Makes the user's matches exactly these. */
  async replaceMatches(tx: DbClient, userId: number, matches: Match[]): Promise<void> {
    await tx.query('DELETE FROM matches WHERE user_id = $1 AND tender_id <> ALL ($2::bigint[])', [
      userId,
      matches.map(({ tenderId }) => tenderId),
    ]);
    await tx.query(
      `INSERT INTO matches (user_id, tender_id, score, reasons)
       SELECT $1, m.tender_id, m.score,
              ARRAY(SELECT jsonb_array_elements_text(m.reasons))
       FROM jsonb_to_recordset($2::jsonb) AS m(tender_id bigint, score real, reasons jsonb)
       ON CONFLICT (user_id, tender_id) DO UPDATE
       SET score = excluded.score, reasons = excluded.reasons, updated_at = now()`,
      [
        userId,
        JSON.stringify(matches.map(({ tenderId, ...rest }) => ({ tender_id: tenderId, ...rest }))),
      ],
    );
  }

  /** The user's best matches, without the tenders they marked not relevant. */
  async listMatches(userId: number, limit: number): Promise<Match[]> {
    return this.selectMatches(
      `m.user_id = $1 AND NOT EXISTS (
         SELECT 1 FROM feedback f
         WHERE f.user_id = m.user_id AND f.tender_id = m.tender_id AND f.signal = 'not_relevant')
       ORDER BY m.score DESC, m.tender_id DESC LIMIT $2`,
      [userId, limit],
    );
  }

  async findMatches(userId: number, tenderIds: number[]): Promise<Match[]> {
    return this.selectMatches('m.user_id = $1 AND m.tender_id = ANY ($2::bigint[])', [
      userId,
      tenderIds,
    ]);
  }

  private async selectMatches(where: string, params: unknown[]): Promise<Match[]> {
    const { rows } = await this.db.query<{ tender_id: string; score: number; reasons: string[] }>(
      `SELECT m.tender_id, m.score, m.reasons FROM matches m WHERE ${where}`,
      params,
    );
    return rows.map((row) => ({
      tenderId: Number(row.tender_id),
      score: row.score,
      reasons: row.reasons,
    }));
  }

  /** Newest saved tenders first. */
  async listSaved(userId: number, limit: number): Promise<number[]> {
    const { rows } = await this.db.query<{ tender_id: string }>(
      `SELECT tender_id FROM feedback WHERE user_id = $1 AND signal = 'saved'
       ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    );
    return rows.map((row) => Number(row.tender_id));
  }

  async save(userId: number, tenderId: number): Promise<void> {
    await this.db.query(
      `INSERT INTO feedback (user_id, tender_id, signal, channel) VALUES ($1, $2, 'saved', 'web')
       ON CONFLICT DO NOTHING`,
      [userId, tenderId],
    );
  }

  async unsave(userId: number, tenderId: number): Promise<void> {
    await this.db.query(
      `DELETE FROM feedback WHERE user_id = $1 AND tender_id = $2 AND signal = 'saved'`,
      [userId, tenderId],
    );
  }

  async findStates(userId: number, tenderIds: number[]): Promise<Map<number, UserState>> {
    const states = new Map<number, UserState>(
      tenderIds.map((id) => [id, { saved: false, feedback: null }]),
    );
    const { rows } = await this.db.query<{
      tender_id: string;
      signal: 'relevant' | 'not_relevant' | 'saved';
      reason: FeedbackReason | null;
    }>(
      `SELECT tender_id, signal, reason FROM feedback
       WHERE user_id = $1 AND tender_id = ANY ($2::bigint[])`,
      [userId, tenderIds],
    );
    for (const row of rows) {
      const state = states.get(Number(row.tender_id))!;
      if (row.signal === 'saved') state.saved = true;
      else state.feedback = { relevant: row.signal === 'relevant', reason: row.reason };
    }
    return states;
  }

  /** The latest answer wins: one row per user and tender. */
  async saveAnswer(
    tx: DbClient,
    userId: number,
    tenderId: number,
    { relevant, reason }: Answer,
    channel: FeedbackChannel,
  ): Promise<Date> {
    const { rows } = await tx.query<{ updated_at: Date }>(
      `INSERT INTO feedback (user_id, tender_id, signal, reason, channel)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, tender_id) WHERE signal <> 'saved' DO UPDATE
       SET signal = excluded.signal, reason = excluded.reason, channel = excluded.channel,
           updated_at = now()
       RETURNING updated_at`,
      [userId, tenderId, relevant ? 'relevant' : 'not_relevant', reason, channel],
    );
    return rows[0]!.updated_at;
  }

  /** The user's newest answers, for the feedback statistics. */
  async listAnswers(
    userId: number,
    limit: number,
  ): Promise<{ tenderId: number; relevant: boolean }[]> {
    const { rows } = await this.db.query<{ tender_id: string; relevant: boolean }>(
      `SELECT tender_id, signal = 'relevant' AS relevant FROM feedback
       WHERE user_id = $1 AND signal <> 'saved' ORDER BY updated_at DESC LIMIT $2`,
      [userId, limit],
    );
    return rows.map((row) => ({ tenderId: Number(row.tender_id), relevant: row.relevant }));
  }

  /** Saved tenders stay: they are a list of the user, not a preference. */
  async deleteAnswers(tx: DbClient, userId: number): Promise<void> {
    await tx.query(`DELETE FROM feedback WHERE user_id = $1 AND signal <> 'saved'`, [userId]);
  }

  /** For nivida_feedback_relevant_ratio. */
  async relevantRatio(): Promise<number | undefined> {
    const { rows } = await this.db.query<{ ratio: number | null }>(
      `SELECT avg((signal = 'relevant')::int)::float8 AS ratio FROM feedback
       WHERE signal <> 'saved' AND updated_at > now() - interval '7 days'`,
    );
    return rows[0]?.ratio ?? undefined;
  }
}
