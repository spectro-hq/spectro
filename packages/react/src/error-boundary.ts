import { captureException } from '@spectro/browser';
import {
  Component,
  type ComponentType,
  type ContextType,
  type ErrorInfo,
  type ReactNode,
} from 'react';

import { SpectroClientContext } from './context.js';

const COMPONENT_NAME_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$.-]{0,47}(?![\s\S])/u;
const MAX_COMPONENT_STACK_INPUT = 16_384;
const MAX_COMPONENT_NAMES = 16;
const MAX_COMPONENT_ALLOWLIST = 1_024;

function isExactlyAllowlisted(
  name: string,
  allowlist: readonly string[],
  allowlistLength: number,
): boolean {
  for (let index = 0; index < allowlistLength; index += 1) {
    if (allowlist[index] === name) return true;
  }
  return false;
}

export function extractAllowedComponentStack(
  componentStack: unknown,
  componentAllowlist: readonly string[] | undefined,
): string[] {
  try {
    if (typeof componentStack !== 'string' || !Array.isArray(componentAllowlist)) return [];
    const allowlistLength = componentAllowlist.length;
    if (
      !Number.isSafeInteger(allowlistLength) ||
      allowlistLength <= 0 ||
      allowlistLength > MAX_COMPONENT_ALLOWLIST
    ) {
      return [];
    }
    const names: string[] = [];
    const input = componentStack.slice(0, MAX_COMPONENT_STACK_INPUT);
    for (const line of input.split('\n')) {
      const match = /^\s*at\s+(\S+)/u.exec(line);
      const name = match?.[1];
      if (
        name !== undefined &&
        COMPONENT_NAME_PATTERN.test(name) &&
        isExactlyAllowlisted(name, componentAllowlist, allowlistLength)
      ) {
        names.push(name);
        if (names.length === MAX_COMPONENT_NAMES) break;
      }
    }
    return names;
  } catch {
    return [];
  }
}
export interface SpectroErrorBoundaryProps {
  children: ReactNode;
  fallback: ReactNode | ((state: { reset(): void }) => ReactNode);
  handled?: boolean;
  capture?: boolean;
  componentAllowlist?: readonly string[];
  onError?: (error: unknown) => void;
}

interface SpectroErrorBoundaryState {
  failed: boolean;
}

class SpectroErrorBoundaryImpl extends Component<
  SpectroErrorBoundaryProps,
  SpectroErrorBoundaryState
> {
  static override readonly contextType = SpectroClientContext;
  declare context: ContextType<typeof SpectroClientContext>;
  override state: SpectroErrorBoundaryState = { failed: false };
  #reported = false;

  static getDerivedStateFromError(): SpectroErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    if (this.#reported) return;
    this.#reported = true;

    let localOnError: SpectroErrorBoundaryProps['onError'];
    try {
      localOnError = this.props.onError;
    } catch {
      localOnError = undefined;
    }
    if (localOnError !== undefined) {
      try {
        localOnError(error);
      } catch {
        // Application callbacks cannot prevent fallback rendering or telemetry.
      }
    }

    try {
      if (this.props.capture === false) return;
      const allowlist = this.props.componentAllowlist;
      const names = extractAllowedComponentStack(errorInfo.componentStack, allowlist);
      const handled = this.props.handled;
      const options = {
        errorBoundary: true as const,
        handled: typeof handled === 'boolean' ? handled : true,
        ...(names.length === 0 ? {} : { componentSummary: { names, allowlist: allowlist ?? [] } }),
      };
      if (this.context !== undefined) this.context.captureException(error, options);
      else captureException(error, options);
    } catch {
      // Telemetry, hostile getters, and extraction failures are fail-open locally.
    }
  }

  readonly #reset = (): void => {
    this.#reported = false;
    this.setState({ failed: false });
  };

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return typeof this.props.fallback === 'function'
      ? this.props.fallback({ reset: this.#reset })
      : this.props.fallback;
  }
}

export const SpectroErrorBoundary: ComponentType<SpectroErrorBoundaryProps> =
  SpectroErrorBoundaryImpl;
