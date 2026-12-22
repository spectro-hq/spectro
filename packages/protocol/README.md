# @spectro/protocol

Spectro Protocol V1 JSON Schemas, TypeScript types, serialization limits and strict validators. The common event envelope and event-specific payloads are shared by SDKs and server services.

```ts
import { validateEnvelope, protocolSchemas } from '@spectro/protocol';

const result = validateEnvelope({ version: 1, sentAt: Date.now(), items: [] });
console.log(result.success);
console.log(protocolSchemas.event.$id);
```

Original JSON Schemas are also exported through `@spectro/protocol/schemas/*.json`. Package release versions are independent of event and envelope protocol versions. The package is ESM; Node consumers need a runtime that supports JSON import attributes (Node 22.12+).

Error V1 payloads may include `componentStack`, an ordered partial summary of 1–16 explicitly allowlisted React component identifiers. Each identifier is 1–48 ASCII characters matching `^[A-Za-z_$][A-Za-z0-9_$.-]{0,47}(?![\s\S])`. It is diagnostic JSON only: it is not a source stack, query dimension, or fingerprint input. Raw React component-stack strings are never part of the protocol. Deploy updated strict validators before enabling producers.

MIT, including this package's original schemas. See LICENSE. Platform services outside this package are not covered by this license.
