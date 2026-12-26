# Visual design direction

- Date: 2026-11-06
- Status: built in the styling slice (ADR 0029). Sections marked "later" describe screens that come with their
  modules.
- pi-spore uses its own name and default palette. It uses no other product's logos, images, fonts, or branding.
  Built-in themes may use open palettes from other projects, with credit ([ADR 0171](decisions/0171-built-in-themes-from-open-palettes.md)).

## Feel

Dark, calm, and dense, in the style of current agent workbenches. A near-black background, charcoal panels
separated by thin borders, and a violet accent for primary actions and selections. Information is packed into small chips and one-line status rows, not large cards.

## Themes

Colors are swappable. The look of the components (shapes, spacing, type, layout) stays fixed; the palette changes.

- Components use only role tokens: `--bg`, `--panel`, `--raised`, `--line`, `--text`, `--text-muted`,
  `--accent`, `--accent-strong`, `--on-accent`, `--ok`, `--fail`, `--warn`, `--run`, `--diff-add`, `--diff-del`.
  No component uses a raw color.
- A theme is one set of values for those tokens, as a `[data-theme="<id>"]` block of CSS variables in
  `packages/ui/src/themes.css`, written as `hsl(h s% l%)`.
- In Tailwind classes the tokens are colors with the same names, except `--text` is `fg` and `--text-muted` is
  `muted`: `bg-panel`, `text-fg`, `text-muted`, `border-line`, `bg-accent text-on-accent`. The default Tailwind
  palette is removed, so a raw color class does not exist.
- A theme menu (desktop top bar, phone drawer and Settings) lists the themes with a color preview and applies the choice at once,
  without a reload.
- A browser with no saved choice uses Ink. A saved choice in `localStorage`, including Spore Night, takes precedence.
- Built-in themes, in menu order (dark first, then light): **Ink** (the default, below), **Spore Night**,
  **Ayu Dark**, **Catppuccin Mocha**, **Dracula**,
  **Everforest Dark**, **Gruvbox Dark**, **Monokai**, **Nord**, **One Dark**, **Primer Dark**, **Solarized Dark**,
  **Tokyo Night**, and **Spore Day** (light).
- Adding a theme means adding one token block in `themes.css` and one entry in `themes.ts`. A theme from
  another project's palette names its source and license in a comment above its block, and lists each color
  changed to meet AA (ADR 0171).
- The theme menu scrolls when it is taller than the screen.
- Every theme must meet WCAG AA (4.5:1) for text on `--bg`, `--panel`, and `--accent`. The test
  (`packages/ui/src/themes.test.ts`) checks every text and status token on `--bg`, `--panel`, and `--raised`, and
  `--on-accent` on `--accent`, for each built-in theme. It also checks that each block sets every token.

## Default theme: Ink

The page and the installed app start with Ink's background (`#101112`).

| Role token | HSL | Use |
|---|---|---|
| `--bg` | 210 6% 6.7% | App background |
| `--panel` | 220 6.4% 9.2% | Panels, sidebars |
| `--raised` | 216 6.5% 15.1% | Raised rows, inputs, selection |
| `--line` | 216 4.7% 21% | Borders, dividers |
| `--text` | 200 4% 85% | Body text |
| `--text-muted` | 210 4.8% 67.5% | Secondary text, icons |
| `--accent` | 256 54.2% 55.5% | Primary buttons, selection bar |
| `--accent-strong` | 254 97.6% 83.7% | Links, active nav, live-state text |
| `--on-accent` | 0 0% 100% | Text on `--accent` |
| `--ok` | 149 61.5% 62.4% | Passed gates, merged |
| `--fail` | 358 100% 76.5% | Failed gates, blocking findings |
| `--warn` | 36 82.2% 69.2% | Waiting for you, approvals, warnings |
| `--run` | 213 100% 75.3% | Running |
| `--diff-add` | 149 61.5% 62.4% | `+` line counts |
| `--diff-del` | 358 100% 76.5% | `-` line counts |

Status colors are kept apart from the accent, so "selected" never reads as "ok" or "failed".

## Type

