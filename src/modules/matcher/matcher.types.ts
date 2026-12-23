export type OpportunityType = 'tender' | 'grant' | 'auction' | 'rfp';
export type FeedbackReason = 'wrong_area' | 'wrong_work' | 'too_big' | 'too_small' | 'other';
export type FeedbackChannel = 'web' | 'email' | 'whatsapp';

export type ProfileInput = {
  description: string;
  states: string[];
  minValue: number | null;
  maxValue: number | null;
  types: OpportunityType[];
};

/** Work terms of the tenders the user answered, with how often each came up. */
export type FeedbackStats = {
  answers: number;
  liked: Record<string, number>;
  disliked: Record<string, number>;
};

export type BusinessProfile = ProfileInput & {
  userId: number;
  matchThreshold: number;
  stats: FeedbackStats;
  updatedAt: Date;
};

/** What scoring needs to know about a tender. The processor's TenderView has these fields. */
export type ScoredTender = {
  id: number;
  type: OpportunityType;
  title: string;
  state: string | null;
  district: string | null;
  value: number | null;
  closingAt: Date | null;
  openedAt: Date;
  category: string | null;
  keywords: string[];
  workDescription: string | null;
};

export type Match = { tenderId: number; score: number; reasons: string[] };

export type Answer = { relevant: boolean; reason: FeedbackReason | null };
/** What one user did with a tender. */
export type UserState = { saved: boolean; feedback: Answer | null };
