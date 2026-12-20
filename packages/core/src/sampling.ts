import type { SpectroEvent } from '@spectro/protocol';
import type { DeliveryPriority, SamplingCategory, SpectroClientOptions } from '@spectro/types';

import { SpectroValidationError } from './errors.js';

const SAMPLE_RATES = [
  'performance',
  'network',
  'resourceTiming',
  'interactions',
  'custom',
] as const;

export function validateSamplingOptions(options: SpectroClientOptions): void {
  validateRate('sampleRate', options.sampleRate);
  validateRate('errorSampleRate', options.errorSampleRate);
  for (const category of SAMPLE_RATES) {
    validateRate(`sampling.${category}`, options.sampling?.[category]);
  }
}

export function samplingCategory(event: SpectroEvent): SamplingCategory {
  if (event.type === 'session' || event.type === 'page') return 'lifecycle';
  if (event.type === 'network' && event.payload.initiator === 'resource') return 'resourceTiming';
  if (event.type === 'interaction') return 'interactions';
  return event.type;
}

export function shouldSample(
  event: SpectroEvent,
  options: SpectroClientOptions,
  priority: DeliveryPriority,
): boolean {
  const sampleRate = options.sampleRate ?? 1;
  const category = samplingCategory(event);
  if (category === 'lifecycle') return sampleRate > 0;

  let rate: number;
  if (event.type === 'error') {
    rate = options.errorSampleRate ?? 1;
  } else if (event.type === 'network' && !event.payload.success && priority === 'immediate') {
    return true;
  } else if (event.type === 'network') {
    rate =
      event.payload.initiator === 'resource'
        ? (options.sampling?.resourceTiming ?? options.sampling?.network ?? sampleRate)
        : (options.sampling?.network ?? sampleRate);
  } else if (event.type === 'performance') {
    rate = options.sampling?.performance ?? sampleRate;
  } else if (event.type === 'interaction') {
    rate = options.sampling?.interactions ?? sampleRate;
  } else {
    rate = options.sampling?.custom ?? sampleRate;
  }

  if (rate <= 0) return false;
  if (rate >= 1) return true;
  const seed = event.context.session?.id ?? event.context.user?.anonymousId ?? event.id;
  return deterministicUnitInterval(`${seed}:${category}`) < rate;
}

function validateRate(name: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1)) {
    throw new SpectroValidationError(`${name} must be a finite number from 0 through 1`);
  }
}

function deterministicUnitInterval(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0x1_0000_0000;
}
