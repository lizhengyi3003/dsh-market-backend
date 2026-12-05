ALTER TABLE "User" ADD COLUMN "passwordHash" TEXT;

-- Retain legacy challenge rows while allowing the new purpose-bound flows.
ALTER TABLE "EmailChallenge" DROP CONSTRAINT "EmailChallenge_purpose_check";
ALTER TABLE "EmailChallenge" ADD CONSTRAINT "EmailChallenge_purpose_check"
    CHECK ("purpose" IN ('user', 'admin', 'register', 'reset'));

CREATE TABLE "CaptchaProof" (
    "keyHash" TEXT NOT NULL,
    "ipHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CaptchaProof_pkey" PRIMARY KEY ("keyHash")
);

CREATE INDEX "CaptchaProof_expiresAt_idx" ON "CaptchaProof"("expiresAt");

CREATE TABLE "AuthAttempt" (
    "keyHash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "windowStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "blockedUntil" TIMESTAMP(3),
    CONSTRAINT "AuthAttempt_pkey" PRIMARY KEY ("keyHash")
);

CREATE INDEX "AuthAttempt_blockedUntil_idx" ON "AuthAttempt"("blockedUntil");
