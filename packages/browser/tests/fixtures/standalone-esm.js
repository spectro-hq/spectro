/* oxlint-disable no-underscore-dangle -- explicit static-HTML readiness handle. */
import * as api from './browser.esm.js';

globalThis.standaloneApi = api;
globalThis.__standaloneReady = true;
