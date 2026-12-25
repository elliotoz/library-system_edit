ALTER TABLE "users" ADD COLUMN "sessionVersion" INTEGER NOT NULL DEFAULT 0;
UPDATE "users" SET "passwordResetToken" = NULL, "passwordResetExpiry" = NULL, "emailVerificationToken" = NULL, "emailVerificationExpiry" = NULL;
