#!/usr/bin/env node
/**
 * Thin operator wrapper that invokes the compiled @spectro/pipeline upgrade CLI
 * so NATS dependencies resolve from packages/pipeline/node_modules cleanly.
 *
 * Run with NATS `jetstream_admin` credentials (never staging runtime ingest or
 * processor accounts, which intentionally lack STREAM.UPDATE permissions).
 */
import { runUpgradeJetStreamMaxMsgSizeCli } from '../../packages/pipeline/dist/index.js';

process.exitCode = await runUpgradeJetStreamMaxMsgSizeCli();
