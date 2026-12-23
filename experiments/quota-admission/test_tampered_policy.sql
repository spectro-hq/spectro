\set ON_ERROR_STOP on
SELECT quota.apply_recovery_policy(
  :'current_policy', repeat('0', 64), 'quota-prototype-public-policy-dummy', 2
);
