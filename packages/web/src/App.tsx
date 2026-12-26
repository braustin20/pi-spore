import { useApi } from "@pi-spore/module-api";
import {
  Button,
  clampWidth,
  closePane,
  cn,
  Dialog,
  EmptyState,
  Page,
  PhoneHeaderSlot,
  ResizeHandle,
  SidebarWidth,
  SporeLogo,
  ThemeMenu,
  Toaster,
  TooltipProvider,
  usePane,
  usePhone,
  useStoredFlag,
  useStoredWidth,
  useWindowWidth,
} from "@pi-spore/ui";
import { Ellipsis, MapPinOff, Menu, PanelLeft, Search, WifiOff, X } from "lucide-react";
import {
  createContext,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ShellPage, SidebarContent } from "../../module-api/src/shell.js";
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
      className="flex items-center gap-3 px-2 text-sm text-muted max-md:p-4"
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
const RailHrefs = createContext<Record<string, string | undefined>>({});

// Keep async destinations ready even when neither the drawer nor search is mounted.
function RailHref({
  path,
  useHref,
  children,
}: {
  path: string;
  useHref: () => string | undefined;
  children: ReactNode;
}) {
  const hrefs = useContext(RailHrefs);
  const href = useHref();
  return <RailHrefs value={{ ...hrefs, [path]: href }}>{children}</RailHrefs>;
}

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
        "rounded-md bg-accent/30 px-1 text-center text-[11px] text-fg",
        inline
          ? "ml-auto min-w-5 leading-5"
          : "absolute top-0 right-0 min-w-4 bg-accent text-on-accent leading-4",
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

const navRow =
  "flex min-h-9 w-full items-center gap-3 rounded-lg px-3 text-[13px] text-fg no-underline hover:bg-raised max-md:min-h-10 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted";

function RailLink({ page, path, query }: { page: ShellPage; path: string; query?: string }) {
  const Icon = page.rail?.icon;
  // Page registrations are fixed at startup, so these hooks never change for a link.
  const count = (page.rail?.useBadge ?? noBadge)();
  const visible = (page.rail?.useVisible ?? alwaysVisible)();
  const href = useContext(RailHrefs)[page.path];
  const title = page.sidebar ? "Resume Agents" : page.title;
  if (!visible || (query && !title.toLowerCase().includes(query))) return null;
  const active =
    page.path === "/workspaces"
      ? path === page.path ||
        path.startsWith("/workspaces/in/") ||
        path.startsWith("/workspaces/new")
      : railActive(page.path, path) && !page.sidebar;
  return (
    <a
      href={href ?? `#${page.path}`}
      aria-label={count > 0 ? `${title} (${count})` : title}
      aria-current={active ? "page" : undefined}
      className={cn(navRow, active && "bg-accent-strong/12 [&_svg]:text-accent-strong")}
    >
      {Icon && <Icon />}
      {title}
      <Badge count={count} inline />
    </a>
  );
}

function SearchResults({
  items,
  path,
  sidebar,
}: {
  items: ShellPage[];
  path: string;
  sidebar: SidebarContent | undefined;
}) {
  const [text, setText] = useState("");
  const returnTo = useRef<HTMLElement | null>(null);
  const query = text.trim().toLowerCase();
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const links = [...event.currentTarget.querySelectorAll("a")];
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) links[0]?.click();
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const index = event.target instanceof HTMLAnchorElement ? links.indexOf(event.target) : -1;
    if (index === 0 && event.key === "ArrowUp") event.currentTarget.querySelector("input")?.focus();
    else
      links
        .at(
          index < 0 && event.key === "ArrowUp" ? -1 : index + (event.key === "ArrowDown" ? 1 : -1),
        )
        ?.focus();
  };
  return (
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-bg/75" />
      <Dialog.Content
        aria-describedby={undefined}
        onKeyDown={navigate}
        onOpenAutoFocus={() => {
          returnTo.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnTo.current?.focus({ preventScroll: true });
        }}
        className="fixed inset-x-3 top-[calc(var(--app-top,0px)+env(safe-area-inset-top)+1rem)] z-50 mx-auto flex max-h-[calc(var(--app-height,100dvh)-env(safe-area-inset-top)-env(safe-area-inset-bottom)-2rem)] max-w-lg flex-col rounded-xl border bg-panel p-3 md:top-[12vh] md:max-h-[70vh]"
      >
        <Dialog.Title className="sr-only">Search destinations</Dialog.Title>
        <div className="flex items-center gap-2 border-b pb-2">
          <Search className="size-4 text-muted" />
          <input
            type="search"
            aria-label="Search destinations"
            placeholder="Search destinations"
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="min-w-0 flex-1 rounded p-2"
          />
          <Dialog.Close asChild>
            <Button variant="ghost" size="icon" aria-label="Close search">
              <X />
            </Button>
          </Dialog.Close>
        </div>
        <div className="overflow-y-auto p-1">
          {items.map((page) => (
            <RailLink key={page.path} page={page} path={path} query={query} />
          ))}
          {sidebar?.destinations
            .filter(({ label }) => label.toLowerCase().includes(query))
            .map(({ label, href }) => (
              <a
                key={`${href}:${label}`}
                href={href}
                className={cn(navRow, "[overflow-wrap:anywhere]")}
              >
                {label}
              </a>
            ))}
          <p className="hidden p-3 text-muted only:block">No destinations found.</p>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}

