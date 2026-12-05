ALTER TABLE "AgentRun" ADD COLUMN "userId" TEXT;

CREATE INDEX "AgentRun_userId_createdAt_idx" ON "AgentRun"("userId", "createdAt");

ALTER TABLE "AgentRun"
ADD CONSTRAINT "AgentRun_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