- UI: Inter, 13 to 14 px in dense lists, 15 px in chat. Code, ids, branch names, counts: JetBrains Mono. Both are
  self-hosted from `@fontsource-variable/*`, with the system fonts as fallback.
- Section labels: small uppercase with letter spacing, in `--text-muted`, sometimes after a small accent square.

## Shape

- Radius: 6 px for chips, 8 px for inputs and rows, 12 px for panels, 16 px for primary buttons.
- Borders over shadows. One-pixel `--line` borders.
- Selected list row: `--raised` background plus a 2 px `--accent` bar on the left.

## Layout

The workspace view has three panes and a rail. The plan (Board, Usage, review states, and the right panel tabs come
later):

```text
┌────┬──────────────────┬──────────────────────────────┬─────────────────────┐
│rail│ workspaces       │ chat with the worker         │ right panel (tabs): │
│    │ grouped by state │ messages, tool calls,        │ changes, pipeline,  │
│Home│ ▸ Needs you      │ proposals                    │ PR, artifacts,      │
│Board│▸ Running        │                              │ terminal            │
│Bot │ ▸ In review      │                              │                     │
│Use │ ▸ Parked         │ composer: model, thinking,   │ file list with      │
│    │                  │ steer / queue                │ +/- counts          │
└────┴──────────────────┴──────────────────────────────┴─────────────────────┘
```

- **Rail:** icons for Home, Board (kanban), Agents, Usage, Settings. Badges for counts that need you.
- **Workspace list:** grouped by project, then by state, newest first. Each row has name, time, one live status line
  ("Thinking...", "review 1/2", "waiting for Strata", "gates failed"), and chips (`PR #42`, `lane 2/5`, routed
  model).
- **Chat:** messages with rendered Markdown, collapsed tool calls, and proposals shown as numbered option blocks.
  The composer shows the model and effort in one compact button.
- **Right panel:** tabs. The changes tab lists files with `Added`/`Modified` and `+`/`-` counts, plus a header card
  for the PR (state badge, branch → base, checks).
- **Top bar:** a centered command bar ("Search or run a command", `Ctrl K`), the theme menu, and the server status
  dot.

What exists now:

- **Rail:** Home, Board, Runs, Workspaces, Agents, Usage and Settings. A module adds an entry with
  `rail: { order, icon }` on its page.
- **Phone navigation:** a 56 px bar below the safe inset stays visible while typing. Menu shows the Home
  count when positive. The page title fills the remaining space unless the page supplies its own title,
  second line and actions. Each line truncates separately. A server outage adds a retry strip below the bar.
  Menu opens a left drawer over the dimmed page. The drawer lists the rail destinations by name, marks the
  current one and shows the theme and server status. It scrolls on short screens.
- **Settings:** full-width Projects and External agents links with icons and trailing chevrons sit above Global
  settings. Settings stays lit on their pages. Model servers comes directly before Role models.
  There are no Providers or Hermes panels or reserved spaces for them.
  Add server opens an inline form. Choosing Common rates reveals four prices. Each row shows the name, API base URL, model
  count, freshness and actions. On phones the fields and rows stack, with Refresh or Retry beside Remove.
  A failed refresh marks the last count and time as last known, not as a successful empty list.
- **External agents:** each row shows the assistant's name, id, access and projects. Actions move below on
  phones. Add assistant and Edit access share a project checklist, disclosures and trusted server aliases.
  Manage servers opens the same global controls inline. Private file instructions expand after enrollment.
  Only when local records exist, a **Hermes history** link marked **Read only** appears below the assistants.
  Desktop shows Handoffs and Sessions on the left and the selected record on the right. Phones start on the
  list; a row opens its detail with a back link. Requests, results and saved prompts are plain text. A disclosure
  explains where to find full replies. A missing record shows recovery guidance, never another record.
- **Home:** the Project Agents panel links to the directory with **All agents →**. Each project name opens its
  agent. The status sits beside the name on desktop and below it on phones. The running workspace count opens
  an indented list with workspace and chat links, extra chat count, activity, status and time. On phones the
  44 px button says “2 workspaces” with the full accessible label. “No running work” is plain text.
