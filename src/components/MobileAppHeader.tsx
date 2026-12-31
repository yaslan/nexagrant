'use client';

import React, { useState } from 'react';
import BrandLogo from '@/components/BrandLogo';
import Link from 'next/link';
import SidebarNav from './SidebarNav';
import UserMenu, { type UserMenuWorkspace } from './UserMenu';
import ThemeToggle from './ThemeToggle';
import { Menu, X } from 'lucide-react';
import CoBrandBadge from './CoBrandBadge';
import FeedbackWidget from './FeedbackWidget';
import type { ShellCoBrand } from '@/lib/agency/cobrand-store';

interface MobileAppHeaderProps {
  locale: string;
  /** Workspace slug, forwarded to the feedback entry point. */
  workspace?: string;
  userName?: string;
  userEmail?: string;
  userImage?: string;
  roleName?: string;
  isPlatformAdmin?: boolean;
  canManageModules?: boolean;
  canManageUsers?: boolean;
  /** Forwarded to the user menu: the plan and trial link (NG-11, NG_PLAN_VIEW_ACTION). */
  canViewNgPlan?: boolean;
  hiddenNavKeys?: readonly string[];
  /** Real workspaces of the session, resolved server-side. See UserMenu. */
  workspaces?: UserMenuWorkspace[];
  /** FB KAMU B4: the agency co-brand of a linked tenant; null elsewhere. */
  cobrand?: ShellCoBrand | null;
}

export default function MobileAppHeader({
  locale,
  workspace,
  userName,
  userEmail,
  userImage,
  roleName,
  isPlatformAdmin = false,
  canManageModules = false,
  canManageUsers = false,
  canViewNgPlan = false,
  hiddenNavKeys = [],
  workspaces = [],
  cobrand = null,
}: MobileAppHeaderProps) {
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <>
      {/* Mobile Top Header */}
      <header className="h-14 border-b border-border bg-surface flex md:hidden items-center px-4 justify-between shadow-2xs shrink-0 sticky top-0 z-30">
        <div className="flex items-center space-x-3">
          <button
            onClick={() => setMobileOpen(true)}
            className="p-2 -ml-1 text-ink-2 hover:text-ink hover:bg-surface-hover rounded-lg transition"
            aria-label="Open Mobile Menu"
          >
            <Menu className="w-5 h-5" />
          </button>

          <Link href={`/${locale}`} className="flex items-center">
            <BrandLogo height={32} />
          </Link>
          {cobrand ? <CoBrandBadge cobrand={cobrand} compact /> : null}
        </div>

        <div className="flex items-center space-x-2">
          {/* Below 400 px the header has no room for the theme switch next to the logo (it touched the logo at 360 px
              and left 5 px at 390 px). The user menu keeps the same light / dark / system selector, so nothing is lost. */}
          <div className="hidden min-[400px]:block">
            <ThemeToggle variant="button" locale={locale} />
          </div>
          <FeedbackWidget locale={locale} workspace={workspace} />
          <UserMenu
            locale={locale}
            userName={userName}
            userEmail={userEmail}
            userImage={userImage}
            roleName={roleName}
            canManageModules={canManageModules}
            canManageUsers={canManageUsers}
            canViewNgPlan={canViewNgPlan}
            hideApiKeys={hiddenNavKeys.includes('apiKeys')}
            workspaces={workspaces}
          />
        </div>
      </header>

      {/* Mobile Slide-Over Drawer Overlay */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          {/* Backdrop */}
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-xs transition-opacity"
            onClick={() => setMobileOpen(false)}
          />

          {/* Drawer Content */}
          <div className="relative w-4/5 max-w-xs bg-surface h-full flex flex-col z-10 shadow-2xl border-r border-border animate-in slide-in-from-left duration-200">
            {/* Drawer Header */}
            <div className="p-4 border-b border-border flex items-center justify-between">
              <Link href={`/${locale}`} onClick={() => setMobileOpen(false)}>
                <BrandLogo height={36} />
              </Link>
              <button
                onClick={() => setMobileOpen(false)}
                className="p-2 text-ink-2 hover:text-ink hover:bg-surface-hover rounded-lg transition"
                aria-label="Close Mobile Menu"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Nav Body */}
            <div className="flex-1 overflow-y-auto" onClick={() => setMobileOpen(false)}>
              <SidebarNav locale={locale} isPlatformAdmin={isPlatformAdmin} canManageModules={canManageModules} canManageUsers={canManageUsers} hiddenNavKeys={hiddenNavKeys} />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
