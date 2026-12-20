-- 001: extensions used by later migrations.
-- pgvector stores tender and business profile embeddings (architecture.md Section 10).
CREATE EXTENSION IF NOT EXISTS vector;
