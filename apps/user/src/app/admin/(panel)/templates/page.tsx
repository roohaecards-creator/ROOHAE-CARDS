/**
 * FILE PURPOSE:
 * Design template catalog management page for admin inside user app.
 *
 * MAIN RESPONSIBILITY:
 * Provides template listing with status tab filter and search, card grid with action menus
 * (publish/unpublish, duplicate, archive, delete), and creation dialog.
 *
 * CONNECTED SYSTEMS:
 * - apps/user/src/lib/admin-queries.ts (useTemplates, useCategories, useCreateTemplate, useSetTemplateStatus, useDuplicateTemplate, useDeleteTemplate)
 * - apps/user/src/app/admin/editor/[templateId]/page.tsx
 * - apps/api/src/modules/templates/templates.routes.ts
 */

'use client';

import { memo, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LayoutTemplate, MoreHorizontal, Plus, Search } from 'lucide-react';
import type { Template, TemplateStatus } from '@roohae/shared';
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  GridFsThumbnail,
  Input,
  Label,
  RoohaeDeleteDialog,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@roohae/ui';
import { api, API_BASE_URL } from '@/lib/api';
import { PageHeader } from '@/components/AdminShell';
import {
  useCategories,
  useCreateTemplate,
  useDeleteTemplate,
  useDuplicateTemplate,
  useSetTemplateStatus,
  useTemplates,
} from '@/lib/admin-queries';

const STATUS_BADGE: Record<TemplateStatus, 'success' | 'warning' | 'muted'> = {
  published: 'success',
  draft: 'warning',
  archived: 'muted',
};

