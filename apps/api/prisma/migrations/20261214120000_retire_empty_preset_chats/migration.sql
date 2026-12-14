-- New clubs start with two chats (Team, Coaches). Existing clubs still carry
-- the older presets; hide the ones nobody has used. Only chats that are empty,
-- still carry their default name, have no description and were never edited are archived (not
-- deleted): posting an announcement brings that chat back, and any club can
-- create the others again.
UPDATE "Channel" AS c
SET "archivedAt" = NOW()
WHERE c."archivedAt" IS NULL
  AND (
    (c."kind" = 'ANNOUNCEMENTS' AND c."name" = 'Announcements')
    OR (c."kind" = 'CLUB_NEWS' AND c."name" = 'Club news')
    OR (c."kind" = 'PARENTS' AND c."name" = 'Parents')
    OR (c."kind" = 'COACHES' AND c."teamId" IS NULL AND c."name" = 'Staff room')
  )
  AND c."description" IS NULL
  AND NOT EXISTS (SELECT 1 FROM "Message" m WHERE m."channelId" = c."id")
  AND NOT EXISTS (
    SELECT 1 FROM "ChannelMember" cm
    WHERE cm."channelId" = c."id" AND (cm."granted" = true OR cm."removed" = true OR cm."postingSuspended" = true)
  );
