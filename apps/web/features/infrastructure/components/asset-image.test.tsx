import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '@/lib/api/errors';
import { setApiTokenProvider } from '@/lib/api/client';
import { clearSessionCaches } from '@/lib/auth/session-caches';
import { AssetImage, clearAssetBlobCache, loadAssetBlob } from './asset-image';

let token = 'token-1';
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ authenticated: true }) }));

const asset = { id: 'asset-1', filename: 'front.png', mimeType: 'image/png' } as never;
const okResponse = () => new Response(new Blob(['png'], { type: 'image/png' }), { status: 200 });

beforeEach(() => {
  token = 'token-1';
  setApiTokenProvider(async () => token);
  clearAssetBlobCache();
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:asset'), revokeObjectURL: vi.fn() }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setApiTokenProvider(null); });

describe('AssetImage download cache (D4)', () => {
  it('downloads an asset once for every image that shows it, with the API client token', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    render(<>{Array.from({ length: 12 }, (_, index) => <AssetImage key={index} asset={asset} alt={`device ${index}`} />)}</>);
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(12));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/v1/assets/asset-1/file'), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer token-1' }) }));
  });

  it('does not download again when the token is refreshed', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<AssetImage asset={asset} alt="front" />);
    await screen.findByRole('img');
    token = 'token-2';
    view.rerender(<AssetImage asset={asset} alt="front" />);
    await screen.findByRole('img');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('forgets a failed download so a later render retries it', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('', { status: 429 })).mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadAssetBlob(asset)).rejects.toBeInstanceOf(ApiRequestError);
    await expect(loadAssetBlob(asset)).resolves.toBeInstanceOf(Blob);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shows the placeholder when the download fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    render(<AssetImage asset={asset} alt="front" />);
    await waitFor(() => expect(screen.getByLabelText('front')).toHaveTextContent('Imagem indisponível'));
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('downloads a replaced image again instead of reusing the old version', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const v1 = { id: 'asset-1', storageKey: 'k1', sizeBytes: 3, mimeType: 'image/png' } as never;
    const v2 = { id: 'asset-1', storageKey: 'k2', sizeBytes: 5, mimeType: 'image/png' } as never;
    await loadAssetBlob(v1);
    await loadAssetBlob(v1);
    await loadAssetBlob(v2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('hides the old picture at once when the asset changes, until the new one has loaded', async () => {
    let releaseSecond!: () => void;
    const second = new Promise<Response>((resolve) => { releaseSecond = () => resolve(okResponse()); });
    const fetchMock = vi.fn().mockResolvedValueOnce(okResponse()).mockReturnValueOnce(second);
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<AssetImage asset={asset} alt="front" />);
    await screen.findByRole('img');
    view.rerender(<AssetImage asset={{ id: 'asset-2', filename: 'new.png', mimeType: 'image/png' } as never} alt="front" />);
    expect(screen.queryByRole('img')).toBeNull();
    releaseSecond();
    await screen.findByRole('img');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('is cleared with the session caches, so the next user downloads again', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    await loadAssetBlob(asset);
    clearSessionCaches();
    await loadAssetBlob(asset);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never renders a revoked URL when the asset switches A to B and back to A', async () => {
    let next = 0;
    const revoked = new Set<string>();
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:asset-${++next}`),
      revokeObjectURL: vi.fn((url: string) => { revoked.add(url); }),
    }));
    const pending = new Promise<Response>(() => undefined);
    const fetchMock = vi.fn().mockResolvedValueOnce(okResponse()).mockReturnValueOnce(pending);
    vi.stubGlobal('fetch', fetchMock);
    const assetB = { id: 'asset-2', filename: 'b.png', mimeType: 'image/png' } as never;
    const view = render(<AssetImage asset={asset} alt="front" />);
    await screen.findByRole('img');
    view.rerender(<AssetImage asset={assetB} alt="front" />);
    expect(revoked.size).toBe(1);
    view.rerender(<AssetImage asset={asset} alt="front" />);
    const shown = screen.queryByRole('img');
    if (shown) expect(revoked.has(shown.getAttribute('src') ?? '')).toBe(false);
    const img = await screen.findByRole('img');
    expect(revoked.has(img.getAttribute('src') ?? '')).toBe(false);
  });
});