- **Agents:** the centered directory and the switcher group Projects and External. Each external row shows
  the assistant above the project. The list sits beside the conversation, without workspace rows or Details.
  Phone chats link to the directory through Projects & agents. Memory and external threads keep the Agents
  switcher in a bottom sheet. The bot stays lit. The rail
  and phone drawer resume the last successful view or open the directory if it is no longer available.
  An external header names both assistant and project. Plain messages distinguish the assistant, the project's
  agent and you. Reply opens a composer for that message with the destination and original text.
- **Project Agent:** open from Agents or Workspaces. The header names the project and Project Agent. Status belongs
  to the chat. The tabs (phone: chat picker) mark the current selection and label the active conversation separately.
  New chat sits beside the tabs or inside the phone picker. An older conversation shows Make active instead of the composer.
  **Current work** shows live priority counts. On desktop it expands inline. On phones it sits first in Chat
  actions (⋯) and opens a scrollable sheet. Both show decisions, cards, prerequisites, workspaces, pipelines,
  last-known PRs and Refresh.
- **Memory:** beside Chat on desktop and below Current work in phone chat actions. Chat opens first.
  From Memory, Chat returns to the selected phone conversation. The privacy notice explains what outside Git means and who may
  receive answers based on the notes. On wide screens the list sits beside the reader or editor. In narrow panes
  Notes returns to the list and Cancel leaves the editor. The list separates this project from global preferences.
  New starts in this project. Global saves and Forget name the impact on all projects. The reader shows plain
  Markdown, status, original source, evidence, conditions, dates and revision. Broken files have their own rows
  with a location, problem and Retry after manual repair.
- **Workspace list:** one group per project, sorted by name, with a divider heading when there are two or more.
  Inside a project: Active, then Parked; Archived behind "Show archived". Newest activity first. Each row: name,
  age, branch, and a status line from the agent ("Working", "Idle", "Agent failed", "Parked").
  Filtered to one project on `#/workspaces/in/<project>`. The list can be hidden to a thin strip.
- **Middle:** the chat. The header shows the workspace name, status, branch when the pane is wide enough, context
  meter, and a Chat actions menu (Compact, Rename, Stop agent, Chat width). The scrollable tabs below link to the active
  orchestrator chat, side chats, pipeline stages and older chats. The selected tab uses the accent. Each tab has
  a close button. The + menu starts a new chat or a side chat with or without context. A side chat says it is
  read-only at the top. Older chats have a Make active button instead of a composer.
- **Conversation:** the transcript and composer share one centered column. Chat actions → Chat width offers
  Full width (pane minus gutters), Wide (1500 px, the default), Comfortable (1100 px) and Compact (800 px).
  Each shrinks to fit the pane. A check marks the current choice. Messages use 15 px text, 24 px line height
  and 20 px between turns. User bubbles sit at the right edge. Images fit the column. Wide code and tables
  scroll within the message.
  A board handoff shows its original title beside Open card and up to two lines from an explicit Goal section.
  Original brief opens the full Markdown. Project context, when supplied, shows private evidence as it was
  at handoff, including coverage and limits. Each source shows its status and origin and opens to just its
  excerpt as plain text. All start closed. A queued handoff keeps its follow-up label.
- **Phone chats:** one button in the app bar shows the project or workspace and live chat status above the
  selected title. Both lines truncate independently. Tap the title or chevron for a scrollable sheet with full
  names, separate Viewing and Active labels, New chat, and the two side chat options in ordinary workspaces.
  Projects & agents and Workspaces follow the chats. The context percentage opens token details when known.
  Chat actions includes Close this chat. Project Agent chats have no tabs or work strip below the bar.
  Workspace Chat actions starts with Workspace tools: Details, then the registered tabs in order.
  A tool opens over the chat. Switch tabs inside the sheet or tap Back to return to the same draft.
  Switching chats keeps unsent images in memory until leaving that workspace or Project Agent chat view.
