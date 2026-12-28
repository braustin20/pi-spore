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

- **Sidebar:** one resizable, collapsible column for every page. The logo links home. Home shows the inbox
  count, followed by Workspaces, Board and Search. The Project Agents heading opens the directory; + opens
  project registration. Project names open chats. Separate chevrons fold active workspaces and nested run
  lanes. Connector lines show the hierarchy. Selection uses a tinted row, separate from the live status.
  External agents start folded. Usage and Settings sit above More, which holds Runs and Resume Agents.
- **Top bar:** the current destination, search, theme and server status. Ctrl/Cmd+K opens search. Type to
  filter, use arrows and Enter to follow a link, or Escape to return.
- **Phone navigation:** a 56 px bar below the safe inset stays visible while typing. Menu shows the Home
  count when positive. The page title fills the remaining space unless the page supplies its own title,
  second line and actions. Each line truncates separately. A server outage adds a retry strip below the bar.
  Menu opens a left drawer over the dimmed page. The drawer lists the sidebar destinations by name, marks the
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
- **Home:** Needs you comes first. Each summary opens its full request and actions in place. A compact
  caught-up message replaces the stack when nothing needs action. The navigation badge matches Needs you
  and excludes unread completions. In progress groups lanes under their coordinator on desktop and phone.
  A folded run shows its own status and lane counts, highlighting blocked lanes, failures and user waits.
  The leading chevron reveals indented lane links. The trailing chevron reveals chat activity and a chat link.
  Recently completed links to unread replies with a separate Dismiss action. Three recent Project Agents
  complement the desktop sidebar. On phones these shortcuts come before Workspaces, and the bar shows the
  logo and name. Both sections have an All link.
- **Agents:** the centered directory shows active workspace counts beside project identities, a Workspaces
  link and a folded External agents list. The switcher groups Projects and External. Each external row shows
  the assistant above the project. Conversations have no second sidebar or Details. Phone chats link to the
  directory through Projects & agents. Memory has a switcher for changing projects without opening a chat.
  Resume Agents opens the last successful view or the directory if it is no longer available.
  An external header names both assistant and project. Plain messages distinguish the assistant, the project's
  agent and you. Reply opens a composer for that message with the destination and original text.
- **Project Agent:** open from Agents or Workspaces. The header names the project and Project Agent. Status belongs
  to the chat. The conversation picker labels Viewing and Active separately and offers New chat but no side chats.
  An older conversation shows Make active instead of the composer.
  **Current work** shows live priority counts. On desktop it opens in the collapsible Work column beside chat.
  On phones it sits first in Chat
  actions (⋯) and opens a scrollable sheet. Both show decisions, cards, prerequisites, workspaces, pipelines,
  last-known PRs and Refresh. Project artifacts appear below Current work in the Work column and open in
  their own sheet from Chat actions on phones.
- **Memory:** beside Chat on desktop and below Current work in phone chat actions. Chat opens first.
  From Memory, Chat returns to the selected conversation. The privacy notice explains what outside Git means and who may
  receive answers based on the notes. On wide screens the list sits beside the reader or editor. In narrow panes
  Notes returns to the list and Cancel leaves the editor. The list separates this project from global preferences.
  New starts in this project. Global saves and Forget name the impact on all projects. The reader shows plain
  Markdown, status, original source, evidence, conditions, dates and revision. Broken files have their own rows
  with a location, problem and Retry after manual repair.
- **Workspaces:** list first. Each project card links to its agent, followed by active and parked workspaces,
  then archived ones when requested. Projects sort by name; workspaces by newest activity within each state.
  Rows pair a name with live status. Graph opens the live canvas; List returns. Both keep the project filter
  on `#/workspaces/in/<project>`.
- **Chat navigation:** the desktop app bar links to the project, a lane’s coordinator workspace when known,
  and the workspace for a side, stage or older chat. The last name opens a scrollable picker. It shows status,
  branch and full conversation titles. Viewing marks the selection; Active marks the current main chat. Choosing
  a link does not activate history. New chat and the two side chat options follow the list. The context meter
  and Chat actions (Compact, Rename, Stop agent, Close this chat, Chat width) sit to the right. Side chats explain
  their tool limits. Older chats have a read-only strip and Make active instead of a composer.
