-- Hand-added members of preset chats.
ALTER TABLE "ChannelMember" ADD COLUMN "granted" BOOLEAN NOT NULL DEFAULT false;