export default function TemplatesPage() {
  const router = useRouter();
  const [status, setStatus] = useState<string>('all');
  const [search, setSearch] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Template | null>(null);

  // API QUERIES & MUTATIONS:
  // Fetches templates and handles status change, duplication, deletion
  const { data, isLoading } = useTemplates({
    status: status === 'all' ? undefined : status,
    search,
  });
  const setStatusMutation = useSetTemplateStatus();
  const duplicateMutation = useDuplicateTemplate();
  const deleteMutation = useDeleteTemplate();

  return (
    <>
      <PageHeader
        title="Templates"
        description="Design templates users can customize. Only published templates are visible to users."
        breadcrumb="Admin / Templates"
        actions={
          // BUTTON:
          // Open create template dialog
          <Button onClick={() => setCreateOpen(true)}>
            <Plus className="h-4 w-4" /> Create template
          </Button>
        }
      />

      <div className="mb-6 flex flex-wrap items-center gap-4">
        {/* TABS:
            Filter templates by published, draft, or archived status */}
        <Tabs value={status} onValueChange={setStatus}>
          <TabsList>
            <TabsTrigger value="all">All</TabsTrigger>
            <TabsTrigger value="draft">Drafts</TabsTrigger>
            <TabsTrigger value="published">Published</TabsTrigger>
            <TabsTrigger value="archived">Archived</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="relative w-full max-w-sm">
          <Search className="absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[#6B6B6B]" />
          <Input
            placeholder="Search templates…"
            className="pl-11 h-11 rounded-full bg-[#FFFDF9] border-none shadow-sm"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {isLoading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="aspect-[4/3]" />
          ))}
        </div>
      ) : !data?.items.length ? (
        <EmptyState
          icon={<LayoutTemplate className="h-8 w-8" />}
          title="No templates found"
          description="Create a template from a category to get started."
          action={
            <Button onClick={() => setCreateOpen(true)}>
              <Plus className="h-4 w-4" /> Create template
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {data.items.map((template) => (
            <TemplateCard
              key={template.id}
              template={template}
              onOpen={() => router.push(`/admin/editor/${template.id}`)}
              onPublish={() =>
                setStatusMutation.mutate({
                  id: template.id,
                  status: template.status === 'published' ? 'draft' : 'published',
                })
              }
              onArchive={() => setStatusMutation.mutate({ id: template.id, status: 'archived' })}
              onDuplicate={() => duplicateMutation.mutate(template.id)}
              onDelete={() => setDeleteTarget(template)}
            />
          ))}
        </div>
      )}

      {/* CREATE TEMPLATE DIALOG */}
      <CreateTemplateDialog open={createOpen} onOpenChange={setCreateOpen} />

      <RoohaeDeleteDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title="Delete this template?"
        description="This template will be permanently removed from the catalog. Existing customer projects are preserved."
        itemName={deleteTarget?.title}
        confirmLabel="Delete template"
        loading={deleteMutation.isPending}
        preview={
          deleteTarget ? (
            <GridFsThumbnail
              apiClient={api}
              apiBaseUrl={API_BASE_URL}
              thumbnailAssetId={deleteTarget.thumbnailAssetId}
              thumbnailUrl={deleteTarget.thumbnailUrl}
              alt={deleteTarget.title}
              className="h-full w-full object-cover"
              fallback={
                <div className="flex h-full items-center justify-center">
                  <LayoutTemplate className="h-4 w-4 text-[#C5A572]/50" />
                </div>
              }
            />
          ) : undefined
        }
        onConfirm={async () => {
          if (!deleteTarget) return;
          await deleteMutation.mutateAsync(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </>
  );
}

const TemplateCard = memo(function TemplateCard({
  template,
  onOpen,
  onPublish,
  onArchive,
  onDuplicate,
  onDelete,
}: {
  template: Template;
  onOpen: () => void;
  onPublish: () => void;
  onArchive: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  return (
    <Card className="group overflow-hidden rounded-[32px] border-[#EADFC8] bg-[#FBF8F1] shadow-sm transition-all hover:shadow-md">
      {/* BUTTON / LINK:
          Open template in admin canvas editor */}
      <button onClick={onOpen} className="block w-full">
        <div className="relative aspect-[4/3] w-full overflow-hidden bg-[#F5EFE4] border-b border-[#EADFC8]">
          <GridFsThumbnail
            apiClient={api}
            apiBaseUrl={API_BASE_URL}
            thumbnailAssetId={template.thumbnailAssetId}
            thumbnailUrl={template.thumbnailUrl}
            alt={template.title}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
            fallback={
              <div className="flex h-full items-center justify-center text-[#EADFC8]">
                <LayoutTemplate className="h-10 w-10 text-[#C5A572]/40" />
              </div>
            }
          />
        </div>
      </button>
      <div className="flex items-start justify-between gap-3 p-6 pt-5">
        <div className="min-w-0">
          <p className="truncate text-[18px] font-primary font-medium text-[#1F1F1F]">{template.title}</p>
          <p className="mt-1 truncate text-[14px] font-secondary text-[#7A6B53]">
            {template.category?.name ?? '—'} · {template.width}×{template.height}
            {template.unit}
          </p>
          {template.status === 'draft' ? (
            <p className="mt-3.5 text-[14px] font-medium text-[#1F1F1F] capitalize">
              {template.status}
            </p>
          ) : (
            <div className="mt-3">
              <Badge variant={STATUS_BADGE[template.status]} className="capitalize">
                {template.status}
              </Badge>
            </div>
          )}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {/* BUTTON:
                Template card options menu */}
            <Button variant="ghost" size="icon-sm" className="-mr-2 -mt-1 text-[#8C7A5E] hover:text-[#1F1F1F] hover:bg-[#1F1F1F]/5">
              <MoreHorizontal className="h-5 w-5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            {/* Details panel */}
            <div className="px-3 py-3 border-b border-[#E7DDD6] mb-1">
              <p className="text-[11px] font-semibold uppercase tracking-widest text-[#C5A572] mb-2">Details</p>
              <div className="space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[11px] text-[#6B6B6B]">Name</span>
                  <span className="text-[11px] font-medium text-[#1F1F1F] text-right truncate max-w-[120px]">{template.title}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[#6B6B6B]">Size</span>
                  <span className="text-[11px] font-medium text-[#1F1F1F]">{template.width}×{template.height}{template.unit}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[#6B6B6B]">Category</span>
                  <span className="text-[11px] font-medium text-[#1F1F1F] truncate max-w-[120px]">{template.category?.name ?? '—'}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[#6B6B6B]">Status</span>
                  <span className="text-[11px] font-medium capitalize text-[#1F1F1F]">{template.status}</span>
                </div>
              </div>
            </div>
            {/* BUTTON:
                Open in editor */}
            <DropdownMenuItem onSelect={onOpen}>Open in editor</DropdownMenuItem>
            {/* BUTTON:
                Publish / Unpublish toggle */}
            <DropdownMenuItem onSelect={onPublish}>
              {template.status === 'published' ? 'Unpublish' : 'Publish'}
            </DropdownMenuItem>
            {/* BUTTON:
                Duplicate template */}
            <DropdownMenuItem onSelect={onDuplicate}>Duplicate</DropdownMenuItem>
            {template.status !== 'archived' && (
              <DropdownMenuItem onSelect={onArchive}>Archive</DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            {/* BUTTON:
                Delete template */}
            <DropdownMenuItem destructive onSelect={onDelete}>
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </Card>
  );
});

function CreateTemplateDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const { data: categories } = useCategories();
  const createMutation = useCreateTemplate();

  const [title, setTitle] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');

  const selected = useMemo(
    () => categories?.find((c) => c.id === categoryId),
    [categories, categoryId],
  );

  function onCategoryChange(id: string) {
    setCategoryId(id);
    const category = categories?.find((c) => c.id === id);
    if (category) {
      setWidth(String(category.width));
      setHeight(String(category.height));
    }
  }

  // SUBMIT FLOW:
  // Form submission -> createMutation -> POST /api/v1/templates -> routes to /admin/editor/[id]
  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!selected) return;
    const template = await createMutation.mutateAsync({
      title: title.trim(),
      categoryId,
      width: Number(width),
      height: Number(height),
      unit: selected.unit,
      orientation: selected.orientation,
      tags: [],
    });
    onOpenChange(false);
    router.push(`/admin/editor/${template.id}`);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Create template"
        description="Selecting a category fills in its dimensions — adjust them if this template needs a custom size."
        className="max-w-3xl"
      >
        <form onSubmit={onSubmit} className="space-y-6 pt-2">
          <div className="space-y-2">
            <Label htmlFor="tpl-title">Title</Label>
            <Input
              id="tpl-title"
              required
              placeholder="e.g. Elegant Wedding Invitation"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label>Category</Label>
            <Select value={categoryId} onValueChange={onCategoryChange}>
              <SelectTrigger>
                <SelectValue placeholder="Choose a category" />
              </SelectTrigger>
              <SelectContent>
                {categories?.map((category) => (
                  <SelectItem key={category.id} value={category.id}>
                    {category.name} ({category.width}×{category.height}
                    {category.unit})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-6">
            <div className="space-y-2">
              <Label htmlFor="tpl-width">Width {selected ? `(${selected.unit})` : ''}</Label>
              <Input
                id="tpl-width"
                type="number"
                required
                min={1}
                disabled={!selected}
                value={width}
                onChange={(e) => setWidth(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="tpl-height">Height {selected ? `(${selected.unit})` : ''}</Label>
              <Input
                id="tpl-height"
                type="number"
                required
                min={1}
                disabled={!selected}
                value={height}
                onChange={(e) => setHeight(e.target.value)}
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!selected} loading={createMutation.isPending}>
              Create & open editor
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
