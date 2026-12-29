import { ArrowUpRight, LogOut, ShieldCheck, Menu, MoreHorizontal, X } from "lucide-react";
import { createContext, useCallback, useContext, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { Avatar } from "../components/common";
import { cn } from "../lib/utils";
import { Button } from "../ui/button";
import { MentraMark } from "./brand";
import { isNavigationClick, PlainLink, type ShellIcon, type ShellLinkComponent, type ShellTarget } from "./link";
import { useDismiss } from "./use-dismiss";

/**
 * The reading column's content width: `max-w-5xl` (64rem) less the `md:px-8` padding on each side. Narrower windows
 * never reach it. A wide page reads it to keep its header where a reading-column page has its own.
 */
const READING_COLUMN = { "--app-shell-column": "60rem" } as CSSProperties;

/** A sidebar or account-menu item: an address (`href`) or an action (`onSelect`). */
export type NavItem = ShellTarget & {
  key: string;
  label: string;
  icon: ShellIcon;
};

/** A link to another site, under the sidebar's sections. It always opens in a new tab. */
export type ExternalNavItem = {
  key: string;
  label: string;
  icon: ShellIcon;
  href: string;
};

/** A labelled run of sidebar items. A group with no items renders nothing, label included. */
export type NavGroup = {
  key: string;
  label?: string;
  /** A small tag after the label saying who the group is for, such as "Admin" for a part only admins see. */
  badge?: string;
  items: readonly NavItem[];
};

const NAV_ITEM_CLASS =
  "text-foreground hover:bg-hover flex h-10 items-center gap-3 rounded-full px-4 text-[15px] font-semibold transition-colors";

const MENU_ITEM_CLASS =
  "hover:bg-hover flex h-10 w-full items-center gap-3 rounded-full px-3.5 text-left text-[15px] font-semibold";

/** What a `<button>` needs to sit in a list of links with the same look. */
const BUTTON_ITEM_CLASS = "w-full cursor-pointer text-left";

export type AppShellProps = {
  /** The site's name beside the Mentra mark: "Mentra Portal", "Developer Console". */
  brandTitle: string;
  /** Under the name, smaller: the platform ("MentraOS"). */
  brandSubtitle?: string;
  /**
   * The host's in-app link, for every `href` item (sections, account items). Defaults to a plain anchor.
   * Links to other sites (`links`) are always plain anchors that open a new tab.
   */
  linkComponent?: ShellLinkComponent;
  /** The top of the sidebar, under the brand: the workspace switcher. */
  switcher?: ReactNode;
  nav: readonly NavGroup[];
  /** Whether `item` is the page open now. It is marked `aria-current="page"` and drawn filled. */
  active?: (item: NavItem) => boolean;
  /** The sidebar navigation's name for assistive technology: "Workspace" for a workspace's sections, "Account" for the person's. */
  navLabel?: string;
  /** Links to other Mentra sites, above the account footer. Each opens in a new tab. */
  links?: readonly ExternalNavItem[];
  /** The person's own pages and actions, which the account menu offers above Sign out ("Billing"). */
  accountItems?: readonly NavItem[];
  /**
   * A strip across the very top of the frame, above the sidebar and the page, for something that holds on every
   * page while it shows (the portal's Organization Admin ribbon). The host draws it; the shell gives it the width.
   */
  banner?: ReactNode;
  /**
   * The page uses the window's whole width rather than the reading column (a wide editor). The column's width stays
   * available to it as `--app-shell-column`, so a header can keep to where the other pages draw theirs.
   */
  wide?: boolean;
  /** The page header. Without a title there is no header (a full-page message), only the mobile menu bar. */
  title?: ReactNode;
  /**
   * The page draws its own header, the shell's look, and puts the sidebar's menu button in it (`ShellMenuButton`), as
   * the shell's header holds it on a small screen: the shell draws neither its header nor the menu bar.
   */
  ownHeader?: boolean;
  description?: ReactNode;
  headerAction?: ReactNode;
  /** Tabs at the bottom of the header, the chosen one's line on its border (`HeaderTabs`), as Fleet's pages draw theirs. */
  headerTabs?: ReactNode;
  /** Account footer: the signed-in address, shown when the person has no name. */
  userEmail: string;
  /** The signed-in person's name from sign-in; the footer shows it in place of the address. */
  userName?: string | null;
  onSignOut?: () => void;
  signingOut?: boolean;
  children: ReactNode;
};

/**
 * Mentra's site frame, as the workspace portal draws it: a sidebar with the brand and the workspace
 * switcher on top, the current workspace's sections, links to other Mentra sites and the account at the
 * bottom, and a sticky page header over the content. On small screens the sidebar is a drawer behind the
 * menu button. It knows no router: `href` items render through `linkComponent`, `onSelect` items as
 * buttons, and the host says which item is `active`.
 */
export function AppShell({
  brandTitle,
  brandSubtitle,
  linkComponent: Link = PlainLink,
  switcher,
  nav,
  active,
  navLabel = "Workspace",
  links = [],
  accountItems = [],
  banner,
  wide = false,
  title,
  ownHeader = false,
  description,
  headerAction,
  headerTabs,
  userEmail,
  userName,
  onSignOut,
  signingOut,
  children,
}: AppShellProps) {
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const closeDrawer = (event: MouseEvent) => {
    if (isNavigationClick(event.target)) setMobileSidebarOpen(false);
  };
  const groups = nav.filter(group => group.items.length > 0);
  const openSidebar = useCallback(() => setMobileSidebarOpen(true), []);
  const menuButton = <MenuButton onOpen={openSidebar} />;

  return (
    <div className="bg-background text-foreground flex h-dvh flex-col overflow-hidden">
      {banner ? <div className="relative z-40 shrink-0">{banner}</div> : null}
      <div className="relative min-h-0 flex-1">
      {mobileSidebarOpen ? (
        <button
          type="button"
          // Above the banner too, so nothing behind the open drawer can be used.
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[4px] md:hidden"
          aria-label="Close sidebar"
          onClick={() => setMobileSidebarOpen(false)}
        />
      ) : null}

      <aside
        className={cn(
          "bg-background absolute inset-y-0 left-0 z-[60] flex w-[264px] flex-col border-r transition-transform duration-200 md:z-20 md:translate-x-0 md:shadow-none",
          mobileSidebarOpen ? "shadow-dialog translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="flex h-16 shrink-0 items-center justify-between gap-3 pr-3 pl-6">
          {/* The admin portal's header: the mark, the site's name and the platform under it. */}
          <div className="flex min-w-0 items-center gap-3">
            <MentraMark className="h-[22px] shrink-0" />
            <div className="min-w-0">
              <div className="font-display truncate text-[15px] leading-5 font-bold text-foreground">{brandTitle}</div>
              {brandSubtitle ? (
                <div className="truncate text-xs leading-4 text-muted-foreground">{brandSubtitle}</div>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground md:hidden"
            onClick={() => setMobileSidebarOpen(false)}
            aria-label="Close sidebar"
          >
            <X className="size-4" />
          </Button>
        </div>

        {switcher ? (
          <div className="shrink-0 px-3" onClick={closeDrawer}>
            {switcher}
          </div>
        ) : null}

        <nav aria-label={navLabel} className="mt-5 flex-1 space-y-6 overflow-y-auto px-3 pb-4" onClick={closeDrawer}>
          {groups.map(group => (
            <div key={group.key}>
              {group.label ? (
                <div className="text-muted-foreground flex items-center gap-2 px-4 pb-2 text-xs font-semibold">
                  {group.label}
                  {group.badge ? (
                    <span className="bg-surface inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-[10px] leading-4">
                      <ShieldCheck className="size-3" aria-hidden="true" />
                      {group.badge}
                    </span>
                  ) : null}
                </div>
              ) : null}
              <ul className="space-y-0.5">
                {group.items.map(item => (
                  <li key={item.key}>
                    <NavEntry item={item} active={active?.(item) ?? false} Link={Link} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>

        {links.length > 0 ? (
          <ul className="shrink-0 space-y-0.5 px-3 pb-3" onClick={closeDrawer}>
            {links.map(item => {
              const Icon = item.icon;
              return (
                <li key={item.key}>
                  <a href={item.href} target="_blank" rel="noreferrer" className={NAV_ITEM_CLASS}>
                    <Icon className="text-muted-foreground size-[18px]" />
                    {item.label}
                    <ArrowUpRight className="text-muted-foreground ml-auto size-4" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </li>
              );
            })}
          </ul>
        ) : null}

        <AccountFooter
          userEmail={userEmail}
          userName={userName}
          items={accountItems}
          linkComponent={Link}
          onNavigate={() => setMobileSidebarOpen(false)}
          onSignOut={onSignOut}
          signingOut={signingOut}
        />
      </aside>

      {/* The scroll bar's room is kept when nothing scrolls, so a page that grows past the window, or one taller than
          the last, doesn't move the column sideways. */}
      <div className="h-full overflow-y-auto overflow-x-hidden overscroll-contain [scrollbar-gutter:stable] md:pl-[264px]">
        {ownHeader ? null : title ? (
          <header className="bg-background/90 sticky top-0 z-10 border-b backdrop-blur">
            <div className={cn("mx-auto px-4 sm:px-5 md:px-8", wide ? "max-w-none" : "max-w-5xl")}>
              <div className="flex min-h-[68px] flex-wrap items-center justify-between gap-3 py-3 md:min-h-[84px] md:flex-nowrap md:py-4">
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  {menuButton}
                  <div className="min-w-0">
                    <h1 className="truncate text-xl leading-tight font-semibold md:text-2xl">{title}</h1>
                    {description ? <p className="text-muted-foreground mt-1 truncate text-sm">{description}</p> : null}
                  </div>
                </div>
                {headerAction ? <div className="shrink-0">{headerAction}</div> : null}
              </div>
              {/* Up into the row's bottom padding, as Fleet's header has its tabs. */}
              {headerTabs ? <div className="-mt-2 md:-mt-3">{headerTabs}</div> : null}
            </div>
          </header>
        ) : (
          <div className="px-4 pt-3 md:hidden">{menuButton}</div>
        )}

        <main className={cn("mx-auto px-4 py-6 sm:px-5 md:px-8 md:py-8", wide ? "max-w-none" : "max-w-5xl")} style={READING_COLUMN}>
          <OpenSidebar.Provider value={openSidebar}>{children}</OpenSidebar.Provider>
        </main>
      </div>
      </div>
    </div>
  );
}

/** One of `HeaderTabs`: its label, and a count after it in plain muted figures ("Members 12"). */
export type HeaderTab<K extends string> = { key: K; label: string; count?: number };

/**
 * A page's tabs in its header (`AppShell`'s `headerTabs`): underlined, the chosen one's line on the header's border.
 * They switch what the page shows, so they are `tab`s; Fleet's pages draw the same tabs as links.
 */
export function HeaderTabs<K extends string>({
  label,
  items,
  value,
  onChange,
}: {
  /** The tab list's name for assistive technology. */
  label: string;
  items: readonly HeaderTab<K>[];
  value: K;
  onChange: (key: K) => void;
}) {
  return (
    <div role="tablist" aria-label={label} className="flex min-w-0 items-end gap-6">
      {items.map(item => {
        const selected = item.key === value;
        return (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(item.key)}
            className={cn(
              "-mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-2 pt-2 pb-2.5 text-sm font-semibold whitespace-nowrap",
              selected ? "text-foreground border-foreground" : "text-muted-foreground hover:text-foreground border-transparent",
            )}
          >
            {item.label}
            {item.count === undefined ? null : <span className="text-muted-foreground font-normal">{item.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Opens the small screen's sidebar drawer, for the menu button wherever it is drawn. */
const OpenSidebar = createContext<(() => void) | null>(null);

function MenuButton({ onOpen }: { onOpen: () => void }) {
  return (
    <Button variant="ghost" size="icon" className="-ml-2 md:hidden" onClick={onOpen} aria-label="Open sidebar">
      <Menu className="size-5" />
    </Button>
  );
}

/**
 * The sidebar's menu button, shown on a small screen, for a page that draws its own header (`ownHeader`): it goes
 * where the shell's header has it, before the title. Nothing outside an `AppShell`.
 */
export function ShellMenuButton() {
  const open = useContext(OpenSidebar);
  return open ? <MenuButton onOpen={open} /> : null;
}

/** One sidebar section: a link through the host's `Link`, or a button that runs `onSelect`. */
function NavEntry({ item, active, Link }: { item: NavItem; active: boolean; Link: ShellLinkComponent }) {
  const Icon = item.icon;
  const content = (
    <>
      <Icon className={cn("size-[18px]", active ? "text-primary-foreground" : "text-muted-foreground")} />
      {item.label}
    </>
  );
  const className = cn(NAV_ITEM_CLASS, active && "bg-primary text-primary-foreground hover:bg-primary");
  if (item.href !== undefined) {
    return (
      <Link href={item.href} aria-current={active ? "page" : undefined} className={className}>
        {content}
      </Link>
    );
  }
  return (
    <button
      type="button"
      data-navigates=""
      aria-current={active ? "page" : undefined}
      className={cn(className, BUTTON_ITEM_CLASS)}
      onClick={item.onSelect}
    >
      {content}
    </button>
  );
}

/**
 * The account at the bottom of the sidebar: who is signed in, and a menu with the person's own pages and
 * actions (`items`, such as Billing) above Sign out. `defaultOpen` opens the menu, for a render with no clicks.
 */
export function AccountFooter({
  userEmail,
  userName,
  items = [],
  linkComponent: Link = PlainLink,
  onNavigate,
  onSignOut,
  signingOut,
  defaultOpen = false,
}: {
  userEmail: string;
  /** The person's name: shown in place of the address (which stays as the tooltip). */
  userName?: string | null;
  items?: readonly NavItem[];
  /** The host's in-app link, for `href` items. Defaults to a plain anchor. */
  linkComponent?: ShellLinkComponent;
  /** An item was chosen: the shell closes its mobile drawer. */
  onNavigate?: () => void;
  onSignOut?: () => void;
  signingOut?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);

  return (
    <div ref={ref} className="relative shrink-0 border-t px-4 py-1.5">
      {open ? (
        <div className="rounded-menu bg-popover shadow-menu absolute right-3 bottom-[66px] left-3 z-40 overflow-hidden border p-1.5">
          {items.map(item => {
            const Icon = item.icon;
            if (item.href !== undefined) {
              return (
                <Link
                  key={item.key}
                  href={item.href}
                  className={MENU_ITEM_CLASS}
                  onClick={() => {
                    close();
                    onNavigate?.();
                  }}
                >
                  <Icon className="size-4" />
                  {item.label}
                </Link>
              );
            }
            const onSelect = item.onSelect;
            return (
              <button
                key={item.key}
                type="button"
                className={cn(MENU_ITEM_CLASS, "cursor-pointer")}
                onClick={() => {
                  close();
                  onNavigate?.();
                  onSelect();
                }}
              >
                <Icon className="size-4" />
                {item.label}
              </button>
            );
          })}
          <button
            type="button"
            className={cn(MENU_ITEM_CLASS, "disabled:opacity-45")}
            disabled={signingOut}
            onClick={() => onSignOut?.()}
          >
            <LogOut className="size-4" />
            {signingOut ? "Signing out..." : "Sign out"}
          </button>
        </div>
      ) : null}
      {/* The whole row opens the menu: who is signed in, and the "…" that says it is a menu. */}
      <button
        type="button"
        className="hover:bg-hover -mx-2 flex w-[calc(100%+1rem)] cursor-pointer items-center gap-3 rounded-[12px] px-2 py-1.5 text-left"
        aria-label="Open account menu"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <Avatar label={userName?.trim() || userEmail} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold" title={userName?.trim() ? userEmail : undefined}>
            {userName?.trim() || userEmail}
          </div>
          <div className="text-muted-foreground truncate text-xs">Account</div>
        </div>
        <span className="text-muted-foreground flex size-9 shrink-0 items-center justify-center">
          <MoreHorizontal className="size-4" />
        </span>
      </button>
    </div>
  );
}
