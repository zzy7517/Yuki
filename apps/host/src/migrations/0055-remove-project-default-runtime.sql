-- Projects no longer have a default runtime configuration (`leader_agent_id` /
-- `follows_home`). Clear stored values while leaving the columns in place so
-- existing data directories migrate cleanly without rewriting prior migrations.

UPDATE project
   SET leader_agent_id = NULL,
       follows_home = 0
 WHERE leader_agent_id IS NOT NULL
    OR follows_home != 0;
