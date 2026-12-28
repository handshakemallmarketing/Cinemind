// Strict, versioned shape of a character's identity manifest. The manifest says
// who the character is, independent of any generation provider. Nothing in it
// promises how a provider will render the character; provider bindings are
// opaque references kept outside the identity hash.

export const DNA_SCHEMA = "cm.character-dna.v1";
// v2 only adds optional fields; a v1 manifest stays valid and keeps its hash. v2 lets a character carry what a continuity engine needs
// to hold identity across model families, while the identity digest still leaves out anything that only addresses one model.
export const DNA_SCHEMA_V2 = "cm.character-dna.v2";
export const SCHEMAS: readonly string[] = [DNA_SCHEMA, DNA_SCHEMA_V2];
export const MODEL_FAMILIES = ["wan", "hunyuan", "skyreels", "qwen_image", "flux", "ltx", "mochi", "cogvideo"] as const;
export const IMAGE_ROLES = ["front", "profile_left", "profile_right", "three_quarter", "full_body", "expression", "turnaround"] as const;
export const ROLES = [...IMAGE_ROLES, "voice_sample"] as const;
// A character cannot be approved without at least these reference roles.
export const REQUIRED_ROLES: readonly string[] = ["front"];
export const ORIGINS = ["human_authored", "licensed_reference", "ai_proposed"] as const;

