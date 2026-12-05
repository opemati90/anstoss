-- Hand-added members of preset chats, and admin-only restores.
ALTER TABLE "ChannelMember" ADD COLUMN "granted" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ChannelMember" ADD COLUMN "adminLocked" BOOLEAN NOT NULL DEFAULT false;
-- Until now only club admins could remove or suspend someone in a chat.
UPDATE "ChannelMember" SET "adminLocked" = true WHERE "removed" = true OR "postingSuspended" = true;
