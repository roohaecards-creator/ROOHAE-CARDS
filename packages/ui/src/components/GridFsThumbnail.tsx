'use client';

/**
 * FILE PURPOSE:
 * Authenticated, GridFS-backed thumbnail renderer for Template and Project cards.
 *
 * MAIN RESPONSIBILITY:
 * Normalizes asset references to the configured API base URL (never leaking localhost
 * in production), fetches private/draft GridFS thumbnails via the shared Axios client
 * (Bearer auth + automatic token refresh -> Blob -> ObjectURL), and renders a graceful
 * fallback placeholder whenever a thumbnail is absent or fails to load.
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AxiosInstance } from 'axios';
import { createAuthenticatedImageFetcher, resolveGridFsAssetUrl } from '../lib/api';
import { cn } from '../lib/cn';

export interface GridFsThumbnailProps {
  apiClient: AxiosInstance;
  apiBaseUrl: string;
  thumbnailAssetId?: string | null;
  thumbnailUrl?: string | null;
  alt: string;
  className?: string;
  fallback: ReactNode;
}

export function GridFsThumbnail({
  apiClient,
  apiBaseUrl,
  thumbnailAssetId,
  thumbnailUrl,
  alt,
  className,
  fallback,
}: GridFsThumbnailProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const resolvedUrl = useMemo(() => {
    if (thumbnailAssetId) {
      return resolveGridFsAssetUrl(apiBaseUrl, thumbnailAssetId, 'thumbnail');
    }
    if (thumbnailUrl) {
      return resolveGridFsAssetUrl(apiBaseUrl, thumbnailUrl);
    }
    return '';
  }, [apiBaseUrl, thumbnailAssetId, thumbnailUrl]);

  const fetchBlob = useMemo(
    () => createAuthenticatedImageFetcher(apiClient, apiBaseUrl),
    [apiClient, apiBaseUrl],
  );

  useEffect(() => {
    if (!resolvedUrl) {
      setObjectUrl(null);
      setLoading(false);
      setFailed(false);
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setLoading(true);
    setFailed(false);

    fetchBlob(resolvedUrl)
      .then((blob) => {
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setObjectUrl(null);
        setLoading(false);
        setFailed(true);
      });

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [resolvedUrl, fetchBlob]);

  if (!resolvedUrl || failed) {
    return <>{fallback}</>;
  }

  if (loading && !objectUrl) {
    return <div className={cn('h-full w-full animate-pulse bg-[#EFE7DA]', className)} />;
  }

  if (!objectUrl) {
    return <>{fallback}</>;
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={objectUrl}
      alt={alt}
      decoding="async"
      onError={() => setFailed(true)}
      className={className}
    />
  );
}
