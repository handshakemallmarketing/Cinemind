-- How many invitations are waiting for the person who is signed in. Used only so the sign-in screen can put "Join" before
-- "Start a company" for someone who was invited, instead of leaving them to start an empty company by mistake.
-- A third place data crosses companies, kept as narrow as the other two: it is given only the person's ID by the server from
-- their own session, reads the email address their provider has confirmed (never one they type), and returns a bare count.
-- It does not say which company invited them, who, or for what role.
CREATE FUNCTION cm_waiting_invitations_for(p uuid) RETURNS int
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT count(*)::int
  FROM person_identities pi
  JOIN invitations i ON i.email = pi.email
  WHERE pi.principal_id = p AND pi.email_verified
    AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > clock_timestamp()
    AND NOT EXISTS (SELECT 1 FROM members m WHERE m.tenant_id = i.tenant_id AND m.principal_id = p AND m.status <> 'removed')
$$;
REVOKE ALL ON FUNCTION cm_waiting_invitations_for(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cm_waiting_invitations_for(uuid) TO cinemind_app;