- **Composer:** the rounded, translucent box floats over the conversation. A compact pill above it shows
  the current activity and elapsed time. Away from the bottom a round down arrow at the right jumps to the
  latest message and resumes following, even when idle. Opening or returning to a chat follows the newest
  output as it loads. Scrolling up pauses following immediately. Scrolling back down within 80 px of the
  bottom resumes it. Sending a message jumps to the latest and resumes following too.
  On phones, after half a screen of upward travel the box loses focus and hides, leaving activity and Abort
  available. Scrolling down brings the draft and images back without opening the keyboard or forcing a jump.
  On desktop the box stays visible. Abort interrupts the current turn. Stop agent ends the process and keeps
  the chat. While busy,
  the split send button offers Steer and Follow up. On a phone the Abort square replaces the model and effort
  button while the agent works. Images come in by paste, drop, or the image button and show
  as 64 px thumbnails with a round remove button above the text; a drop lights the box border in the accent. A
  warning shows above the box when the chat's model takes no images. Extension dialogs show as cards; select dialogs
  as numbered option rows.
- **Model and effort:** the button shows the confirmed selection, for example `Astra · High`. Only the name
  truncates. It opens **This chat** in a popover above the composer or a bottom sheet on a phone. The model row
  opens **All models** in place, with search, suggestions, folded providers and a Back button. Names and ids wrap.
  Model lists here, in Settings and on the board show each trusted server’s count, freshness and Refresh action
  below search. Checking disables Refresh. A failure shows the reason and Retry. Last-known rows are dimmed,
  dated and disabled. A successful empty list says “0 models”. If the current model is missing, a notice names
  it and explains that the selection hasn’t changed.
  Effort has a dotted slider with labeled stops. Tap, drag or use the arrow keys. The fill and thumb animate
  unless reduced motion is on. An unknown or unsupported value gets an explanation, not a guessed stop.
- **Chat activity:** two or more routine calls fold into one unboxed row with an accent chevron and action count.
  Both widths keep the launch count visible ("3 actions · 1 launched"), even beside the blue spinner and running
  count or the muted queued count. When work settles, desktop adds a muted breakdown ("1 other · 1 edit · 1 run").
  Phones show it only inside the open row. Open the row to see calls and any Thinking between them along an
  indented line. Thinking opens separately and never counts as an action. Each routine call, even alone, is a
  borderless row with an accent chevron, tool name, short hint and state chip. It opens directly to arguments
  and output. Problems, questions, approvals and calls with images stay in separate panels. A warning chip
  beside a status lookup's result flags a lane that needs attention. The working timer ticks outside the
  announced status.
- **Images in messages:** thumbnails at most 192 px high with a `--line` border, under the user's text and under a
  tool call (visible while it is folded). A click opens the full-size viewer over a dimmed page; Escape closes it.
  Images the agent links by path show the same way with the path under them. A remote image is a small box with
  its host and a Load button (ADR 0061).
  With no workspace selected, the middle shows the "Start a workspace" form.
- **Right panel:** a "Details" tab (workspace info, rename, park, resume, archive, then the module panels Actions
  and Unity as collapsible sections), a "Changes" tab, a "PR" tab, a "Pipeline" tab, a "Run" tab and a "Terminals" tab. The Changes tab is wide: a scope
  select, the file list with status chips and `DiffCount`, and the diff with line numbers, `--diff-add` and
  `--diff-del` tinted rows, and code colored with role tokens. A comment button sits on each line's left edge. The Terminals tab widens the column to 40rem (at most
  half the window) and shows a tab per terminal with a status dot and a close button, a new button, a font button
  that opens a "Terminal font" field, the terminal, and a note that terminals end when the server stops. It can be hidden to a thin strip. The PR tab has a header card
  (number, title, state chip, branch → base, review and conflict chips), the checks as rows with a state chip and a
  link, and the watch with its state chip and tries.
- **Pipeline:** show the active run first, or the latest result when idle. The name and state sit above the
  source, elapsed time and controls. Folding the timeline leaves the steps, failures, Home decision and blocker
  actions in view. With no runs, the start form is open. Otherwise, “Start another pipeline” folds below the
  latest result and above “Earlier runs”. It is absent while a run is active.
