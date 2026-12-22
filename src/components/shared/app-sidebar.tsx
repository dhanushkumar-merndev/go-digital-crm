'use client';

import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useId, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { ChevronDown, CircleHelp, ShieldCheck } from 'lucide-react';
import {
  EMPTY_NAVIGATION_ACCESS,
  filterNavigationItems,
  roleNavigation,
  type NavigationAccess,
} from '@/config/navigation';
import { moduleForPage, roleIgnoresModules } from '@/config/navigation/modules';
import type { NavItem, RoleKey } from '@/config/navigation/types';
import { useDisabledModules } from '@/hooks/use-disabled-modules';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet';
import { useUiStore } from '@/stores/ui-store';
import { AppIcon } from './icon';

type NavigationEntry =
  | { kind: 'item'; item: NavItem }
  | { kind: 'group'; title: string; icon: string; items: NavItem[] };

// Consecutive items that share a group become one collapsible entry.
function navigationEntries(items: NavItem[]) {
  const entries: NavigationEntry[] = [];
  for (const item of items) {
    const previous = entries.at(-1);
    if (!item.group) entries.push({ kind: 'item', item });
    else if (previous?.kind === 'group' && previous.title === item.group.title)
      previous.items.push(item);
    else entries.push({ kind: 'group', ...item.group, items: [item] });
  }
  return entries;
}

function NavigationLink({
  item,
  href,
  active,
  onNavigate,
  className,
}: {
  item: NavItem;
  href: string;
  active: boolean;
  onNavigate?: () => void;
  className?: string;
}) {
  return (
    <Link
      href={href}
      onClick={onNavigate}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex h-10 items-center gap-3 rounded-lg px-3 text-[13px] font-medium transition-colors',
        active
          ? 'bg-blue-500 text-white shadow-sm'
          : 'text-slate-300 hover:bg-white/7 hover:text-white',
        className,
      )}
    >
      <AppIcon name={item.icon} className="size-[17px] shrink-0" />
      <span className="truncate">{item.title}</span>
    </Link>
  );
}

function isActiveSlug(pathname: string, role: RoleKey, slug: string) {
  return pathname === `/${role}/${slug}` || pathname.startsWith(`/${role}/${slug}/`);
}

