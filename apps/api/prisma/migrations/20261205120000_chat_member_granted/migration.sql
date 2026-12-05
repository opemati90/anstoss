-- Hand-added members of preset chats, and admin-only restores.
ALTER TABLE "ChannelMember" ADD COLUMN "granted" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ChannelMember" ADD COLUMN "adminLocked" BOOLEAN NOT NULL DEFAULT false;
