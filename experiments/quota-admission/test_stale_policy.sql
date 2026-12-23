\set ON_ERROR_STOP on
SELECT quota.apply_recovery_policy(
  :'old_policy', :'old_signature', 'quota-prototype-public-policy-dummy', 2
);
