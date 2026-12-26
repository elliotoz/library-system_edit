DROP INDEX IF EXISTS "reservation_user_book_active_unique";
CREATE UNIQUE INDEX "reservation_user_book_active_unique"
ON "reservations" ("userId", "bookId")
WHERE status IN ('PENDING', 'APPROVED', 'READY_FOR_PICKUP');