- **Conversation:** the transcript and composer share one centered column. Chat actions → Chat width offers
  Full width (pane minus gutters), Wide (1500 px, the default), Comfortable (1100 px) and Compact (800 px).
  Each shrinks to fit the pane. A check marks the current choice. Messages use 15 px text, 24 px line height
  and 20 px between turns. Replies start with a spore, agent role and recorded time when available.
  User bubbles sit at the right edge (14 px on phones). A stage’s opening prompt spans the column. Images fit the column. Wide code and tables
  scroll within the message. Scoped artifact cards show the filename and scope, with a thumbnail for images
  and HTML. Read or Open shows the file over chat. The viewer marks static HTML previews and offers
  Download original. Closing returns focus to the file without moving the reader or clearing the draft.
  **Show earlier messages** sits above the oldest loaded message while there is more history. Press it to
  prepend one page without moving the text being read. Scrolling alone never loads a page. On desktop,
  thin marks on the right represent user turns, grouped in dense chats. The brighter mark follows the
  reader. Hover or focus the marks for a text preview. Up and Down step through turns, Escape dismisses,
  and clicking never moves the chat. Phones have no marks. **Context compacted** expands inline to show
  the summary. Its divider shows the token count before compaction only when recorded.
  A board handoff shows its original title beside Open card and up to two lines from an explicit Goal section.
  Original brief opens the full Markdown. Project context, when supplied, shows private evidence as it was
  at handoff, including coverage and limits. Each source shows its status and origin and opens to just its
  excerpt as plain text. All start closed. A queued handoff keeps its follow-up label.
- **Chat tasks:** when an orchestrator or coordinator shares a list, it sits above that chat's transcript.
  The summary shows completed and total tasks. Expand it for the full activity line, active count and ordered
  tasks. Each row names its state beside an icon. Lane links open the corresponding workspaces. Long lists
  scroll separately. The list folds when all tasks finish and can be reopened. Clearing it removes the panel.
- **Phone chats:** a single truncated title in the app bar names the project or workspace for the main chat,
  or the selected conversation otherwise. Tap it or the chevron to open the same picker as a bottom sheet.
  Projects & agents and Workspaces follow the chats. The context percentage opens token details when known.
  Chat actions includes Close this chat. Project Agent chats have no tabs or work strip below the bar.
  The workspace tools button opens Work. Chat actions also lists the workspace tools in order.
  A tool opens over the chat, with its tabs in the same app bar. Switch tabs or tap Back to return to the same draft.
  Desktop and phone keep unsent images in tab memory across page and chat switches.
- **Composer:** the rounded, translucent box floats over the conversation. A quiet row above it shows
  the current activity and elapsed time. Away from the bottom a round down arrow at the right jumps to the
  latest message and resumes following, even when idle. Opening a chat follows the newest output as it
  loads unless returning to a paused reading position. Scrolling up pauses following immediately. Scrolling back down within 80 px of the
  bottom resumes it. Sending a message jumps to the latest and resumes following too.
  On phones, after half a screen of upward travel the box loses focus and hides, leaving activity and Abort
  available. Scrolling down brings the draft and images back without opening the keyboard or forcing a jump.
  On desktop the box stays visible. Abort interrupts the current turn. Stop agent ends the process and keeps
  the chat. While busy,
  a menu beside Send offers Steer and Follow up. The Abort square and model button stay in the same row.
  Images come in by paste, drop, or the plus button and show in a scrolling row
  as 64 px thumbnails (44 px on phones) with a round remove button above the text; a drop lights the box border in the accent. A
  warning shows above the box when the chat's model takes no images. Extension dialogs show as cards; select dialogs
  as numbered option rows.
