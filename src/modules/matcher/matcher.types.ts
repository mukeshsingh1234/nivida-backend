export type OpportunityType = 'tender' | 'grant' | 'auction' | 'rfp';
export type FeedbackReason = 'wrong_area' | 'wrong_work' | 'too_big' | 'too_small' | 'other';

export type BusinessProfile = {
  description: string;
  states: string[];
  minValue: number | null;
  maxValue: number | null;
  types: OpportunityType[];
  updatedAt: Date;
};

export type Signal = {
  tenderId: number;
  signal: 'relevant' | 'not_relevant' | 'saved';
  reason: FeedbackReason | null;
};
