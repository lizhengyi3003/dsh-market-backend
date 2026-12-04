CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX "Plugin_title_trgm" ON "Plugin" USING GIN (title gin_trgm_ops);
CREATE INDEX "Plugin_description_trgm" ON "Plugin" USING GIN (description gin_trgm_ops);
CREATE INDEX "Plugin_packageName_trgm" ON "Plugin" USING GIN ("packageName" gin_trgm_ops);
