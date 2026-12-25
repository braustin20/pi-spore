import { useApi, type WebPage } from "@pi-spore/module-api";
import {
  Button,
  cn,
  Dialog,
  EmptyState,
  Page,
  PhoneHeaderSlot,
  SectionLabel,
  SporeLogo,
  ThemeMenu,
  Toaster,
  Tooltip,
  TooltipProvider,
  usePhone,
} from "@pi-spore/ui";
import { ChevronRight, MapPinOff, Menu, WifiOff, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { findPage, railActive, useHashPath } from "./router.js";
import { lockDocumentScroll } from "./scroll-lock.js";
import { followVisualViewport } from "./viewport-inset.js";

const HEALTH_EVERY_MS = 30_000;

function useServerHealth() {
  const api = useApi();
  const [ok, setOk] = useState<boolean | undefined>();
  useEffect(() => {
    let current = true;
    const check = () =>
      api.get("health").then(
        () => current && setOk(true),
        () => current && setOk(false),
      );
    void check();
    const timer = setInterval(check, HEALTH_EVERY_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [api]);
  return ok;
}

function ServerStatus({ ok }: { ok: boolean | undefined }) {
  const label =
    ok === undefined ? "Checking the server" : ok ? "Server connected" : "Server not reachable";
  return (
    <span
      role="status"
      title={label}
      className="flex items-center gap-1.5 px-2 text-xs text-muted max-md:gap-3 max-md:px-4 max-md:text-sm"
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-2 rounded-full",
          ok === undefined ? "bg-muted" : ok ? "bg-ok" : "bg-fail",
        )}
      />
      <span className="md:sr-only">{label}</span>
    </span>
  );
}

const noBadge = () => 0;
const alwaysVisible = () => true;
const noHref = () => undefined;

function useKeyboardInset(phone: boolean) {
  useEffect(() => (phone ? lockDocumentScroll(document) : undefined), [phone]);
  // iOS Safari does not shrink the layout or dvh for the on-screen keyboard, so the composer would sit under it.
  useEffect(() => (phone ? followVisualViewport(window) : undefined), [phone]);
}

function Badge({ count, inline = false }: { count: number; inline?: boolean }) {
  if (count <= 0) return null;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "rounded-full bg-accent px-1 text-center font-mono font-semibold text-on-accent",
        inline
          ? "min-w-5 text-xs leading-5"
          : "absolute -top-0.5 -right-0.5 min-w-4 text-[10px] leading-4",
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

function RailLink({
  page,
  path,
  drawer,
}: {
  page: WebPage;
  path: string;
  drawer?: HTMLElement | null;
}) {
  const Icon = page.rail?.icon;
  // The page list never changes after load, so each link always calls the same hooks.
  const count = (page.rail?.useBadge ?? noBadge)();
  const visible = (page.rail?.useVisible ?? alwaysVisible)();
  const href = (page.rail?.useHref ?? noHref)();
  if (drawer === null) return null;
  const active = railActive(page.path, path);
  const label = count > 0 ? `${page.title} (${count})` : page.title;
  const link = (
    <a
      href={href ?? `#${page.path}`}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      className={cn(
        "relative flex items-center rounded-lg hover:bg-raised",
        drawer
          ? "min-h-12 gap-3 px-3 font-medium text-fg no-underline"
          : "size-10 justify-center text-muted hover:text-fg",
        active && "bg-raised text-accent-strong hover:text-accent-strong",
        active &&
          !drawer &&
          "before:absolute before:inset-y-2 before:-left-2 before:w-0.5 before:rounded-full before:bg-accent",
      )}
    >
      {Icon && <Icon className={cn("size-5 shrink-0", drawer && !active && "text-muted")} />}
      {drawer && <span className="min-w-0 flex-1 truncate">{page.title}</span>}
      <Badge count={count} inline={!!drawer} />
      {drawer &&
        (active ? (
          <span className="text-xs font-semibold">Viewing</span>
        ) : (
          <ChevronRight className="size-4 shrink-0 text-muted" />
        ))}
    </a>
  );
  if (!drawer) return visible ? <Tooltip label={label}>{link}</Tooltip> : null;
  return createPortal(
    <div className="border-b border-line last:border-0 empty:hidden">
      {visible && <Dialog.Close asChild>{link}</Dialog.Close>}
    </div>,
    drawer,
  );
}

function railItems(pages: readonly WebPage[]): WebPage[] {
  return pages
    .filter((page) => page.rail)
    .sort((a, b) => (a.rail?.order ?? 0) - (b.rail?.order ?? 0));
}

function PhoneMenu({
  items,
  path,
  ok,
}: {
  items: readonly WebPage[];
  path: string;
  ok: boolean | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [drawer, setDrawer] = useState<HTMLElement | null>(null);
  const count = (items.find((page) => page.path === "/")?.rail?.useBadge ?? noBadge)();
  useEffect(() => {
    const close = () => setOpen(false);
    window.addEventListener("hashchange", close);
    return () => window.removeEventListener("hashchange", close);
  }, []);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative text-fg [&_svg]:size-6"
          aria-label={count > 0 ? `Menu, Home (${count})` : "Menu"}
        >
          <Menu />
          <Badge count={count} />
        </Button>
      </Dialog.Trigger>
      {/* Keep async resume destinations ready before the drawer opens. */}
      {items.map((page) => (
        <RailLink key={page.path} page={page} path={path} drawer={drawer} />
      ))}
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-bg/75" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-[var(--app-top,0px)] left-0 z-50 h-[var(--app-height,100dvh)] w-[84%] overflow-y-auto rounded-r-2xl border-r border-line bg-panel pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
          onPointerDownOutside={(event) => {
            // Radix sees the portaled links as outside its React tree.
            if (event.target instanceof Node && drawer?.contains(event.target))
              event.preventDefault();
          }}
        >
          <div className="flex h-14 items-center justify-between border-b border-line pr-2 pl-5">
            <Dialog.Title className="flex items-center gap-2 text-base font-semibold">
              <SporeLogo className="size-6 text-accent" />
              pi-spore<span className="sr-only"> menu</span>
            </Dialog.Title>
            <Dialog.Close asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Close menu"
                className="[&_svg]:size-5"
              >
                <X />
              </Button>
            </Dialog.Close>
          </div>
          <nav ref={setDrawer} aria-label="Main" className="p-2" />
          <div className="border-y border-line px-2 py-3">
            <SectionLabel className="mb-1 px-3">Appearance</SectionLabel>
            <ThemeMenu drawer />
          </div>
          <div className="p-4">
            <ServerStatus ok={ok} />
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function App({ pages }: { pages: readonly WebPage[] }) {
  const path = useHashPath();
  const found = findPage(pages, path);
  const items = railItems(pages);
  const phone = usePhone();
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const ok = useServerHealth();
  useKeyboardInset(phone);
  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-full flex-col">
        {phone ? (
          <div className="shrink-0 bg-panel pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
            {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: top-level app shell header has implicit banner role */}
            <header
              aria-label="pi-spore"
              className="flex h-14 items-center gap-2 border-b border-line px-2"
            >
              <PhoneMenu items={items} path={path} ok={ok} />
              <div ref={setSlot} className="min-w-0 flex-1">
                <div className="hidden truncate text-base font-semibold only:block">
                  {found?.page.title ?? "No page here"}
                </div>
              </div>
            </header>
            {ok === false && (
              <div
                role="status"
                className="flex min-h-8 items-center justify-center gap-2 border-b border-fail bg-raised px-2 text-sm font-medium text-fail"
              >
                <WifiOff className="size-4 shrink-0" />
                Server not reachable. Retrying…
              </div>
            )}
          </div>
        ) : (
          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: top-level app shell header has implicit banner role
          <header
            aria-label="pi-spore"
            className="flex h-11 shrink-0 items-center gap-3 border-b border-line bg-panel pr-2 pl-4"
          >
            <a href="#/" className="flex items-center gap-2 font-semibold text-fg no-underline">
              <SporeLogo className="size-5 text-accent" />
              pi-spore
            </a>
            <div className="flex-1" />
            <ThemeMenu />
            <ServerStatus ok={ok} />
          </header>
        )}
        <div className="flex min-h-0 flex-1">
          {!phone && (
            <nav
              aria-label="Main"
              className="flex w-14 shrink-0 flex-col items-center gap-1 border-r border-line bg-panel py-2"
            >
              {items.map((page) => (
                <RailLink key={page.path} page={page} path={path} />
              ))}
            </nav>
          )}
          <main className="min-w-0 flex-1">
            <PhoneHeaderSlot value={slot}>
              {found ? (
                <found.page.component params={found.params} />
              ) : (
                <Page>
                  <EmptyState icon={MapPinOff} title="No page here">
                    Nothing lives at <code>{path}</code>. Pick a page in the{" "}
                    {phone ? "menu" : "rail"}.
                  </EmptyState>
                </Page>
              )}
            </PhoneHeaderSlot>
          </main>
        </div>
      </div>
      <Toaster />
    </TooltipProvider>
  );
}
