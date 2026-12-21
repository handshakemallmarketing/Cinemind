CREATE TABLE scripts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  language text NOT NULL DEFAULT 'en',
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  UNIQUE (tenant_id, id),
  UNIQUE (project_id, language)
);

CREATE TABLE script_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  script_id uuid NOT NULL,
  revision int NOT NULL,
  body text NOT NULL CHECK (length(body) > 0),
  hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, script_id) REFERENCES scripts(tenant_id, id),
  UNIQUE (script_id, revision)
);

CREATE TABLE scenes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  project_id uuid NOT NULL,
  position int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, project_id) REFERENCES projects(tenant_id, id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE shots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  scene_id uuid NOT NULL,
  position int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, scene_id) REFERENCES scenes(tenant_id, id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE shot_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  shot_id uuid NOT NULL,
  version_no int NOT NULL,
  duration_frames int NOT NULL CHECK (duration_frames > 0),
  fps int NOT NULL DEFAULT 24 CHECK (fps = 24),
  instructions text NOT NULL DEFAULT '',
  hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  FOREIGN KEY (tenant_id, shot_id) REFERENCES shots(tenant_id, id),
  UNIQUE (shot_id, version_no)
);
