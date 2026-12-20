-- The configured model belongs to this recipient in this chat or task.
ALTER TABLE conversation ADD COLUMN model_override TEXT;
ALTER TABLE task ADD COLUMN model_override TEXT;
-- Remember which override the resumable process last used, even across restarts.
ALTER TABLE session ADD COLUMN model_override TEXT;

CREATE TRIGGER clear_chat_model AFTER UPDATE OF steward_id ON conversation
WHEN NEW.steward_id IS NOT OLD.steward_id AND OLD.model_override IS NOT NULL
BEGIN
  UPDATE conversation SET model_override = NULL WHERE id = NEW.id;
END;
