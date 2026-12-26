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
  const afterLoadAfterAdmission = afterLoad >= afterAdmission;
  const afterLoadBeforeBoundary = afterLoad <= loadBoundary;
  const loadBoundaryBeforeLookup = loadBoundary <= beforeLookup;
  const afterLookupAfterMeasurement = afterLookup >= afterLookupMeasured;
  assert(
    afterLoadAfterAdmission,
    'after-load storage snapshot must not precede after-admission-measured snapshot (lower bound)',
  );
  assert(
    afterLoadBeforeBoundary,
    'after-load storage snapshot must not follow wal-after-load-storage boundary (upper bound)',
  );
  assert(
    loadBoundaryBeforeLookup,
    'wal-after-load-storage boundary must not follow before-lookup-warmup snapshot',
  );
  assert(
    afterLookupAfterMeasurement,
    'after-lookup storage snapshot must not precede after-lookup-measured snapshot (lower bound)',
  );
  const afterLoadBeforeLookup = afterLoadAfterAdmission && afterLoadBeforeBoundary;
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

export function validateSamplerRows({ name, path, rows, errorPath, errorBytes }) {
  assert(
    rows.length > 0,
    `empty sampler ${name}: ${path} has 0 data rows (sampler_err=${errorPath}, error_bytes=${errorBytes})`,
  );
  for (const [index, row] of rows.entries()) {
    assert.equal(
      row.length,
      6,
      `malformed sampler ${name} row ${index + 1} in ${path}: expected 6 columns, got ${row.length}`,
    );
    assert(
      Number.isFinite(Number(row[5])),
      `invalid sampler ${name} row count in ${path} row ${index + 1}`,
    );
  }
}
