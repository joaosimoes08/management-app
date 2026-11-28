'use client';

import { apiBlob } from '@/lib/api/client';
import { useAuth } from '@/lib/auth';
import { registerSessionCache } from '@/lib/auth/session-caches';
import { useEffect, useState, type ImgHTMLAttributes, type ReactNode } from 'react';
import type { AssetFile } from '../types';
import { useUiText } from '@/components/ui/use-ui-text';

type AssetImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  asset?: AssetFile | null;
  alt: string;
  fallback?: ReactNode;
};

/**
 * One download per asset version for the whole page. The blob is kept by asset id plus the fields that change when
 * the stored file changes (storage key, size, upload time), so a replaced image is fetched again instead of showing
 * the old picture, while a rack that shows the same model image on many devices, or a token refresh that re-runs every
 * effect, still refetches nothing. A failed download is dropped so the next render can retry. The cache belongs to the
 * signed-in user: the auth provider clears it on sign-out or when a different user signs in. The API also sends
 * long-lived Cache-Control and an ETag, so a page reload is served from the browser cache.
 */
const MAX_CACHED_ASSETS = 300;
const assetBlobs = new Map<string, Promise<Blob>>();

type AssetRef = Pick<AssetFile, 'id'> & Partial<Pick<AssetFile, 'storageKey' | 'sizeBytes' | 'createdAt'>>;

/** Cache key for one version of an asset's file. */
export function assetBlobKey(asset: AssetRef): string {
  return [asset.id, asset.storageKey ?? '', asset.sizeBytes ?? '', asset.createdAt ?? ''].join('|');
}

export function loadAssetBlob(asset: AssetRef): Promise<Blob> {
  const key = assetBlobKey(asset);
  const cached = assetBlobs.get(key);
  if (cached) return cached;
  // The API client adds the bearer token itself, so this component never handles a token.
  const request = apiBlob(`/api/v1/assets/${encodeURIComponent(asset.id)}/file`);
  request.catch(() => { if (assetBlobs.get(key) === request) assetBlobs.delete(key); });
  assetBlobs.set(key, request);
  if (assetBlobs.size > MAX_CACHED_ASSETS) assetBlobs.delete(assetBlobs.keys().next().value as string);
  return request;
}

/** Forget every cached asset (sign-out, user change, tests). */
export function clearAssetBlobCache() { assetBlobs.clear(); }

registerSessionCache(clearAssetBlobCache);

/** Renders an authenticated asset image as an object URL (assets require a Bearer token). */
export function AssetImage({ asset, alt, className, loading = 'lazy', fallback, ...props }: AssetImageProps) {
  const ui = useUiText();
  const { authenticated } = useAuth();
  // The object URL is stored with the key it was made for, so when the asset changes the old picture is hidden at
  // once (placeholder until the new one loads) instead of staying on screen.
  const key = asset?.id && authenticated ? assetBlobKey(asset) : '';
  const [loaded, setLoaded] = useState<{ key: string; url: string }>({ key: '', url: '' });

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    if (!key || !asset) return () => undefined;
    loadAssetBlob(asset)
      .then((blob) => {
        if (active) {
          objectUrl = URL.createObjectURL(blob);
          setLoaded({ key, url: objectUrl });
        }
      })
      .catch(() => {
        if (active) setLoaded({ key, url: '' });
      });
    return () => {
      active = false;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        // Forget the revoked URL too, so returning to this key later never renders it as a broken image.
        const revoked = objectUrl;
        setLoaded((current) => (current.url === revoked ? { key: '', url: '' } : current));
      }
    };
    // `key` covers every asset field the download depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const src = key && loaded.key === key ? loaded.url : '';
  return src
    ? <img src={src} alt={alt} className={className} loading={loading} {...props} />
    : fallback ?? <span className="asset-image-placeholder" aria-label={alt}>{ui('infrastructure.assetImage.imageUnavailable')}</span>;
}
