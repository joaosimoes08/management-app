import '@testing-library/jest-dom/vitest';
import { vi } from 'vitest';

// Node's native localStorage getter can shadow jsdom's storage on newer Node versions.
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: (globalThis as typeof globalThis & { jsdom: { window: Window } }).jsdom.window.localStorage,
});

// jsdom installs its own Blob, but Response/fetch stay Node's (undici). In a browser both come from one realm.
// Node 22's undici cannot read a jsdom Blob body ("object.stream is not a function") and resolves
// response.blob() with Node's Blob, which fails `instanceof Blob`. Production images run node:22, so the
// tests must pass there: convert jsdom Blob bodies on the way in and hand back a jsdom Blob from blob().
// On Node versions whose undici already does this, both branches are no-ops.
{
  const NativeResponse = globalThis.Response;
  const PageBlob = globalThis.Blob;
  const isPageBlob = (value: unknown): value is Blob => value instanceof PageBlob && typeof (value as Blob).stream !== 'function';

  class PageRealmResponse extends NativeResponse {
    constructor(body?: BodyInit | null, init?: ResponseInit) {
      if (isPageBlob(body)) {
        const blob = body;
        const headers = new Headers(init?.headers);
        if (blob.type && !headers.has('content-type')) headers.set('content-type', blob.type);
        body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new Uint8Array(await blob.arrayBuffer()));
            controller.close();
          },
        });
        init = { ...init, headers };
      }
      super(body, init);
    }

    override async blob(): Promise<Blob> {
      const blob = await super.blob();
      if ((blob as unknown) instanceof PageBlob) return blob;
      return new PageBlob([await blob.arrayBuffer()], { type: blob.type });
    }
  }

  Object.defineProperty(globalThis, 'Response', { configurable: true, writable: true, value: PageRealmResponse });
}

// Components read the API's power defaults through a React Query hook; tests render them without a QueryClient,
// so every suite gets the fixture unless it mocks the hook itself.
vi.mock('@/features/infrastructure/use-power-defaults', async () => {
  const { TEST_POWER_DEFAULTS } = await import('@/features/infrastructure/__fixtures__/power-defaults');
  return { POWER_DEFAULTS_QUERY_KEY: ['infrastructure', 'power-defaults'], usePowerDefaults: () => TEST_POWER_DEFAULTS };
});
