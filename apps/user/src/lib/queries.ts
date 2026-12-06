/**
 * FILE PURPOSE:
 * React Query hooks for end-user data fetching, caching, and mutation operations.
 *
 * MAIN RESPONSIBILITY:
 * Manages queries for categories, published templates, user project list, individual projects,
 * typography fonts, asset resolution, project creation from template, saving project documents, and image replacements.
 *
 * CONNECTED SYSTEMS:
 * - apps/user/src/lib/api.ts (Axios network client)
 * - apps/user/src/app/(app)/* and editor pages
 * - packages/shared data types
 */

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type {
  Asset,
  Category,
  DesignDocument,
  Font,
  PaginationMeta,
  Project,
  Template,
} from '@roohae/shared';
import { apiErrorMessage, computeUploadTimeoutMs } from '@roohae/ui';
import { api } from './api';

interface Envelope<T> {
  success: true;
  data: T;
  meta?: PaginationMeta;
}

function onError(error: unknown): void {
  toast.error(apiErrorMessage(error));
}

export function useCategories() {
  return useQuery({
    queryKey: ['categories'],
    queryFn: async () =>
      (await api.get<Envelope<Category[]>>('/categories', { params: { limit: 100 } })).data.data,
  });
}

/** A single published template (draft editing sessions load this). */
export function useTemplate(id: string | undefined) {
  return useQuery({
    queryKey: ['templates', 'detail', id],
    enabled: Boolean(id),
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: async () => (await api.get<Envelope<Template>>(`/templates/${id}`)).data.data,
  });
}

/** Published templates only — enforced server-side for the user role. */
export function useTemplates(filters: { categoryId?: string; search?: string }) {
  return useQuery({
    queryKey: ['templates', filters],
    staleTime: 60_000,
    queryFn: async () => {
      const res = await api.get<Envelope<Template[]>>('/templates', {
        params: {
          limit: 50,
          categoryId: filters.categoryId || undefined,
          search: filters.search || undefined,
        },
      });
      return res.data.data;
    },
  });
}

export function useProjects(search = '') {
  return useQuery({
    queryKey: ['projects', search],
    staleTime: 60_000,
    queryFn: async () =>
      (
        await api.get<Envelope<Project[]>>('/projects', {
          params: { limit: 50, search: search || undefined },
        })
      ).data.data,
  });
}

export function useProject(id: string | undefined) {
  return useQuery({
    queryKey: ['projects', 'detail', id],
    enabled: Boolean(id),
    staleTime: 0,
    refetchOnMount: 'always',
    queryFn: async () => (await api.get<Envelope<Project>>(`/projects/${id}`)).data.data,
  });
}

/**
 * First Save of a draft session (manual Save or first autosaved edit): creates the
 * project idempotently with clientRequestId so subsequent edits update in place.
 */
export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      templateId: string;
      sourceTemplateVersionId?: string;
      title?: string;
      clientRequestId?: string;
      document?: DesignDocument;
      thumbnail?: string;
    }) => (await api.post<Envelope<Project>>('/projects', input)).data.data,
    onSuccess: (created) => {
      qc.setQueryData(['projects', 'detail', created.id], created);
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'projects' && q.queryKey[1] !== 'detail',
      });
    },
  });
}

export function useSaveProject(defaultId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      projectId,
      ...input
    }: {
      projectId?: string;
      title?: string;
      document?: DesignDocument;
      thumbnail?: string;
      expectedRevision?: number;
    }) => {
      const targetId = projectId ?? defaultId;
      if (!targetId) throw new Error('Project id is missing');
      return (await api.patch<Envelope<Project>>(`/projects/${targetId}`, input)).data.data;
    },
    onSuccess: (updated) => {
      qc.setQueryData(['projects', 'detail', updated.id], updated);
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'projects' && q.queryKey[1] !== 'detail',
      });
    },
  });
}

export function useSyncProjectToLatest(defaultId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input?: {
      projectId?: string;
      expectedSourceVersionId?: string;
      expectedRevision?: number;
    }) => {
      const targetId = input?.projectId ?? defaultId;
      if (!targetId) throw new Error('Project id is missing');
      return (
        await api.post<Envelope<Project>>(`/projects/${targetId}/sync-template-version`, {
          ...(input?.expectedSourceVersionId
            ? { expectedSourceVersionId: input.expectedSourceVersionId }
            : {}),
          ...(input?.expectedRevision !== undefined
            ? { expectedRevision: input.expectedRevision }
            : {}),
        })
      ).data.data;
    },
    onSuccess: (updated) => {
      qc.setQueryData(['projects', 'detail', updated.id], updated);
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'projects' && q.queryKey[1] !== 'detail',
      });
    },
  });
}

export interface TemplateMergeSummary {
  addedObjects: number;
  removedObjects: number;
  updatedObjects: number;
  preservedCustomizations: number;
  addedPages: number;
  removedPages: number;
}

