# Issue #22 - Recovery policy and digest-key custody

[ADR-067](../adr/ADR-067_PROJECT_QUOTAS_AND_CLICKHOUSE_TTL.md) remains Proposed. The owner authorized an offline experiment using synthetic records and text scope keys. No key service, retention period, erasure policy or operator has been selected for production.

**Recommendation.** Keep the current recovery policy and its minimum acceptable revision outside the database backup's rollback domain. Require an authenticated current policy, the independently trusted minimum revision and successful version-specific checks before a restored scope can even be considered for reopening. In the control below, a correctly signed old policy reopened a retired scope when the minimum revision was rolled back with it.

## Results and boundaries

A local Node.js 24.24.0 process generated temporary signing and HMAC keys, copied the HMAC keys to a separate in-memory map, and ran eight assertions. There were no network calls or persistent key files. Three known answers shared one synthetic ID. Two used key version 1 in different environments of the same project. A different project used version 2. The newer policy retired only the first scope. The check never logs key material.

| Input                                                | Expected and observed                                      |
| ---------------------------------------------------- | ---------------------------------------------------------- |
| Recovered copies of both versions and current policy | First scope retired, other two eligible for further checks |
| Version 1 absent or wrong (two cases)                | First retired, second quarantined, third eligible          |
| Both versions unavailable                            | First retired, remaining two quarantined                   |
| Signed old policy with independent minimum revision  | Rejected as stale                                          |
| Modified policy or modified archive (two cases)      | Rejected on signature validation                           |
| Signed old policy **and** old minimum revision       | All three appeared eligible, demonstrating unsafe rollback |

An eligible result here means a known answer matched. It does not grant access. The [database restore fixture](./QUOTA_RESTORE_PROBE_2026-12.md) separately tests data coverage. Neither probe proves that all historical replay sources are known or that an identity has been erased. A retired scope must stay closed across writes, reads, replay and outbound delivery. Moving data to a new namespace cannot erase prior copies or recover missing historical evidence.

## Proposed custody and release sequence

1. Prefer a managed service with explicit immutable version references. Give the writer only the operations it needs for current records. Keep legacy verification available by recorded version under separate access control. A provider that cannot restrict verification separately needs a narrow verification service or a different custody model. Do not copy raw managed keys into application backups.
2. Before rotation, record a protected known-answer manifest for each required version. Verify the new version in a recovery environment before switching new writes. Inventory database, queue, backup and replay dependencies before retiring an old version. A current alias cannot verify an old digest after rotation by itself.
3. A recovery operator restores into isolation. A separate custodian verifies exact version availability through a separately recoverable service or provider-supported replica. A privacy reviewer checks the latest retirement policy against an independently retained revision floor. Missing, inconsistent or unavailable policy state blocks reopening. A key fault quarantines every dependent scope. If dependencies are unknown, keep the restore closed.
4. A separate release decision requires authenticated scope coverage, accounting and replay checks in addition to the policy and key checks. An operator restoring a database must not be able to lower the floor or approve reopening alone. All roles remain unassigned.

**Open choices.** A managed replica can reduce local exposure but may share account or provider failures. Prove recovery from the intended failure domain, including denied access and unavailable versions. An independently controlled encrypted archive is viable only for an exportable key design with tested dual control. It increases custody and audit work. If neither option can recover a required version, keep affected scopes unavailable and seek an explicit retirement decision. Do not recalculate old digests from missing payloads.

The experiment models version selection and a signed policy with a pinned public key and an integer floor. Both key maps and the floor share one process. No managed KMS, provider IAM, independent failure domain, clock, signature-key rotation, atomic policy update or durable monotonic store was tested. The fixture trusts locally generated inputs and uses JSON arrays for deterministic known answers. This is not an admission digest implementation.

## Reproduction

Run with Node.js only. The last assertion deliberately demonstrates what would happen if the trusted floor were lost. It must remain a negative control.

```sh
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {createHmac,generateKeyPairSync,randomBytes,sign,verify} from 'node:crypto';
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const mac=(key,fields)=>createHmac('sha256',key).update(JSON.stringify(fields)).digest('hex');
const vault=new Map([[1,randomBytes(32)],[2,randomBytes(32)]]);
const recovery=new Map([...vault].map(([v,k])=>[v,Buffer.from(k)]));
const seal=obj=>{
  const data=Buffer.from(JSON.stringify(obj));
  return {data,sig:sign(null,data,privateKey)};
};
const open=x=>{
  assert(verify(null,x.data,publicKey,x.sig),'signature');
  return JSON.parse(x.data.toString());
};
const scopes=[['alpha','prod'],['alpha','test'],['beta','prod']];
const checks=scopes.map(([p,e],i)=>{
  const v=i===2?2:1;
  const input=['known-answer',p,e,'same-id',v];
  return {input,tag:mac(vault.get(v),input)};
});
const snapshot=seal({seq:1,checks});
const oldPolicy=seal({seq:1,retired:[]});
const current=seal({seq:2,retired:[scopes[0]]});
function evaluate(archive,policy,minimum,keys){
  const a=open(archive),p=open(policy);
  assert(p.seq>=minimum && p.seq>=a.seq,'stale policy');
  return a.checks.map(({input,tag})=>{
    const [,project,env,,v]=input;
    if(p.retired.some(([x,y])=>x===project && y===env)) return 'retired';
    if(!keys.has(v) || mac(keys.get(v),input)!==tag) return 'quarantine';
    return 'eligible';
  });
}
const run=(keys,policy=current)=>evaluate(snapshot,policy,2,keys);
const full=['retired','eligible','eligible'];
const partial=['retired','quarantine','eligible'];
assert.deepEqual(run(recovery),full);
assert.deepEqual(run(new Map([[2,vault.get(2)]])),partial);
assert.deepEqual(run(new Map([[1,randomBytes(32)],[2,vault.get(2)]])),partial);
assert.deepEqual(run(new Map()),['retired','quarantine','quarantine']);
assert.throws(()=>run(recovery,oldPolicy),/stale policy/);
assert.throws(()=>run(recovery,{data:oldPolicy.data,sig:current.sig}),/signature/);
assert.throws(()=>evaluate({...snapshot,data:Buffer.from('[]')},current,2,recovery),/signature/);
assert.deepEqual(evaluate(snapshot,oldPolicy,1,recovery),Array(3).fill('eligible'));
console.log('8 assertions passed, including the stale-floor counterexample');
JS
```
