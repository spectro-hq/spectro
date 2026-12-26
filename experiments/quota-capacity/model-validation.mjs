import assert from 'node:assert/strict';

export function validateStorageSnapshotOrder({
  afterAdmissionMeasuredCapturedAt,
  afterLoadCapturedAt,
  afterLoadStorageBoundaryCapturedAt,
  beforeLookupWarmupCapturedAt,
  afterLookupMeasuredCapturedAt,
  afterLookupCapturedAt,
}) {
  const afterAdmission = Date.parse(afterAdmissionMeasuredCapturedAt);
  const afterLoad = Date.parse(afterLoadCapturedAt);
  const loadBoundary = Date.parse(afterLoadStorageBoundaryCapturedAt);
  const beforeLookup = Date.parse(beforeLookupWarmupCapturedAt);
  const afterLookupMeasured = Date.parse(afterLookupMeasuredCapturedAt);
  const afterLookup = Date.parse(afterLookupCapturedAt);
  for (const [label, value] of [
    ['afterAdmissionMeasuredCapturedAt', afterAdmission],
    ['afterLoadCapturedAt', afterLoad],
    ['afterLoadStorageBoundaryCapturedAt', loadBoundary],
    ['beforeLookupWarmupCapturedAt', beforeLookup],
    ['afterLookupMeasuredCapturedAt', afterLookupMeasured],
    ['afterLookupCapturedAt', afterLookup],
  ]) {
    assert(Number.isFinite(value), `${label} must be a valid timestamp`);
  }
  const afterLoadBeforeLookup = afterLoad >= afterAdmission && afterLoad <= loadBoundary;
  const loadBoundaryBeforeLookup = loadBoundary <= beforeLookup;
  const afterLookupAfterMeasurement = afterLookup >= afterLookupMeasured;
  assert(
    afterLoadBeforeLookup,
    'after-load storage snapshot must not follow wal-after-load-storage boundary',
  );
  assert(
    loadBoundaryBeforeLookup,
    'wal-after-load-storage boundary must precede before-lookup-warmup',
  );
  assert(
    afterLookupAfterMeasurement,
    'after-lookup storage snapshot must follow lookup measurement',
  );
  return {
    after_admission_measured_captured_at: afterAdmissionMeasuredCapturedAt,
    after_load_captured_at: afterLoadCapturedAt,
    after_load_storage_boundary_captured_at: afterLoadStorageBoundaryCapturedAt,
    before_lookup_warmup_captured_at: beforeLookupWarmupCapturedAt,
    after_lookup_measured_captured_at: afterLookupMeasuredCapturedAt,
    after_lookup_captured_at: afterLookupCapturedAt,
    after_load_before_lookup: afterLoadBeforeLookup,
    load_boundary_before_lookup: loadBoundaryBeforeLookup,
    after_lookup_after_measurement: afterLookupAfterMeasurement,
  };
}