- **Model and effort:** the button shows the confirmed selection, for example `Astra · High`. Only the name
  truncates. The narrowest panes omit effort from the label. It opens **This chat** in a popover above the composer or a bottom sheet on a phone. The model row
  opens **All models** in place, with search, suggestions, folded providers and a Back button. Names and ids wrap.
  Model lists here, in Settings and on the board show each trusted server’s count, freshness and Refresh action
  below search. Checking disables Refresh. A failure shows the reason and Retry. Last-known rows are dimmed,
  dated and disabled. A successful empty list says “0 models”. If the current model is missing, a notice names
  it and explains that the selection hasn’t changed.
  Effort has a dotted slider with labeled stops. Tap, drag or use the arrow keys. The fill and thumb animate
  unless reduced motion is on. An unknown or unsupported value gets an explanation, not a guessed stop.
- **Chat activity:** two or more routine calls fold into one unboxed row. The speaker name, action chevron
  and action count use the theme accent. Timestamps, work duration and usage details stay muted.
  Both widths keep the launch count visible ("3 actions · 1 launched"), even beside the blue spinner and running
  count or the muted queued count. Settled work shows a duration when recorded times support it, with a breakdown
  inside. Without a duration, desktop shows the breakdown in the summary. Open the row to see calls and any Thinking between them along an
  indented line. Thinking opens separately and never counts as an action. Each routine call, even alone, is a
  borderless row with an accent chevron, tool name, short hint and state chip. It opens directly to arguments
  and output. Problems, questions, approvals and calls with images stay in separate panels. A warning chip
  beside a status lookup's result flags a lane that needs attention. Task PR inspection has its own row from
  the first read. It announces progress and shows the distinct page count and any failed attempts, even
  after a retry. A privacy refusal points to the existing approval on Home. The attempt and Home show
  the same reason without quoting evidence. Open the row to inspect each attempt by offset. The decision
  stays in a separate panel.
  The working timer ticks outside the announced status.
- **Images in messages:** thumbnails at most 192 px high with a `--line` border, under the user's text and under a
  tool call (visible while it is folded). A click opens the full-size viewer over a dimmed page; Escape closes it.
  Images the agent links by path show the same way with the path under them. A remote image is a small box with
  its host and a Load button (ADR 0061).
  With no workspace selected, the middle shows the "Start a workspace" form.
- **Right panel:** Work opens first. Progress groups parallel stages. For a coordinator, Phases shows lanes
  by wave, with each lane's own pipeline inside. Expand a step or Activity history for details. Choosing a
  stage agent in Work shows a read-only transcript with Return instead of a composer. Team highlights the
  selected agent. Changes and any PR listed for this workspace in project status sit beside Work.
  More workspace tools includes all tabs:
  Details (workspace info, rename, park, resume, archive, Actions and Unity), Changes, PR even before
  publishing, Pipeline, Run, Artifacts and Terminals. Without the runs module, Details opens first.
  The Changes tab is wide: a scope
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
| `PhoneHeader` | page title, optional subtitle and trailing actions in the app bar, including desktop chat navigation |
| `ImageViewer` | a full-size image over a dimmed page (Radix Dialog); Escape or the close button closes it |
| `AgentSpore` | a static, decorative project identity beside the name in Agents, Home and Workspaces. The project id picks a color and a silhouette: radial Bloom, flowing Drift or orbital Veil. Workspaces and lanes share the color but take different shapes. A ring marks a coordinator. Status stays separate. |
| `SporeLogo` | the pi-spore logo in the text color; `working` turns it and pops its spores; `sporeLogoSvg(color)` gives it as a standalone SVG |
| `HelpTip` | a muted help icon (44 px below md); its text opens on hover, keyboard focus, and tap (Radix Popover) and closes on leave, blur, Escape, or a second tap |
| `Spinner`, `Tooltip`, `ThemeMenu` | |

The PR header card lives in the `github-pr` module.

## Accessibility

- Every focusable element shows a 2 px `--accent-strong` outline on keyboard focus.
- Icon-only buttons have an `aria-label` and a tooltip.
- `prefers-reduced-motion` stops animations and transitions.

### Loading indicator

A pill above the composer shows the animated `SporeLogo`, live status and elapsed time. The logo stays
still with reduced motion. Only the status is announced. Compaction and running tool calls use `Spinner`.
