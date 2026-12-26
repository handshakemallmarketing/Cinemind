import { DNA_SCHEMA } from "../src/dna-schema";

// A valid character manifest for tests that only care about versions, hashes or
// rights. `tag` makes two manifests differ, so each save is a real change.
// The first reference is the front view, which approval requires.
export function manifestOf(refs: string[], tag: unknown = 0, extra: object = {}) {
  return {
    schema: DNA_SCHEMA,
    identity: { display_name: "Test character", permanent_attributes: { tag: JSON.stringify(tag) } },
    references: refs.map((id, i) => ({ asset_version_id: id, role: i === 0 ? "front" : "profile_left" })),
    provenance: { origin: "human_authored" },
    ...extra,
  };
}