export function useMergeProjectTemplateUpdate(defaultId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input?: { projectId?: string; expectedRevision?: number }) => {
      const targetId = input?.projectId ?? defaultId;
      if (!targetId) throw new Error('Project id is missing');
      return (
        await api.post<Envelope<{ project: Project; summary: TemplateMergeSummary }>>(
          `/projects/${targetId}/merge-template`,
          {
            ...(input?.expectedRevision !== undefined
              ? { expectedRevision: input.expectedRevision }
              : {}),
          },
        )
      ).data.data;
    },
    onSuccess: (result) => {
      qc.setQueryData(['projects', 'detail', result.project.id], result.project);
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'projects' && q.queryKey[1] !== 'detail',
      });
    },
  });
}

export function useRenameProject(defaultId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      projectId?: string;
      title: string;
      expectedRevision?: number;
    }) => {
      const targetId = input.projectId ?? defaultId;
      if (!targetId) throw new Error('Project id is missing');
      return (
        await api.patch<Envelope<Project>>(`/projects/${targetId}/rename`, {
          title: input.title,
          ...(input.expectedRevision !== undefined
            ? { expectedRevision: input.expectedRevision }
            : {}),
        })
      ).data.data;
    },
    onSuccess: (updated) => {
      qc.setQueryData(['projects', 'detail', updated.id], updated);
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'projects' && q.queryKey[1] !== 'detail',
      });
    },
  });
}

export function useSyncProjectThumbnail(defaultId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      projectId,
      revision,
      thumbnail,
    }: {
      projectId?: string;
      revision: number;
      thumbnail: string;
    }) => {
      const targetId = projectId ?? defaultId;
      if (!targetId) throw new Error('Project id is missing');
      return (
        await api.patch<Envelope<Project>>(`/projects/${targetId}/thumbnail`, {
          revision,
          thumbnail,
        })
      ).data.data;
    },
    onSuccess: (updated) => {
      qc.setQueryData(['projects', 'detail', updated.id], updated);
      void qc.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'projects' && q.queryKey[1] !== 'detail',
      });
    },
  });
}

export function useDeleteProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => (await api.delete(`/projects/${id}`)).data,
    onSuccess: () => {
      toast.success('Design deleted');
      void qc.invalidateQueries({ queryKey: ['projects'] });
    },
    onError,
  });
}

export function useFonts() {
  return useQuery({
    queryKey: ['fonts'],
    staleTime: 5 * 60_000, // font families change rarely — avoid refetch churn
    queryFn: async () => (await api.get<Envelope<Font[]>>('/fonts')).data.data,
  });
}

/**
 * Resolve the asset ids referenced by a design document to original URLs.
 * The server scopes resolution to the given project OR published template
 * plus the user's own uploads — the admin library is never exposed.
 */
export function useResolveAssets(
  ids: string[],
  scope: { projectId?: string; templateId?: string },
) {
  return useQuery({
    queryKey: ['assets', 'resolve', scope.projectId ?? scope.templateId, [...ids].sort()],
    enabled: ids.length > 0 && Boolean(scope.projectId || scope.templateId),
    staleTime: 5 * 60_000,
    queryFn: async () =>
      (await api.post<Envelope<Asset[]>>('/assets/resolve', { ids, ...scope })).data.data,
  });
}

export interface UploadReplacementInput {
  file: File;
  operationId?: string;
  onProgress?: (loadedBytes: number, totalBytes?: number) => void;
}

/**
 * Upload a replacement image for an editable placeholder (original preserved).
 * Supports idempotent X-Upload-Operation-Id retries, adaptive timeouts, and real progress bytes.
 * Always resolves to an array.
 */
export function useUploadReplacement() {
  return useMutation({
    mutationFn: async (input: File | UploadReplacementInput) => {
      const file = input instanceof File ? input : input.file;
      const operationId = input instanceof File ? undefined : input.operationId;
      const onProgress = input instanceof File ? undefined : input.onProgress;
      const form = new FormData();
      form.append('file', file);
      const res = await api.post<Envelope<Asset[]>>('/assets/replacements', form, {
        timeout: computeUploadTimeoutMs(file.size),
        headers: operationId ? { 'X-Upload-Operation-Id': operationId } : undefined,
        onUploadProgress: onProgress
          ? (evt) => {
              onProgress(evt.loaded, evt.total ?? file.size);
            }
          : undefined,
      });
      return res.data.data;
    },
    onError,
  });
}

export function useUploadGeneratedAsset() {
  return useMutation({
    mutationFn: async ({
      blob,
      fileName,
      purpose,
      projectId,
      templateId,
    }: {
      blob: Blob;
      fileName: string;
      purpose?: string;
      projectId?: string;
      templateId?: string;
    }) => {
      const form = new FormData();
      form.append('file', blob, fileName);
      if (purpose) form.append('purpose', purpose);
      if (projectId) form.append('projectId', projectId);
      if (templateId) form.append('templateId', templateId);
      return (await api.post<Envelope<Asset>>('/assets/generated', form)).data.data;
    },
    onError,
  });
}