// A section opens and closes like an accordion (product decision 2026-11-26). The section
// holding the current page starts open and reopens whenever you navigate into it; every
// other section starts closed. The user's own choices are remembered per browser. Several
// sections can be open at once.
function NavigationGroup({
  title,
  icon,
  items,
  role,
  pathname,
  onNavigate,
}: {
  title: string;
  icon: string;
  items: NavItem[];
  role: RoleKey;
  pathname: string;
  onNavigate?: () => void;
}) {
  const panelId = useId();
  const key = `${role}:${title}`;
  const containsActive = items.some((item) => isActiveSlug(pathname, role, item.slug));
  const stored = useUiStore((state) => state.navigationGroups[key]);
  const setGroup = useUiStore((state) => state.setNavigationGroup);
  const open = stored ?? containsActive;
  // Arriving from another section (a link, a redirect) opens this one. Only the arrival does:
  // the user can still close the section that holds the current page.
  const wasActive = useRef(containsActive);
  useEffect(() => {
    if (containsActive && !wasActive.current && !open) setGroup(key, true);
    wasActive.current = containsActive;
  }, [containsActive, key, open, setGroup]);
  return (
    <div className="pt-1 first:pt-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setGroup(key, !open)}
        className={cn(
          'group flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-[11px] font-semibold uppercase tracking-[0.12em] transition-colors',
          containsActive && !open
            ? 'text-white'
            : 'text-slate-400 hover:bg-white/5 hover:text-slate-200',
        )}
      >
        <AppIcon name={icon} className="size-[15px] shrink-0" />
        <span className="flex-1 truncate text-left">{title}</span>
        {containsActive && !open ? (
          <span className="size-1.5 rounded-full bg-blue-400" aria-hidden />
        ) : null}
        <ChevronDown
          className={cn(
            'size-3.5 shrink-0 transition-transform duration-200',
            open ? '' : '-rotate-90',
          )}
          aria-hidden
        />
      </button>
      <div
        id={panelId}
        className={cn(
          'grid transition-[grid-template-rows] duration-200 ease-out',
          open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        )}
      >
        <div className="overflow-hidden" inert={!open}>
          <div className="space-y-1 pt-1 pb-2">
            {items.map((item) => (
              <NavigationLink
                key={item.slug}
                item={item}
                href={`/${role}/${item.slug}`}
                active={isActiveSlug(pathname, role, item.slug)}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function SidebarContent({
  role,
  previewMode,
  navigationAccess,
  onNavigate,
}: {
  role: RoleKey;
  previewMode: boolean;
  navigationAccess: NavigationAccess;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const navigation = roleNavigation[role];
  const disabledModules = useDisabledModules(!previewMode && !roleIgnoresModules(role));
  // A module the Super Admin turned off for this dealership leaves the sidebar. The
  // dashboard stays, so a department whose module is off still has a page explaining it.
  const navigationItems = filterNavigationItems(navigation.items, navigationAccess).filter(
    (item) => {
      if (item.slug === 'dashboard' || !disabledModules.size) return true;
      const moduleKey = moduleForPage(role, item.slug);
      return !moduleKey || !disabledModules.has(moduleKey);
    },
  );
  const supportHref =
    role === 'super-admin'
      ? '/super-admin/support-sessions'
      : role === 'business-owner'
        ? '/business-owner/support-maintenance'
        : null;
  return (
    <>
      <div className="flex h-16 items-center gap-3 border-b border-white/10 px-5">
        <Image
          src="/logo.webp"
          alt="Go Digital Marketing CRM"
          width={36}
          height={36}
          className="rounded-lg object-contain"
          priority
        />
        <div>
          <p className="text-sm font-bold text-white">Go Digital</p>
          <p className="text-[11px] text-slate-400">Marketing CRM</p>
        </div>
      </div>
      <div className="border-b border-white/10 p-4">
        <p className="mb-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-slate-500">
          {previewMode ? 'Viewing as' : 'Workspace'}
        </p>
        <p className="truncate text-sm font-semibold text-white">{navigation.shortLabel}</p>
        <div className="mt-3 flex items-center gap-2 text-xs text-slate-400">
          <ShieldCheck className="size-3.5" />
          {previewMode ? navigation.scope : 'Assigned data scope'}
        </div>
      </div>
      <nav className="flex-1 space-y-1 overflow-y-auto px-3 py-4">
        {navigationEntries(navigationItems).map((entry, index, entries) => {
          if (entry.kind === 'group')
            return (
              <NavigationGroup
                key={`group:${entry.title}`}
                title={entry.title}
                icon={entry.icon}
                items={entry.items}
                role={role}
                pathname={pathname}
                onNavigate={onNavigate}
              />
            );
          const href = `/${role}/${entry.item.slug}`;
          // A loose link after a section gets the same gap, so it doesn't read as
          // that section's last item.
          const afterGroup = entries[index - 1]?.kind === 'group';
          return (
            <NavigationLink
              key={entry.item.slug}
              className={afterGroup ? 'mt-3' : undefined}
              item={entry.item}
              href={href}
              active={pathname === href || pathname.startsWith(`${href}/`)}
              onNavigate={onNavigate}
            />
          );
        })}
      </nav>
      <div className="border-t border-white/10 p-3">
        <Dialog>
          <DialogTrigger asChild>
            <button
              type="button"
              className="flex h-9 w-full items-center gap-3 rounded-lg px-3 text-xs text-slate-400 hover:bg-white/5 hover:text-white"
            >
              <CircleHelp className="size-4" />
              Help & support
            </button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Help & support</DialogTitle>
              <DialogDescription>
                {supportHref
                  ? 'Open the authorized support workspace to review or manage support access.'
                  : 'Contact your dealership Client Admin and share the page name and what you were trying to do. Platform support can access tenant data only through an approved support session.'}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Close
                </Button>
              </DialogClose>
              {supportHref ? (
                <Button asChild>
                  <Link href={supportHref} onClick={onNavigate}>
                    Open support workspace
                  </Link>
                </Button>
              ) : null}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </>
  );
}

export function AppSidebar({
  role,
  previewMode,
  navigationAccess = EMPTY_NAVIGATION_ACCESS,
}: {
  role: RoleKey;
  previewMode: boolean;
  navigationAccess?: NavigationAccess;
}) {
  const open = useUiStore((state) => state.mobileNavigationOpen);
  const setOpen = useUiStore((state) => state.setMobileNavigationOpen);
  // Remembered open/closed sections load after the first render (see ui-store).
  useEffect(() => {
    try {
      void useUiStore.persist.rehydrate();
    } catch {
      // Blocked storage: sections use their defaults.
    }
  }, []);
  return (
    <>
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[252px] flex-col bg-sidebar text-slate-200 lg:flex">
        <SidebarContent role={role} previewMode={previewMode} navigationAccess={navigationAccess} />
      </aside>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="left"
          className="flex flex-col border-0 bg-sidebar p-0 text-slate-200 lg:hidden"
        >
          <SheetTitle className="sr-only">Application navigation</SheetTitle>
          <SheetDescription className="sr-only">Role-specific CRM navigation</SheetDescription>
          <SidebarContent
            role={role}
            previewMode={previewMode}
            navigationAccess={navigationAccess}
            onNavigate={() => setOpen(false)}
          />
        </SheetContent>
      </Sheet>
    </>
  );
}
