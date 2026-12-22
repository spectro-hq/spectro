import {
  captureException,
  flush,
  identify,
  notifyRouteChange,
  resetUser,
  track,
  type BrowserClientPublic,
  type JSONObject,
} from '@spectro/browser';
import { createElement, useContext, useEffect, useMemo, type ReactNode } from 'react';

import { SpectroClientContext } from './context.js';

export interface SpectroProviderProps {
  client?: BrowserClientPublic;
  children: ReactNode;
}

export type SpectroHooks = Pick<
  BrowserClientPublic,
  'track' | 'identify' | 'resetUser' | 'captureException' | 'flush' | 'notifyRouteChange'
>;

export function SpectroProvider(props: SpectroProviderProps): ReactNode {
  return createElement(SpectroClientContext.Provider, { value: props.client }, props.children);
}

export function useSpectro(): SpectroHooks {
  const client = useContext(SpectroClientContext);
  return useMemo(
    () => ({
      track(name: string, properties?: JSONObject): string | undefined {
        return client ? client.track(name, properties) : track(name, properties);
      },
      identify(userId: string, traits?: JSONObject): string | undefined {
        return client ? client.identify(userId, traits) : identify(userId, traits);
      },
      resetUser(): void {
        if (client) client.resetUser();
        else resetUser();
      },
      captureException(
        value: unknown,
        options?: Parameters<BrowserClientPublic['captureException']>[1],
      ): string | undefined {
        return client ? client.captureException(value, options) : captureException(value, options);
      },
      flush(
        options?: Parameters<BrowserClientPublic['flush']>[0],
      ): ReturnType<BrowserClientPublic['flush']> {
        return client ? client.flush(options) : flush(options);
      },
      notifyRouteChange(): string | undefined {
        return client ? client.notifyRouteChange() : notifyRouteChange();
      },
    }),
    [client],
  );
}

export function useTrack(): BrowserClientPublic['track'] {
  return useSpectro().track;
}

export function useIdentify(): Pick<BrowserClientPublic, 'identify' | 'resetUser'> {
  const spectro = useSpectro();
  return useMemo(() => ({ identify: spectro.identify, resetUser: spectro.resetUser }), [spectro]);
}

export function useSpectroIdentity(input: {
  userId?: string | null | undefined;
  traits?: JSONObject | undefined;
}): void {
  const { identify: identifyUser } = useSpectro();
  const { userId, traits } = input;
  useEffect(() => {
    if (typeof userId !== 'string' || userId.trim().length === 0) return;
    identifyUser(userId, traits);
  }, [identifyUser, userId, traits]);
}

export function useSpectroRouteSync(locationSignal: unknown): void {
  const spectro = useSpectro();
  useEffect(() => {
    spectro.notifyRouteChange();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the opaque signal is deliberately only a dependency.
  }, [spectro, locationSignal]);
}
