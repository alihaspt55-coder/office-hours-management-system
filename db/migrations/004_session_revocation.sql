CREATE FUNCTION revoke_changed_account_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.state, NEW.role, NEW.password_hash) IS DISTINCT FROM
       (OLD.state, OLD.role, OLD.password_hash) THEN
        DELETE FROM sessions WHERE university_id = NEW.university_id AND user_id = NEW.id;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER users_revoke_sessions AFTER UPDATE OF state, role, password_hash ON users
    FOR EACH ROW EXECUTE FUNCTION revoke_changed_account_sessions();
