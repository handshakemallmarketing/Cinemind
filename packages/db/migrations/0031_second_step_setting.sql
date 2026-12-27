-- A company decides whether its owners and directors must sign in with a second step. It is required unless an owner
-- has switched it off, and a company with no row at all is treated as required, so the safe answer is the default.
ALTER TABLE tenant_features ADD COLUMN require_second_factor boolean NOT NULL DEFAULT true;
GRANT UPDATE (require_second_factor) ON tenant_features TO cinemind_app;

-- Which of a person's own companies have waived the second step. Like the other cross-company functions it is given only the
-- person's ID, by the server, from their own session, and returns only the person's own companies.
CREATE FUNCTION cm_second_factor_waived_for(p uuid) RETURNS TABLE (tenant_id uuid)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT m.tenant_id FROM members m JOIN tenant_features f ON f.tenant_id = m.tenant_id
  WHERE m.principal_id = p AND NOT m.is_service AND f.require_second_factor = false
$$;
REVOKE ALL ON FUNCTION cm_second_factor_waived_for(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cm_second_factor_waived_for(uuid) TO cinemind_app;
