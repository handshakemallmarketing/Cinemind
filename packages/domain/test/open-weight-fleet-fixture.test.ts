import { describe, it, expect } from "vitest";
import { FleetFixture } from "../src/open-weight-fleet-fixture";
const key = "fixture-job-1", a = "fixture-worker-a", b = "fixture-worker-b";
const receipt = (hypotheticalActualMicros: number) => ({ kind: "fixture-stop-receipt", jobKey: key, hypotheticalActualMicros });
describe("CM-OSS-001 fake fleet and uncertain exposure", () => {
  it("denies unknown costs and reservations exceeding the cap", () => {
    const f = new FleetFixture(100);
    expect(() => f.reserve(key, null)).toThrow();
    expect(() => f.reserve(key, 101)).toThrow();
    expect(() => new FleetFixture(50_000_001)).toThrow();
    f.reserve(key, 60);
    expect(() => f.reserve("fixture-job-2", 41)).toThrow();
    expect(f.exposure().actualChargeMicros).toBe(0);
  });
  it("deduplicates reservation and provisioning, rejects collisions and rival workers", () => {
    const f = new FleetFixture(100);
    expect(f.reserve(key, 60)).toEqual(f.reserve(key, 60));
    expect(() => f.reserve(key, 61)).toThrow("DISPATCH_CONFLICT");
    const first = f.claim(key, a, 10);
    expect(f.claim(key, a, 10)).toEqual(first);
    expect(() => f.claim(key, b, 10)).toThrow("CLAIM_REFUSED");
    expect(f.exposure().reserved).toBe(60n);
  });
  it("rejects stale fence and keeps unknown exposure on lost provisioning", () => {
    const f = new FleetFixture(100); f.reserve(key, 60);
    const claim = f.claim(key, a, 10); f.tick(10);
    expect(() => f.started(key, a, claim.fence)).toThrow("STALE_FENCE");
    expect(() => f.claim(key, b, 10)).toThrow();
    expect(() => f.reserve("fixture-job-2", 1)).toThrow();
    expect(f.exposure()).toMatchObject({ reserved: 60n, unknown: true, paused: true });
  });
  it("heartbeats renew only a current leased worker", () => {
    const f = new FleetFixture(100); f.reserve(key, 60);
    const claim = f.claim(key, a, 10); f.started(key, a, claim.fence);
    expect(() => f.heartbeat(key, b, claim.fence, 10)).toThrow("STALE_FENCE");
    f.tick(9); f.heartbeat(key, a, claim.fence, 10); f.tick(10);
    expect(f.exposure().unknown).toBe(false);
    f.tick(19); expect(f.exposure().unknown).toBe(true);
  });
  it("cancel before provisioning releases, cancel after intent does not", () => {
    const f = new FleetFixture(100); f.reserve(key, 60); f.cancel(key);
    expect(f.exposure().reserved).toBe(0n);
    const g = new FleetFixture(100); g.reserve(key, 60); const claim = g.claim(key, a, 10);
    expect(g.cancel(key).state).toBe("stop_pending");
    expect(() => g.started(key, a, claim.fence)).toThrow("START_REFUSED");
    expect(g.exposure().reserved).toBe(60n);
  });
  it("requires matching receipt, settles once, and blocks budget after actual overrun", () => {
    const f = new FleetFixture(100); f.reserve(key, 60); f.claim(key, a, 10); f.tick(10);
    expect(() => f.reconcile(key, { ...receipt(120), jobKey: "fixture-job-2" })).toThrow();
    expect(() => f.reconcile(key, { ...receipt(120), get jobKey() { throw new Error("getter executed"); } })).toThrow("RECEIPT_REQUIRED");
    expect(f.reconcile(key, receipt(120))).toEqual(f.reconcile(key, receipt(120)));
    expect(() => f.reconcile(key, receipt(119))).toThrow("RECEIPT_CONFLICT");
    expect(f.exposure()).toMatchObject({ reserved: 0n, settled: 120n, unknown: false, paused: true, actualChargeMicros: 0 });
    expect(() => f.reserve("fixture-job-2", 1)).toThrow();
  });
  it("never accepts settlement while instance is potentially running without cancellation", () => {
    const f = new FleetFixture(100); f.reserve(key, 60); const claim = f.claim(key, a, 10); f.started(key, a, claim.fence);
    expect(() => f.reconcile(key, receipt(0))).toThrow("STOP_NOT_CONFIRMED");
    expect(f.exposure().reserved).toBe(60n);
  });
});
