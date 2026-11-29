/**
 * Independent zero-import dev-mode Service Worker cleanup module.
 *
 * Loaded via its own <script type="module"> entry in index.html so that even if
 * a previously registered offline Service Worker serves stale cached /src/*
 * modules that fail static ESM linking for /src/main.ts, this fresh module
 * still executes, unregisters the stale Service Worker, clears offline caches,
 * and reloads cleanly into fresh Vite dev modules.
 *
 * In production builds (import.meta.env.DEV === false), this module is a no-op.
 */
if (
  import.meta.env?.DEV &&
  typeof window !== 'undefined' &&
  typeof navigator !== 'undefined' &&
  'serviceWorker' in navigator
) {
  void (async () => {
    try {
      const registrations = await navigator.serviceWorker.getRegistrations();
      const hadActiveSw = Boolean(navigator.serviceWorker.controller) || registrations.length > 0;
      if (!hadActiveSw) return;

      await Promise.all(registrations.map((reg) => reg.unregister()));

      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter(
              (k) =>
                k.startsWith('xband-twin-offline-') ||
                k.startsWith('stratos-xband-offline-')
            )
            .map((k) => caches.delete(k))
        );
      }

      const guardKey = 'stratos_dev_sw_purged_v2';
      if (!sessionStorage.getItem(guardKey)) {
        sessionStorage.setItem(guardKey, '1');
        window.location.reload();
      }
    } catch {
      // Ignore cleanup errors in restricted sandboxed contexts
    }
  })();
}
