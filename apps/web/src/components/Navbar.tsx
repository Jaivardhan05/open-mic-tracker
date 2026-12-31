"use client";
import { useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';

import BrandMark from './BrandMark';
import CtaButton from './CtaButton';
import { useLoginPrompt } from './LoginPrompt';
import { loginPath } from '../lib/returnTo';
import { useAuth } from '../context/AuthContext';
import { getDisplayFirstName } from '../lib/formatName';
import { IconHome, IconVenues, IconInfo, IconMail, IconClose, IconLogout, IconUser, IconPayments } from './icons/NavIcons';
import { useBillingStatus } from '../hooks/useBillingStatus';

const links = [
  { label: 'Home', href: '/home', icon: IconHome },
  { label: 'Venues', href: '/venues', icon: IconVenues },
  { label: 'About', href: '/support', icon: IconInfo },
  { label: 'Contact', href: '/support#contact', icon: IconMail },
];

// Placed after Venues. Admins get the same label, pointing at the admin page.
const paymentsLink = { label: 'Payments', href: '/payments', icon: IconPayments };
const adminPaymentsLink = { ...paymentsLink, href: '/admin/payments' };

const profileSubLinks = [
  { label: 'My Profile', href: '/profile' },
  { label: 'Edit Profile', href: '/profile/edit' },
];

// Admin-only entry point. Display only: /admin is independently guarded
// server-side (see app/admin/layout.tsx and the /api/admin prefix guard).
const adminSubLink = { label: 'Venue Management', href: '/admin/venues' };

export default function Navbar() {
  const [isOpen, setIsOpen] = useState(false);
  const { user, isLoading, logout } = useAuth();
  const askToLogIn = useLoginPrompt();
  const visitor = !isLoading && !user;
  const router = useRouter();
  const pathname = usePathname();
  const isAdmin = user?.role === 'admin';
  const onAdminRoute = pathname === '/admin' || pathname.startsWith('/admin/');
  // /admin/payments has its own link, so it does not also light up Admin or Profile.
  const onAdminOtherRoute = onAdminRoute && !pathname.startsWith(adminPaymentsLink.href);
  const onProfileRoute = pathname === '/profile' || pathname.startsWith('/profile/') || (isAdmin && onAdminOtherRoute);
  const [profileOpen, setProfileOpen] = useState(onProfileRoute);
  const visibleProfileSubLinks = isAdmin ? [...profileSubLinks, adminSubLink] : profileSubLinks;

  function handleContactClick(e: React.MouseEvent<HTMLAnchorElement>) {
    if (pathname === '/support') {
      e.preventDefault();
      document.getElementById('contact')?.scrollIntoView({ behavior: 'smooth' });
    }
  }

  const hasPayments = user?.role === 'comedian' || user?.role === 'venue_producer';
  const { dot: paymentsDot } = useBillingStatus(user?.role, pathname);
  // A visitor sees Payments too; pressing it asks them to log in.
  const roleLink = isAdmin ? adminPaymentsLink : hasPayments || visitor ? paymentsLink : null;
  const visibleLinks = roleLink ? [links[0]!, links[1]!, roleLink, ...links.slice(2)] : links;

  /** True when a visitor pressed something that needs an account, and was asked to log in. */
  function stoppedVisitor(e: React.MouseEvent, href: string): boolean {
    if (!visitor || (href !== '/home' && href !== '/payments')) return false;
    e.preventDefault();
    setIsOpen(false);
    askToLogIn(href);
    return true;
  }

  function isActive(link: (typeof links)[number]) {
    if (link.label === 'Contact') return false;
    return pathname === link.href.split('#')[0];
  }

  return (
    <>
      <nav
        className="navbar-glass fixed top-0 left-0 right-0 z-[60] h-14 flex items-center justify-between px-4 md:px-6 backdrop-blur-[40px] backdrop-saturate-[120%]"
      >
        <BrandMark variant="nav" />

        <div className="hidden md:flex items-center gap-8">
          {visibleLinks.map((link) => {
            const active = isActive(link);
            return (
              <a
                key={link.label}
                href={link.href}
                onClick={(e) => {
                  if (stoppedVisitor(e, link.href)) return;
                  if (link.label === 'Contact') handleContactClick(e);
                }}
                className={`text-sm motion-safe:transition-all motion-safe:duration-100 relative after:absolute after:bottom-[-2px] after:left-0 after:h-px after:bg-[#38bdf8] motion-safe:after:transition-all motion-safe:after:duration-150 hover:after:w-full ${
                  active ? 'text-white after:w-full' : 'text-zinc-400 hover:text-white after:w-0'
                }`}
              >
                <span className="relative">
                  {link.label}
                  {link.label === 'Payments' && paymentsDot ? (
                    <span aria-label="Needs your attention" className="absolute -right-2.5 -top-1 h-2 w-2 rounded-full bg-[#f59e0b]" />
                  ) : null}
                </span>
              </a>
            );
          })}
          {isAdmin && (
            <a
              href={adminSubLink.href}
              className={`text-sm motion-safe:transition-all motion-safe:duration-100 relative after:absolute after:bottom-[-2px] after:left-0 after:h-px after:bg-[#38bdf8] motion-safe:after:transition-all motion-safe:after:duration-150 hover:after:w-full ${
                onAdminOtherRoute ? 'text-white after:w-full' : 'text-zinc-400 hover:text-white after:w-0'
              }`}
            >
              Admin
            </a>
          )}
          {visitor && (
            <CtaButton type="button" onClick={() => router.push(loginPath())}>
              Log In
            </CtaButton>
          )}
          {user && (
            <div
              onClick={() => router.push('/profile')}
              className="hidden md:flex items-center gap-3 cursor-pointer group select-none"
            >
              <div className="w-9 h-9 rounded-full bg-[#38bdf8]/20 flex items-center justify-center text-white text-sm font-bold ring-2 ring-[#38bdf8]/55 ring-offset-2 ring-offset-black shadow-[0_0_10px_1px_rgba(56,189,248,0.25)] motion-safe:transition-all motion-safe:duration-75 motion-safe:ease-out motion-safe:group-active:scale-[0.97]">
                {user.name.charAt(0).toUpperCase()}
              </div>
              <span className="brand-delhi text-base motion-safe:transition-colors motion-safe:duration-150 group-hover:text-[#7dd3fc]">
                {getDisplayFirstName(user.name)}
              </span>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => setIsOpen(true)}
          className="md:hidden flex flex-col justify-center items-center gap-1.5 w-10 h-10 rounded-md active:bg-white/10 motion-safe:transition-all motion-safe:duration-75 motion-safe:active:scale-[0.97] z-[60]"
          aria-label="Open menu"
        >
          <span className="block w-6 h-0.5 bg-zinc-200 rounded-full" />
          <span className="block w-6 h-0.5 bg-zinc-200 rounded-full" />
          <span className="block w-6 h-0.5 bg-zinc-200 rounded-full" />
        </button>
      </nav>

      <div
        className={`mobile-menu-root md:hidden fixed inset-0 z-[70] flex justify-end ${
          isOpen ? '' : 'pointer-events-none'
        }`}
        aria-hidden={!isOpen}
      >
        <div
          className={`absolute inset-0 bg-black/40 backdrop-blur-sm motion-safe:transition-opacity motion-safe:duration-200 ${
            isOpen ? 'opacity-100' : 'opacity-0'
          }`}
          onClick={() => setIsOpen(false)}
          aria-hidden="true"
        />

        <div
          className={`mobile-menu-glass relative w-[75%] max-w-sm h-full border-l border-white/10 flex flex-col p-6 pt-safe pb-safe shadow-2xl z-10 backdrop-blur-[40px] backdrop-saturate-[120%] motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out ${
            isOpen ? 'translate-x-0' : 'translate-x-full'
          }`}
        >
          <button
            type="button"
            onClick={() => setIsOpen(false)}
            className="absolute top-3 right-3 w-11 h-11 flex items-center justify-center text-zinc-400 hover:text-white text-xl font-light rounded-xl bg-zinc-800/40 border border-zinc-700/30 active:bg-zinc-700/50 motion-safe:transition-all motion-safe:duration-75 motion-safe:active:scale-[0.97]"
            aria-label="Close menu"
          >
            <IconClose className="h-[18px] w-[18px]" />
          </button>

          <div style={{ paddingTop: 'max(1.25rem, env(safe-area-inset-top))' }}>
            <BrandMark variant="nav" className="mb-8" />
          </div>

          <div className="w-full h-px bg-zinc-700/40 mb-6" />

          {visibleLinks.map((link) => {
            const active = isActive(link);
            const Icon = link.icon;
            return (
              <a
                key={link.label}
                href={link.href}
                onClick={(e) => {
                  if (stoppedVisitor(e, link.href)) return;
                  if (link.label === 'Contact') handleContactClick(e);
                  setIsOpen(false);
                }}
                className={`flex items-center gap-3 py-4 px-2 text-base font-medium border-b border-zinc-700/20 motion-safe:transition-all motion-safe:duration-75 group ${
                  active ? 'text-[#38bdf8]' : 'text-zinc-300 hover:text-white active:text-[#38bdf8]'
                }`}
              >
                <Icon
                  className={`h-4 w-4 shrink-0 ${
                    active ? 'text-[#38bdf8]' : 'text-zinc-500 group-hover:text-zinc-300'
                  }`}
                />
                <span className="flex-1">{link.label}</span>
                {link.label === 'Payments' && paymentsDot ? (
                  <span aria-label="Needs your attention" className="h-2 w-2 rounded-full bg-[#f59e0b]" />
                ) : null}
              </a>
            );
          })}

          {user && (
            <>
              <button
                type="button"
                onClick={() => setProfileOpen((v) => !v)}
                aria-expanded={profileOpen}
                aria-controls="mobile-profile-group"
                className={`flex w-full items-center gap-3 py-4 px-2 text-left text-base font-medium border-b border-zinc-700/20 motion-safe:transition-all motion-safe:duration-75 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38bdf8]/70 focus-visible:ring-inset ${
                  onProfileRoute ? 'text-[#38bdf8]' : 'text-zinc-300 hover:text-white active:text-[#38bdf8]'
                }`}
              >
                <IconUser
                  className={`h-4 w-4 shrink-0 ${
                    onProfileRoute ? 'text-[#38bdf8]' : 'text-zinc-500 group-hover:text-zinc-300'
                  }`}
                />
                <span className="flex-1">Profile</span>
              </button>

              <div
                id="mobile-profile-group"
                className={`grid motion-safe:transition-[grid-template-rows] motion-safe:duration-150 motion-safe:ease-out ${
                  profileOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                }`}
                aria-hidden={!profileOpen}
                inert={!profileOpen}
              >
                <div className="overflow-hidden min-h-0">
                  <div className="ml-4 border-l border-zinc-700/40">
                    {visibleProfileSubLinks.map((sub) => {
                      const subActive = pathname === sub.href;
                      return (
                        <a
                          key={sub.href}
                          href={sub.href}
                          onClick={() => setIsOpen(false)}
                          aria-current={subActive ? 'page' : undefined}
                          className={`flex items-center min-h-11 pl-5 pr-2 -ml-px border-l text-sm font-normal border-b-0 motion-safe:transition-all motion-safe:duration-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38bdf8]/70 focus-visible:ring-inset ${
                            subActive
                              ? 'text-[#38bdf8] border-[#38bdf8]'
                              : 'text-zinc-400 border-transparent hover:text-white active:text-[#38bdf8]'
                          }`}
                        >
                          {sub.label}
                        </a>
                      );
                    })}
                  </div>
                  <div className="border-b border-zinc-700/20" />
                </div>
              </div>
            </>
          )}

          <button
            onClick={async () => {
              setIsOpen(false);
              if (visitor) {
                router.push(loginPath());
                return;
              }
              await logout();
              router.push('/auth');
            }}
            className={`flex items-center gap-3 w-full text-left py-4 text-lg font-medium transition-colors duration-150 border-t border-zinc-700/50 mt-4 ${
              visitor ? 'text-[#38bdf8] active:text-[#7dd3fc]' : 'text-red-400 active:text-red-300'
            }`}
          >
            <IconLogout className="h-4 w-4 shrink-0" />
            {visitor ? 'Log In' : 'Log Out'}
          </button>

          <div className="mt-auto pt-6 border-t border-zinc-700/30">
            <p className="text-xs text-zinc-600 leading-relaxed">
              Find your next open mic spot
              in Delhi.
            </p>
          </div>
        </div>
      </div>
    </>
  );
}
