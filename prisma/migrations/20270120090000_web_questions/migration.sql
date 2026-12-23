-- A buyer without the app asked from the web store, so replies also go to them by email.
ALTER TABLE "Conversation" ADD COLUMN "askedOnWeb" BOOLEAN NOT NULL DEFAULT false;
