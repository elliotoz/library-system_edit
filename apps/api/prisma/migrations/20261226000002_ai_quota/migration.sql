CREATE TABLE "ai_daily_quota" (
  "userId" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "count" INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY ("userId", "day")
);
