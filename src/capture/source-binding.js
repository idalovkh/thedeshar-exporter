/* Bind isolated navigation to the exact origin where the extension runs. */
(() => {
  'use strict';
  if (location.protocol === 'https:' && !location.port) {
    Object.defineProperty(globalThis, '__materialExporterSourceOrigin', { value: location.origin, configurable: true });
  }
})();