export type DnaReference = { asset_version_id: string; role: (typeof ROLES)[number]; expression?: string; note?: string };
export type DnaManifest = {
  schema: typeof DNA_SCHEMA | typeof DNA_SCHEMA_V2;
  identity: { display_name: string; permanent_attributes?: Record<string, string> };
  physical?: { height_cm?: number; build?: string; skin_tone?: string; hair?: string; eyes?: string; distinguishing_marks?: string[] };
  age_portrayal?: { apparent_age_min: number; apparent_age_max: number };
  references: DnaReference[];
  performance?: { movement?: string; speech_pattern?: string; mannerisms?: string[] };
  wardrobe?: { name: string; description: string; makeup?: string }[];
  voice?: { description?: string; language?: string; pronunciations?: { text: string; respelling: string }[] };
  prohibited_changes?: string[];
  provenance: { origin: (typeof ORIGINS)[number]; source_note?: string; ai_proposed_paths?: string[]; ai_confirmed?: boolean };
  provider_bindings?: { provider: string; binding_ref: string }[];
  // v2 only
  facial_structure?: { face_shape?: string; eyes?: string; nose?: string; mouth?: string; jaw?: string; notes?: string };
  body_proportions?: { build?: string; shoulder_to_hip?: string; limb_length?: string; posture?: string };
  age_variations?: { label: string; apparent_age: number; description: string; approved: boolean }[];
  accessories?: { name: string; description: string }[];
  expressions?: { name: string; reference_asset_version_id?: string; description?: string }[];
  heritage?: { historical_period?: string; cultural_attributes?: string[]; notes?: string };
  model_conditioning?: { family: (typeof MODEL_FAMILIES)[number]; asset_version_id: string; kind: "lora" | "embedding" | "reference_set"; approved: boolean }[];
  continuity_contract?: { required_attributes: string[]; min_score: number };
};
export type Problem = { path: string; message: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function validateManifest(input: unknown): { ok: true; value: DnaManifest } | { ok: false; problems: Problem[] } {
  const problems: Problem[] = [];
  const bad = (path: string, message: string) => { problems.push({ path, message }); };

  const exact = (o: Obj, path: string, allowed: string[]) => {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${path}/${k}`, "This field is not part of the character schema");
  };
  const str = (v: unknown, path: string, max = 500, required = false): string | undefined => {
    if (v === undefined) { if (required) bad(path, "Required"); return undefined; }
    if (typeof v !== "string" || !v.trim()) { bad(path, "Must be non-empty text"); return undefined; }
    if (v.length > max) { bad(path, `Must be at most ${max} characters`); return undefined; }
    if (CONTROL.test(v)) { bad(path, "Contains a control character"); return undefined; }
    return v;
  };
  const int = (v: unknown, path: string, min: number, max: number): number | undefined => {
    if (v === undefined) return undefined;
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) { bad(path, `Must be a whole number from ${min} to ${max}`); return undefined; }
    return v as number;
  };
  const list = (v: unknown, path: string, max: number): unknown[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) { bad(path, "Must be a list"); return undefined; }
    if (v.length > max) { bad(path, `Must have at most ${max} items`); return undefined; }
    return v;
  };
  const obj = (v: unknown, path: string, required = false): Obj | undefined => {
    if (v === undefined) { if (required) bad(path, "Required"); return undefined; }
    if (!isObj(v)) { bad(path, "Must be an object"); return undefined; }
    return v;
  };

  const m = obj(input, "", true);
  if (!m) return { ok: false, problems };
  exact(m, "", ["facial_structure", "body_proportions", "age_variations", "accessories", "expressions", "heritage", "model_conditioning", "continuity_contract", "schema", "identity", "physical", "age_portrayal", "references", "performance", "wardrobe", "voice", "prohibited_changes", "provenance", "provider_bindings"]);
  if (!SCHEMAS.includes(m.schema as string)) bad("/schema", `Must be "${DNA_SCHEMA}" or "${DNA_SCHEMA_V2}"`);
  const v2 = m.schema === DNA_SCHEMA_V2;
  if (!v2) for (const k of ["facial_structure", "body_proportions", "age_variations", "accessories", "expressions", "heritage", "model_conditioning", "continuity_contract"]) if (m[k] !== undefined) bad(`/${k}`, `Only in ${DNA_SCHEMA_V2}`);

  const id = obj(m.identity, "/identity", true);
  if (id) {
    exact(id, "/identity", ["display_name", "permanent_attributes"]);
    str(id.display_name, "/identity/display_name", 120, true);
    const pa = obj(id.permanent_attributes, "/identity/permanent_attributes");
    if (pa) {
      if (Object.keys(pa).length > 32) bad("/identity/permanent_attributes", "At most 32 attributes");
      for (const [k, v] of Object.entries(pa)) { if (!/^[a-z][a-z0-9_]{0,39}$/.test(k)) bad(`/identity/permanent_attributes/${k}`, "Names are lowercase letters, digits and underscores"); str(v, `/identity/permanent_attributes/${k}`, 300); }
    }
  }
  const ph = obj(m.physical, "/physical");
  if (ph) {
    exact(ph, "/physical", ["height_cm", "build", "skin_tone", "hair", "eyes", "distinguishing_marks"]);
    int(ph.height_cm, "/physical/height_cm", 50, 260);
    for (const k of ["build", "skin_tone", "hair", "eyes"]) str(ph[k], `/physical/${k}`, 200);
    list(ph.distinguishing_marks, "/physical/distinguishing_marks", 20)?.forEach((x, i) => str(x, `/physical/distinguishing_marks/${i}`, 200));
  }
  const ap = obj(m.age_portrayal, "/age_portrayal");
  if (ap) {
    exact(ap, "/age_portrayal", ["apparent_age_min", "apparent_age_max"]);
    const lo = int(ap.apparent_age_min, "/age_portrayal/apparent_age_min", 0, 120), hi = int(ap.apparent_age_max, "/age_portrayal/apparent_age_max", 0, 120);
    if (lo === undefined || hi === undefined) bad("/age_portrayal", "Both apparent_age_min and apparent_age_max are required");
    else if (lo > hi) bad("/age_portrayal", "apparent_age_min cannot be above apparent_age_max");
  }

  const refs = list(m.references, "/references", 64);
  if (m.references === undefined) bad("/references", "Required (use an empty list for a draft with no pictures yet)");
  const seen = new Set<string>();
  refs?.forEach((r, i) => {
    const p = `/references/${i}`, o = obj(r, p, true);
    if (!o) return;
    exact(o, p, ["asset_version_id", "role", "expression", "note"]);
    if (typeof o.asset_version_id !== "string" || !UUID.test(o.asset_version_id)) bad(`${p}/asset_version_id`, "Must be an asset version ID");
    else if (seen.has(o.asset_version_id.toLowerCase())) bad(`${p}/asset_version_id`, "Each file can appear once");
    else seen.add(o.asset_version_id.toLowerCase());
    if (!(ROLES as readonly string[]).includes(o.role as string)) bad(`${p}/role`, `Must be one of ${ROLES.join(", ")}`);
    if (o.role === "expression") str(o.expression, `${p}/expression`, 40, true);
    else if (o.expression !== undefined) bad(`${p}/expression`, "Only for the expression role");
    str(o.note, `${p}/note`, 300);
  });

  const pf = obj(m.performance, "/performance");
  if (pf) {
    exact(pf, "/performance", ["movement", "speech_pattern", "mannerisms"]);
    str(pf.movement, "/performance/movement", 500); str(pf.speech_pattern, "/performance/speech_pattern", 500);
    list(pf.mannerisms, "/performance/mannerisms", 20)?.forEach((x, i) => str(x, `/performance/mannerisms/${i}`, 200));
  }
  list(m.wardrobe, "/wardrobe", 32)?.forEach((w, i) => {
    const p = `/wardrobe/${i}`, o = obj(w, p, true);
    if (!o) return;
    exact(o, p, ["name", "description", "makeup"]);
    str(o.name, `${p}/name`, 100, true); str(o.description, `${p}/description`, 1000, true); str(o.makeup, `${p}/makeup`, 500);
  });
  const vo = obj(m.voice, "/voice");
  if (vo) {
    exact(vo, "/voice", ["description", "language", "pronunciations"]);
    str(vo.description, "/voice/description", 500);
    if (vo.language !== undefined && (typeof vo.language !== "string" || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(vo.language))) bad("/voice/language", "Must be a language tag such as en or en-GB");
    list(vo.pronunciations, "/voice/pronunciations", 64)?.forEach((x, i) => {
      const p = `/voice/pronunciations/${i}`, o = obj(x, p, true);
      if (!o) return;
      exact(o, p, ["text", "respelling"]);
      str(o.text, `${p}/text`, 100, true); str(o.respelling, `${p}/respelling`, 200, true);
    });
  }
  list(m.prohibited_changes, "/prohibited_changes", 64)?.forEach((x, i) => str(x, `/prohibited_changes/${i}`, 300));

  const pr = obj(m.provenance, "/provenance", true);
  if (pr) {
    exact(pr, "/provenance", ["origin", "source_note", "ai_proposed_paths", "ai_confirmed"]);
    if (!(ORIGINS as readonly string[]).includes(pr.origin as string)) bad("/provenance/origin", `Must be one of ${ORIGINS.join(", ")}`);
    str(pr.source_note, "/provenance/source_note", 500);
    list(pr.ai_proposed_paths, "/provenance/ai_proposed_paths", 64)?.forEach((x, i) => {
      if (typeof x !== "string" || !/^\/[A-Za-z0-9_/]{0,120}$/.test(x)) bad(`/provenance/ai_proposed_paths/${i}`, "Must be a path into this manifest such as /physical/hair");
    });
    // The origin is history and stays "ai_proposed" for good. What a person has confirmed is a separate fact: the list holds what is
    // still waiting for them, and `ai_confirmed: true` says the list is empty because they checked it, not because nobody looked.
    if (pr.ai_confirmed !== undefined && typeof pr.ai_confirmed !== "boolean") bad("/provenance/ai_confirmed", "Must be true or false");
    const waiting = Array.isArray(pr.ai_proposed_paths) ? pr.ai_proposed_paths.length : 0;
    if (pr.ai_confirmed === true && waiting) bad("/provenance/ai_confirmed", "Cannot be confirmed while proposals are still listed; remove them once checked");
    else if (pr.origin === "ai_proposed" && !waiting && pr.ai_confirmed !== true) bad("/provenance/ai_proposed_paths", "List what the AI proposed so a person can confirm it, or mark them confirmed");
  }
  list(m.provider_bindings, "/provider_bindings", 16)?.forEach((x, i) => {
    const p = `/provider_bindings/${i}`, o = obj(x, p, true);
    if (!o) return;
    exact(o, p, ["provider", "binding_ref"]);
    if (typeof o.provider !== "string" || !/^[a-z0-9_-]{2,40}$/.test(o.provider)) bad(`${p}/provider`, "Must be a short lowercase provider name");
    str(o.binding_ref, `${p}/binding_ref`, 200, true);
  });

  if (v2) {
    const fs = obj(m.facial_structure, "/facial_structure");
    if (fs) { exact(fs, "/facial_structure", ["face_shape", "eyes", "nose", "mouth", "jaw", "notes"]); for (const k of Object.keys(fs)) str(fs[k], `/facial_structure/${k}`, 300); }
    const bp = obj(m.body_proportions, "/body_proportions");
    if (bp) { exact(bp, "/body_proportions", ["build", "shoulder_to_hip", "limb_length", "posture"]); for (const k of Object.keys(bp)) str(bp[k], `/body_proportions/${k}`, 300); }
    list(m.age_variations, "/age_variations", 16)?.forEach((x, i) => {
      const p = `/age_variations/${i}`, o = obj(x, p, true); if (!o) return;
      exact(o, p, ["label", "apparent_age", "description", "approved"]); str(o.label, `${p}/label`, 60, true); int(o.apparent_age, `${p}/apparent_age`, 0, 120); str(o.description, `${p}/description`, 500, true);
      if (typeof o.approved !== "boolean") bad(`${p}/approved`, "Must be true or false");
    });
    list(m.accessories, "/accessories", 32)?.forEach((x, i) => { const p = `/accessories/${i}`, o = obj(x, p, true); if (!o) return; exact(o, p, ["name", "description"]); str(o.name, `${p}/name`, 100, true); str(o.description, `${p}/description`, 500, true); });
    list(m.expressions, "/expressions", 32)?.forEach((x, i) => {
      const p = `/expressions/${i}`, o = obj(x, p, true); if (!o) return; exact(o, p, ["name", "reference_asset_version_id", "description"]); str(o.name, `${p}/name`, 60, true); str(o.description, `${p}/description`, 300);
      if (o.reference_asset_version_id !== undefined && (typeof o.reference_asset_version_id !== "string" || !UUID.test(o.reference_asset_version_id))) bad(`${p}/reference_asset_version_id`, "Must be an asset version ID");
    });
    const he = obj(m.heritage, "/heritage");
    if (he) { exact(he, "/heritage", ["historical_period", "cultural_attributes", "notes"]); str(he.historical_period, "/heritage/historical_period", 200); str(he.notes, "/heritage/notes", 500); list(he.cultural_attributes, "/heritage/cultural_attributes", 20)?.forEach((x, i) => str(x, `/heritage/cultural_attributes/${i}`, 200)); }
    list(m.model_conditioning, "/model_conditioning", 32)?.forEach((x, i) => {
      const p = `/model_conditioning/${i}`, o = obj(x, p, true); if (!o) return; exact(o, p, ["family", "asset_version_id", "kind", "approved"]);
      if (!(MODEL_FAMILIES as readonly string[]).includes(o.family as string)) bad(`${p}/family`, `Must be one of ${MODEL_FAMILIES.join(", ")}`);
      if (typeof o.asset_version_id !== "string" || !UUID.test(o.asset_version_id)) bad(`${p}/asset_version_id`, "Must be an asset version ID");
      if (!["lora", "embedding", "reference_set"].includes(o.kind as string)) bad(`${p}/kind`, "Must be lora, embedding or reference_set");
      if (typeof o.approved !== "boolean") bad(`${p}/approved`, "Must be true or false");
    });
    const cc = obj(m.continuity_contract, "/continuity_contract");
    if (cc) {
      exact(cc, "/continuity_contract", ["required_attributes", "min_score"]);
      const ra = list(cc.required_attributes, "/continuity_contract/required_attributes", 32); if (!ra?.length) bad("/continuity_contract/required_attributes", "List at least one attribute"); ra?.forEach((x, i) => str(x, `/continuity_contract/required_attributes/${i}`, 60));
      if (typeof cc.min_score !== "number" || cc.min_score <= 0 || cc.min_score > 1) bad("/continuity_contract/min_score", "Must be a number above 0 and at most 1");
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, value: m as unknown as DnaManifest };
}

// What must be true before a character can be approved, beyond the manifest being well formed.
export function approvalProblems(m: DnaManifest): Problem[] {
  const out: Problem[] = [];
  const roles = new Set(m.references.map((r) => r.role));
  for (const r of REQUIRED_ROLES) if (!roles.has(r as never)) out.push({ path: "/references", message: `A ${r} reference is required` });
  m.model_conditioning?.forEach((x, i) => { if (!x.approved) out.push({ path: `/model_conditioning/${i}`, message: "Conditioning for a model family must be approved before the character is" }); });
  if (m.provenance.ai_proposed_paths?.length) out.push({ path: "/provenance/ai_proposed_paths", message: "Some details were proposed by AI and have not been confirmed by a person; save a new version without them listed once confirmed" });
  return out;
}

// The identity digest leaves provider bindings out, so changing how a provider
// is addressed never changes who the character is.
export function identityPart(m: DnaManifest): Omit<DnaManifest, "provider_bindings" | "model_conditioning"> {
  const { provider_bindings: _a, model_conditioning: _b, ...rest } = m;
  void _a; void _b;
  return rest;
}

// A continuity scoring contract: how well a rendered shot's observed description matches the approved identity. The rendering side
// reports observations (from a person's review or a later measuring model); this only does the arithmetic, and it never passes a shot
// that is missing an attribute the character's contract requires.
export function continuityScore(m: DnaManifest, observed: Record<string, string>): { score: number; pass: boolean; missing: string[]; mismatched: string[] } {
  const cc = m.continuity_contract;
  if (!cc) return { score: 0, pass: false, missing: [], mismatched: ["no continuity contract on this character"] };
  const expected: Record<string, string | undefined> = { ...(m.identity.permanent_attributes ?? {}), skin_tone: m.physical?.skin_tone, hair: m.physical?.hair, eyes: m.physical?.eyes, build: m.physical?.build };
  const missing: string[] = [], mismatched: string[] = []; let ok = 0;
  for (const a of cc.required_attributes) {
    const want = expected[a], got = observed[a];
    if (got === undefined) { missing.push(a); continue; }
    if (want === undefined || want.trim().toLowerCase() !== got.trim().toLowerCase()) mismatched.push(a); else ok++;
  }
  const score = cc.required_attributes.length ? ok / cc.required_attributes.length : 0;
  return { score, pass: !missing.length && !mismatched.length && score >= cc.min_score, missing, mismatched };
}