- **Run:** an optional normal-width tab beside Pipeline, in the existing sheet on phones. The context picker,
  title, status and blockers sit above the views. Activity opens first: timed handoffs, oldest first, on a
  thin line with accent dots. It holds the visible row while reading older events and follows new events at
  the end. Agents shows the latest work, models and status grouped by wave and lane when there are lanes.
  Untimed results stay out of the timeline. Links lead to the work or decision, not a second set of controls.
  Graph appears after Agents only for a lane fork or join or a parallel stage group. Compact pods show names,
  outcomes and waits in words. Dashed lines show ownership; arrows point from prerequisites to the work that
  needs them. A legend sits below the graph. Wide groups scroll inside it, including on phones.
- **Desktop top bar:** brand, theme menu, server status dot. The command bar comes later. The brand is the spore logo in
  `--accent` before the "pi-spore" name.
- **Icons:** the favicon is the spore logo in the theme's `--accent`. The page redraws it when the theme changes.
  `/icon.svg` is the static fallback, in the Spore Night accent. The home screen and PWA icons are fixed PNGs: the
  Spore Night accent logo on `#15131b`.
- Widths: from 1100 px all three panes fit; from 1280 px the side columns get wider. Below 1100 px, hide a side
  column with its button.

## Components

In `@pi-spore/ui` (`packages/ui/src/components`):

| Component | Use |
|---|---|
| `Button` | `primary` (16 px radius, one per view), `secondary`, `ghost`, `danger`; sizes `sm`, `md`, `icon` |
| `Chip` | 6 px radius label; tones `neutral`, `accent`, `ok`, `fail`, `warn`, `run`; `mono` for ids and branches |
| `StatusLine` | a colored dot and one line of live state |
| `ListRow` | a link row; selected: `--raised` and a 2 px accent bar on the left |
| `SectionLabel` | small uppercase label, optionally after an accent square |
| `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` | the tab bar (Radix Tabs) |
| `Panel`, `PanelHeader` | 12 px radius bordered box with a section label title |
| `CollapsibleSection` | a titled section that folds (Radix Collapsible) |
| `DiffCount` | `+12 -3` in the diff colors (for the changes tab) |
| `EmptyState` | icon, title, help line, optional action |
| `Notice` | info, warning, or error box; errors are announced |
| `Field`, `Input`, `Textarea`, `Select`, `Checkbox` | form controls, 8 px radius; `Select` is native |
| `Table`, `TableHead`, `TableCell` | dense tables |
| `Page`, `PageHeader` | a full page inside the shell |
| `PhoneHeader` | page title, optional subtitle and trailing actions in the phone app bar |
| `ImageViewer` | a full-size image over a dimmed page (Radix Dialog); Escape or the close button closes it |
| `AgentSpore` | a static, decorative project identity beside the name in Agents, Home and Workspaces. The project id picks a color and a silhouette: radial Bloom, flowing Drift or orbital Veil. Workspaces and lanes share the color but take different shapes. A ring marks a coordinator. Status stays separate. |
| `SporeLogo` | the pi-spore logo in the text color; `working` turns it and pops its spores; `sporeLogoSvg(color)` gives it as a standalone SVG |
| `HelpTip` | a muted help icon (44 px below md); its text opens on hover, keyboard focus, and tap (Radix Popover) and closes on leave, blur, Escape, or a second tap |
| `Spinner`, `Tooltip`, `ThemeMenu` | |

The PR header card lives in the `github-pr` module.

## Accessibility

- Every focusable element shows a 2 px `--accent-strong` outline on keyboard focus.
- Icon-only buttons and rail links have an `aria-label` and a tooltip.
- `prefers-reduced-motion` stops animations and transitions.

### Loading indicator

The chat's "agent is working" line shows `SporeLogo working` at `size-4`. The mark turns once, then the core squashes
and each spore pops at its tip, every 2 s. The CSS is the `spore-logo-*` rules in `packages/ui/src/styles.css`. With
`prefers-reduced-motion: reduce`, `useReducedMotion` drops the `spore-logo-working` class, so the logo stands still.
Tool call rows keep `Spinner`.
