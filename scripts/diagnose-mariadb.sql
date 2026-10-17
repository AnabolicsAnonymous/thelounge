-- Diagnostics for the MariaDB message store.
--
--   mysql -u thelounge -p thelounge < scripts/diagnose-mariadb.sql
--
-- Set @u and @chan below first. Everything here is read-only.
--
-- This answers three questions the code cannot:
--   1. is any history actually MISSING, or does search just stop at 100 results?
--   2. is the FULLTEXT index still there, and does it matter any more?
--   3. how many rows carry a full hostmask where a nick belongs?

SET @u    := 'Anabol';   -- The Lounge username (the `user` column)
SET @chan := '#ulcx';    -- lowercase; the column is utf8mb4_unicode_ci so case does not matter


-- ===========================================================================
-- 0. Server facts. A buffer pool far smaller than the table means every query
--    that leaves the index is a disk seek, and no query rewrite will feel fast.
-- ===========================================================================
SELECT VERSION() AS server;

SELECT @@innodb_buffer_pool_size / 1048576          AS buffer_pool_mb,
       @@innodb_ft_min_token_size                   AS ft_min_token,
       @@innodb_ft_enable_stopword                  AS ft_stopwords,
       @@max_connections                            AS max_connections;

SELECT table_rows,
       ROUND(data_length  / 1048576) AS data_mb,
       ROUND(index_length / 1048576) AS index_mb
FROM   information_schema.tables
WHERE  table_schema = DATABASE() AND table_name = 'messages';
-- Compare buffer_pool_mb against data_mb. Under ~25% and the box is seek-bound.


-- ===========================================================================
-- 1. Which indexes exist. text_ft is the FULLTEXT index the migration drops
--    for the duration of the load and only restores at the very end.
-- ===========================================================================
SELECT index_name, seq_in_index, column_name, index_type
FROM   information_schema.statistics
WHERE  table_schema = DATABASE() AND table_name = 'messages'
ORDER  BY index_name, seq_in_index;
-- No FULLTEXT row => the migration was interrupted between its DROP and its
-- rebuild. Channel-scoped search no longer needs it, but until this fork's
-- changes are deployed every search errors and silently returns "no results".
-- Recovery:  ALTER TABLE messages ADD FULLTEXT KEY text_ft (text);


-- ===========================================================================
-- 2. Is history missing, or is search just capped at 100 rows?
--    This is THE question behind "search cuts off at June".
-- ===========================================================================
SET @net := (SELECT network FROM messages
             WHERE user = @u AND channel = @chan
             GROUP BY network ORDER BY COUNT(*) DESC LIMIT 1);

SELECT @net AS network_uuid;

SELECT DATE_FORMAT(FROM_UNIXTIME(time / 1000), '%Y-%m')      AS ym,
       COUNT(*)                                              AS rows_all,
       SUM(type = 'message')                                 AS msg_rows,
       SUM(type = 'action')                                  AS action_rows,
       SUM(type = 'message' AND (text IS NULL OR text = '')) AS text_missing,
       SUM(msgid IS NULL)                                    AS no_msgid,
       SUM(text LIKE '%mornin%')                             AS like_hits
FROM   messages
WHERE  user = @u AND network = @net AND channel = @chan
GROUP  BY ym
ORDER  BY ym;
--
-- READ IT LIKE THIS:
--   rows_all present in every month back to the start of the channel
--     => nothing was lost. The June boundary is the 100-result cap, and the
--        keyset paging in this fork fixes it.
--   rows_all drops to zero for everything OLDER than some date
--     => the --resume cursor bug skipped that span. It used a row COUNT as a
--        position into the source, so it skips the OLDEST rows first.
--        Re-run the migration for that user against the source sqlite file.
--   text_missing large in older months while rows_all is healthy
--     => those rows exist in scrollback but are invisible to search.
--   action_rows non-zero
--     => those /me lines were unfindable before this fork widened the type
--        filter to ('message','action','notice').


-- ===========================================================================
-- 3. Did an importer write a channel or network the live server disagrees with?
--    A second row here for the same logical channel means part of the history
--    is orphaned from both search and scrollback.
-- ===========================================================================
SELECT network, channel, COUNT(*) AS c,
       FROM_UNIXTIME(MIN(time) / 1000) AS first_seen,
       FROM_UNIXTIME(MAX(time) / 1000) AS last_seen
FROM   messages
WHERE  user = @u AND channel LIKE CONCAT('%', SUBSTRING(@chan, 2), '%')
GROUP  BY network, channel
ORDER  BY c DESC;