export function App({ pages }: { pages: readonly ShellPage[] }) {
  const Sidebar = pages.find((page) => page.sidebar)?.sidebar;
  let shell = Sidebar ? (
    <Sidebar>{(sidebar) => <Shell pages={pages} sidebar={sidebar} />}</Sidebar>
  ) : (
    <Shell pages={pages} />
  );
  for (const { path, rail } of pages) {
    if (rail?.useHref) {
      shell = (
        <RailHref key={path} path={path} useHref={rail.useHref}>
          {shell}
        </RailHref>
      );
    }
  }
  return (
    <TooltipProvider delayDuration={300}>
      {shell}
      <Toaster />
    </TooltipProvider>
  );
}

function Shell({ pages, sidebar }: { pages: readonly ShellPage[]; sidebar?: SidebarContent }) {
  const path = useHashPath();
  const pane = usePane();
  const found = useMemo(() => {
    const match = findPage(pages, path);
    return (
      match && { title: match.page.title, content: <match.page.component params={match.params} /> }
    );
  }, [pages, path]);
  const items = pages
    .filter((page) => page.rail)
    .sort((a, b) => (a.rail?.order ?? 0) - (b.rail?.order ?? 0));
  const phone = usePhone();
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [more, setMore] = useState(false);
  const [search, setSearch] = useState(false);
  const [expanded, setExpanded] = useStoredFlag("pi-spore.workspaces.list", true);
  const [width, setWidth] = useStoredWidth("pi-spore.workspaces.list-width", 274);
  const max = Math.max(200, Math.min(480, useWindowWidth() - 640));
  const size = clampWidth(width, 200, max);
  const scroll = useRef(0);
  const toggle = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const ok = useServerHealth();
  const count = (items.find((page) => page.path === "/")?.rail?.useBadge ?? noBadge)();
  useKeyboardInset(phone);
  const linked =
    phone &&
    pane === "list" &&
    (path.startsWith("/workspaces") || path.startsWith("/project-agents/external/"));
  const close = () => {
    if (linked) closePane();
    setDrawer(false);
  };
  useEffect(() => {
    const change = () => {
      setDrawer(false);
      setSearch(false);
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "k" &&
        !event.defaultPrevented
      ) {
        event.preventDefault();
        setSearch(true);
      }
    };
    window.addEventListener("hashchange", change);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("hashchange", change);
      window.removeEventListener("keydown", key);
    };
  }, []);
  const follow = (event: MouseEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
      return;
    const link = event.target instanceof Element && event.target.closest("a");
    if (!link) return;
    if (linked) {
      event.preventDefault();
      window.location.replace(link.href);
    }
    setDrawer(false);
    setSearch(false);
  };
  const footer = items.filter((page) => ["/usage", "/settings"].includes(page.path));
  const extra = items.filter((page) => page.path === "/runs" || page.sidebar);
  const primary = items.filter((page) => !footer.includes(page) && !extra.includes(page));
  const links = (pages: ShellPage[]) =>
    pages.map((page) => <RailLink key={page.path} page={page} path={path} />);
  const toggleSidebar = () => {
    if (phone) close();
    else {
      setExpanded(!expanded);
      requestAnimationFrame(() => (expanded ? trigger : toggle).current?.focus());
    }
  };
  const navigation = (
    <nav
      aria-label="Main"
      onClickCapture={follow}
      className="flex h-full flex-col bg-panel max-md:h-auto max-md:min-h-full md:max-h-[100dvh] md:overflow-y-auto"
    >
      <header className="flex h-16 shrink-0 items-center justify-between pr-3 pl-5">
        <a
          href="#/"
          className="flex items-center gap-2 text-[17px] font-semibold tracking-tight text-fg no-underline"
        >
          <SporeLogo className="size-6 text-accent" />
          pi-spore
        </a>
        <Button
          ref={toggle}
          variant="ghost"
          size="icon"
          aria-label={phone ? "Close menu" : "Collapse sidebar"}
          title={phone ? "Close menu" : "Collapse sidebar"}
          onClick={toggleSidebar}
        >
          <PanelLeft />
        </Button>
      </header>
      <div className="shrink-0 border-b px-3 pb-3 max-md:pb-1">
        {links(primary)}
        <button type="button" className={navRow} onClick={() => setSearch(true)}>
          <Search />
          Search
          <kbd className="ml-auto rounded border px-1 text-[10px] text-muted max-md:hidden">
            Ctrl K
          </kbd>
        </button>
      </div>
      <aside aria-label="Workspaces" className="flex flex-col md:min-h-28 md:flex-1">
        <div className="overflow-y-auto md:flex-1">{sidebar?.projects}</div>
      </aside>
      <div className="shrink-0 px-3 pb-3">
        {sidebar?.external}
        {links(footer)}
        {extra.length > 0 && (
          <>
            <button
              type="button"
              aria-expanded={more}
              className={cn(navRow, path === "/runs" && !more && "bg-accent-strong/12")}
              onClick={() => setMore(!more)}
            >
              <Ellipsis />
              More
            </button>
            <div hidden={!more}>{links(extra)}</div>
          </>
        )}
        {phone && (
          <>
            <ThemeMenu drawer />
            <ServerStatus ok={ok} />
          </>
        )}
      </div>
    </nav>
  );
  const title = sidebar?.title ?? found?.title ?? "No page here";
  const tools = (
    <>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Search destinations"
        title="Search destinations"
        onClick={() => setSearch(true)}
      >
        <Search />
      </Button>
      <ThemeMenu />
    </>
  );
  return (
    <div className="flex h-full">
      {!phone && (
        <div hidden={!expanded} style={{ width: size }} className="relative shrink-0 border-r">
          {navigation}
          <ResizeHandle
            label="Resize sidebar"
            width={size}
            min={200}
            max={max}
            grow={1}
            onChange={setWidth}
            onReset={() => setWidth(274)}
          />
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: top-level app shell header has implicit banner role */}
        <header
          aria-label="pi-spore"
          className="shrink-0 border-b pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]"
        >
          <div className="flex h-[55px] items-center gap-1 px-1 md:h-[54px] md:gap-2 md:px-5">
            {phone ? (
              <Dialog.Root
                open={drawer || linked}
                onOpenChange={(open) => (open ? setDrawer(true) : close())}
              >
                <Dialog.Trigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="relative text-fg"
                    aria-label={count > 0 ? `Menu, Home (${count})` : "Menu"}
                  >
                    <Menu />
                    <Badge count={count} />
                  </Button>
                </Dialog.Trigger>
                <Dialog.Portal>
                  <Dialog.Overlay className="fixed inset-0 z-50 bg-bg/70" />
                  <Dialog.Content
                    aria-describedby={undefined}
                    className="fixed top-[var(--app-top,0px)] left-0 z-50 h-[var(--app-height,100dvh)] w-[min(90vw,334px)] overflow-y-auto border-r bg-panel pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]"
                    onOpenAutoFocus={(event) => {
                      event.preventDefault();
                      toggle.current?.focus({ preventScroll: true });
                      if (event.target instanceof HTMLElement)
                        event.target.scrollTop = scroll.current;
                    }}
                    onScroll={(event) => {
                      scroll.current = event.currentTarget.scrollTop;
                    }}
                  >
                    <Dialog.Title className="sr-only">pi-spore menu</Dialog.Title>
                    {navigation}
                  </Dialog.Content>
                </Dialog.Portal>
              </Dialog.Root>
            ) : (
              !expanded && (
                <Button
                  ref={trigger}
                  variant="ghost"
                  size="icon"
                  aria-label="Expand sidebar"
                  title="Expand sidebar"
                  onClick={toggleSidebar}
                >
                  <PanelLeft />
                </Button>
              )
            )}
            <div ref={setSlot} className="@container min-w-0 flex-1">
              <div className="hidden items-center gap-2 only:flex">
                {phone && path === "/" && found ? (
                  <span className="flex min-w-0 flex-1 items-center gap-2 text-[17px] font-semibold tracking-tight">
                    <SporeLogo className="size-6 text-accent" />
                    pi-spore
                  </span>
                ) : (
                  <span className="min-w-0 flex-1 truncate font-semibold">{title}</span>
                )}
                {phone && tools}
              </div>
            </div>
            {!phone && tools}
            {!phone && <ServerStatus ok={ok} />}
          </div>
          {phone && ok === false && (
            <div
              role="status"
              className="flex min-h-8 items-center justify-center gap-2 border-t border-fail bg-raised px-2 text-sm font-medium text-fail"
            >
              <WifiOff className="size-4 shrink-0" />
              Server not reachable. Retrying…
            </div>
          )}
        </header>
        <main className="min-h-0 flex-1">
          <SidebarWidth value={expanded && !phone ? size : "closed"}>
            <PhoneHeaderSlot value={slot}>
              {found?.content ?? (
                <Page>
                  <EmptyState icon={MapPinOff} title="No page here">
                    Nothing lives at <code>{path}</code>. Pick a page in the{" "}
                    {phone ? "menu" : "sidebar"}.
                  </EmptyState>
                </Page>
              )}
            </PhoneHeaderSlot>
          </SidebarWidth>
        </main>
      </div>
      <Dialog.Root open={search} onOpenChange={setSearch}>
        <div onClickCapture={follow}>
          {search && <SearchResults items={items} path={path} sidebar={sidebar} />}
        </div>
      </Dialog.Root>
    </div>
  );
}
