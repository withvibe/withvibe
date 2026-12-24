-- Built-in agents became user-editable, which includes their seed skills.
-- A seed skill can't be hard-deleted (AgentSeedService gap-fills missing seed
-- slugs on every env/workspace touch, so it would reappear), hence an on/off
-- flag instead. Additive, defaulted — existing rows stay enabled.
ALTER TABLE "AgentSkill"
  ADD COLUMN IF NOT EXISTS "enabled" BOOLEAN NOT NULL DEFAULT true;