-- ===========================================================================
-- 4. The "weird full hostmask thing". halloy serialises its user as one
--    string, and the importer never split it at '!', so the whole
--    nick!user@host mask landed in from.nick.
-- ===========================================================================
SELECT COUNT(*)                            AS bad_rows,
       COUNT(DISTINCT channel)             AS channels,
       FROM_UNIXTIME(MIN(time) / 1000)     AS first_seen,
       FROM_UNIXTIME(MAX(time) / 1000)     AS last_seen
FROM   messages
WHERE  user = @u AND JSON_VALUE(msg, '$.from.nick') REGEXP '[!@ ]';

-- Sample them, and confirm they are halloy's (msgid NULL, no $.hostmask):
SELECT type,
       msgid IS NULL                       AS no_msgid,
       JSON_EXTRACT(msg, '$.hostmask') IS NULL AS no_hostmask,
       COUNT(*)                            AS n,
       MIN(JSON_VALUE(msg, '$.from.nick')) AS example
FROM   messages
WHERE  user = @u AND JSON_VALUE(msg, '$.from.nick') REGEXP '[!@ ]'
GROUP  BY type, no_msgid, no_hostmask
ORDER  BY n DESC;
-- Repair with:  node scripts/repair-halloy-nicks.ts --user <name> --dry-run
-- then re-run without --dry-run.


-- ===========================================================================
-- 5. Reaction rows. Nothing ever deleted these before this fork, so a large
--    count here on a small install is the unbounded-growth bug.
-- ===========================================================================
SELECT COUNT(*) AS reaction_rows,
       SUM(CHAR_LENGTH(target) > 64) AS oversized_targets
FROM   reactions WHERE user = @u;

-- Reactions whose target no longer names a stored message (orphans that no
-- code path could reclaim):
SELECT COUNT(*) AS orphaned
FROM   reactions r
LEFT   JOIN messages m ON m.user = r.user AND m.msgid = r.target
WHERE  r.user = @u AND m.id IS NULL;


-- ===========================================================================
-- 6. Prove the search fix. (a) is what the old code did, (b) is what this
--    fork does now. Run both and compare the wall clock.
-- ===========================================================================
SET @t0 := NOW(6);
SELECT COUNT(*) FROM (
  SELECT id FROM messages
  WHERE  user = @u AND type = 'message'
    AND  MATCH(text) AGAINST ('"mornin"' IN BOOLEAN MODE)
    AND  network = @net AND channel = @chan
  ORDER  BY time DESC, id DESC LIMIT 100) x;
SELECT TIMESTAMPDIFF(MICROSECOND, @t0, NOW(6)) / 1000 AS old_fulltext_ms;

SET @t0 := NOW(6);
SELECT COUNT(*) FROM (
  SELECT id FROM messages FORCE INDEX (user_network_channel_time)
  WHERE  user = @u AND network = @net AND channel = @chan
    AND  type IN ('message', 'action', 'notice')
    AND  text LIKE '%mornin%'
  ORDER  BY time DESC, id DESC LIMIT 100) x;
SELECT TIMESTAMPDIFF(MICROSECOND, @t0, NOW(6)) / 1000 AS new_scoped_like_ms;

-- And the plan for the new path. Want: key = user_network_channel_time,
-- type = range, and NO "Using filesort" in Extra.
EXPLAIN
SELECT id, msg, type, time, network, channel, msgid
FROM   messages FORCE INDEX (user_network_channel_time)
WHERE  user = @u AND network = @net AND channel = @chan
  AND  type IN ('message', 'action', 'notice')
  AND  text LIKE '%mornin%'
ORDER  BY time DESC, id DESC LIMIT 100;


-- ===========================================================================
-- 7. Second and later pages use a keyset cursor. Confirm the cursor narrows the
--    range rather than being applied as a filter after the fact — otherwise
--    paging back re-walks everything it already returned.
--    Substitute a real (time, id) from the last row of page 1.
-- ===========================================================================
SET @cursor_time := (SELECT time FROM messages
                     WHERE user = @u AND network = @net AND channel = @chan
                     ORDER BY time DESC, id DESC LIMIT 1 OFFSET 100);
SET @cursor_id   := (SELECT id FROM messages
                     WHERE user = @u AND network = @net AND channel = @chan
                     ORDER BY time DESC, id DESC LIMIT 1 OFFSET 100);

EXPLAIN
SELECT id, time FROM messages FORCE INDEX (user_network_channel_time)
WHERE  user = @u AND network = @net AND channel = @chan
  AND  time <= @cursor_time AND (time < @cursor_time OR id < @cursor_id)
  AND  type IN ('message', 'action', 'notice')
  AND  text LIKE '%mornin%'
ORDER  BY time DESC, id DESC LIMIT 100;
-- Want type = range and a `rows` estimate well below the channel's total.
-- If it says type = ref, the cursor is not narrowing and paging is O(pages^2).
