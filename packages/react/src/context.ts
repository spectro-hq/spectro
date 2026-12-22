import type { BrowserClientPublic } from '@spectro/browser';
import { createContext } from 'react';

export const SpectroClientContext = createContext<BrowserClientPublic | undefined>(undefined);
