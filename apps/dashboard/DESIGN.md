# Dashboard design

How the dashboard looks, and how to build a page so that it looks the same. The stylesheets in `src/styles/` are the system; this file says what they give you and what they expect of the markup.

## The idea

The dashboard is a ruled record. It is set like a ledger: dense, plain, and exact about what each figure is.

- **Ruled, not boxed.** The page is a neutral ground, white in light and near black in dark. Regions are separated by rules: a hairline between rows, a heavy rule under a heading, a double rule above a total. There are no cards. A notice is the one box in the page's flow, and only what floats over the page (a popover, a dialog) has a shadow.
- **Two faces.** Geist for the interface and for sentences. JetBrains Mono for data: anything a person might copy or compare, such as an ID, a figure, an address or a command.
- **Neutral surfaces, brand marks.** Surfaces, controls and text follow Solid UI's neutral theme. The brand's colours belong to the mark and to what a job's status says: the green of the mark's hood for what was done, the colour of its lamp only for what is live now. Nothing else uses the lamp, so it keeps its meaning.
- **Colour never speaks alone.** What failed is red and has a cross and says so in words; what was done has a tick and says so.
- **Compact.** The working size is 13px, a table row is 30px and a control 32px. At 640px and below, or with a coarse pointer, a control and a link standing alone are 44px.
- **Nothing invented is shown as fact.** A figure carries its unit. Words are the glossary's (`CONTEXT.md`), capitals included.

## The files

| File                        | What it holds                                                                                                                                                                       |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/styles/solid-ui.css`   | Solid UI's neutral theme, written by its CLI and adapted as its header says: the theme's colours for light and dark, Tailwind's theme variables, and the base rules its parts need. |
| `src/styles/tokens.css`     | The dashboard's own design tokens, as custom properties, and where they override Solid UI's for contrast.                                                                           |
| `src/styles/elements.css`   | Plain elements, so semantic HTML with no class already looks right.                                                                                                                 |
| `src/styles/components.css` | Named parts, one section each, opened by a comment that says what the part is.                                                                                                      |
| `src/styles/app.css`        | Declares the cascade layers and imports the rest, and defines the `touch` variant.                                                                                                  |
| `src/components/ui/`        | Solid UI's components: each draws a UI SDK part, or a plain element, with Tailwind classes. Only what the pages use is kept.                                                        |

Solid UI draws the controls, the overlays and the feedback: buttons, fields, selects, dialogs, popovers, an Event’s disclosure, notices, progress, placeholders and empty states. The dashboard's stylesheets draw the rest: the layout, tables, ledgers, a job's Events and the marks. Each part has one source, so `elements.css` does not also restyle a control.

The stylesheets sit in cascade layers, declared once in `app.css`: `ui-sdk, theme, base, dashboard, components, utilities`. UI SDK's rules come first, as its docs ask, then Tailwind's theme and reset, then `elements.css` and `components.css` in `dashboard`, then Tailwind's utilities. A class on a Solid UI part therefore wins over a dashboard rule whatever the selectors, and a dashboard rule cannot change what a part's classes set except by an `!important` declaration, as the reduced-motion rule and the rule that stops motion inside closing dialog content do; within `dashboard` a rule still wins by its selector. `tokens.css` stays outside the layers, as Solid UI's theme does, and follows it, so its values win. A Tailwind class prefixed `touch:` applies at 640px and below or with a coarse pointer, where a control is 44px.

`src/routes/__root.tsx` links `app.css` and the two faces, which come from the `@fontsource-variable` packages and are served by the hub with the rest of the build. The faces are linked there rather than imported by `app.css` so that the build's third-party notices carry their licences. The build keeps only the comments at the start of a stylesheet, so `app.css` starts with the notices of what reaches the bundle without being a package it imports: Solid UI's styles and components, with shadcn/ui's, which they adapt, tw-animate-css and Lucide's icons.

Pages are written as semantic HTML in JSX with these classes and Solid UI's components, and with no inline styles. A Tailwind class on a page only adjusts a Solid UI part, as `w-full justify-start` does for a button in a menu; a layout of the dashboard's own is a named part.

## Tokens

Solid UI's theme defines the colours every part uses, each once for light and once for dark: `--background`, `--foreground`, `--muted`, `--muted-foreground`, `--primary`, `--border`, `--input`, `--ring`, `--popover` and `--destructive`, with `--radius` for its corners. The dashboard's own colours are written once, as `light-dark(light, dark)`. The page follows the system setting; `data-theme="light"` or `"dark"` on `<html>` forces one. Solid UI's `dark` variant follows the same choice, so a page forced light under a dark system is light throughout, and the brand mark in the page follows it too. The favicon follows the system setting, since it sits in the browser's tab and not in the page. The dashboard has no theme switch.

- **Contrast.** Solid UI's neutral theme leaves four colours short of what the dashboard keeps, so `tokens.css` sets them after it. A field's edge is all that shows where it is, and the ring all that shows where focus is, so both reach 3:1. A refused field shows the ring, not its red one, while it has focus, and every control keeps an outline in forced colours, which drop the ring. The edge (`--input`) measures 3.36:1 on the page and 3.08:1 on the muted ground in light, and 3.14:1 on the page and 3.23:1 on a dialog in dark, measured on the bare ground; a field's own fill raises its edge to about 4:1 in dark. The ring (`--ring`), at the half strength Solid UI draws it, measures 3.41:1 in light and 3.94:1 in dark. In light, muted text (`--muted-foreground`) measures 4.64:1 on the muted ground, and a destructive button's words (`--destructive`) about 5.0:1 on their own tint and 4.55:1 under the pointer, as rendered on a dialog's footer, their lowest-contrast ground. Dark keeps Solid UI's values for those two. The destructive button's tint is 10% at rest and 15% under the pointer in both themes, lighter than Solid UI's in dark, so that its words reach 4.5:1 on a dark dialog's footer too (about 5.1:1 and 4.7:1).
- **The dashboard's names.** The dashboard's stylesheets read `--c-*` names, which stand for Solid UI's colours: `--c-ground` is `--background`, `--c-ink` is `--foreground`, `--c-ink-2` and `--c-ink-3` are `--muted-foreground`, `--c-ground-2` and `--c-sunk` are `--muted`, and `--c-rule` is `--border`. `--c-rule`, the hairline, only separates and is quieter than an edge.
- **Brand:** `--brand-shape` and `--brand-lamp`, the mark's colours.
- **Inks** are explicit values. `--c-lamp-ink` is the text ink for Running. Text reaches 4.5:1 on the page and on the muted ground, in both themes.
- **Status colours.** `--c-running` is the lamp, a shade darker in light; it is live now. `--c-waiting` (ink-2) is for queued, paused and cancelled, which are not alarms. `--c-unknown` is for a status the hub cannot confirm, and is text-strength. `--c-failed` is for what failed or was refused, as a mark and as words. Running, unknown and failed each measure at least 4.97:1 on the page and the muted ground in light, and 7.47:1 in dark.
- **`--c-lamp-wash`** is the ground of marked text (`mark`).
- **Type:** sizes from `--text-xs` (12px: units, column heads, notes) through `--text-sm` (13px, the working size), `--text-md` (15px, sentences that explain) and `--text-lg` (17px, section headings) to `--text-2xl` (23px, a page heading). The mono is set at `--mono-size` beside the sans so their x-heights meet.
- The type sizes and `--font-sans` share their names with Tailwind's theme, and `tokens.css` wins, so Solid UI's `text-sm` is the dashboard's 13px working size.
- **Space** is in steps of 4px: `--space-1` to `--space-4` (4 to 16px) and `--space-7` (48px). The page's side margin is `--gutter`.
- A step that nothing uses is not defined, which is why the type sizes have no `--text-xl` and the spaces no `--space-5` or `--space-6`.
- **Sizes:** `--row`, `--control`, `--control-touch`, `--target`, `--topbar`, `--strip`, `--mark` (a drawn mark), and the three rules `--rule`, `--rule-heavy` and `--rule-total`. Solid UI's parts take their own sizes from Tailwind's spacing: a control is 32px (`h-8`) and 44px with `touch:min-h-11`.

In the Jobs list, `--line-sm` keeps mono and sans on the same working line, `--weight-mono-strong` gives the job name its weight, and `--row-day` sets the height of a creation-day heading. The fixed column widths are `--jobs-status`, `--jobs-beside`, `--jobs-batch`, `--submitter`, `--jobs-labels`, `--jobs-runner`, `--jobs-time`, `--jobs-tokens` and `--jobs-cost`. On two lines `--jobs-cost-narrow` holds the cost and its USD unit.

A new token gets a comment saying what it is for. A new colour for text or for a line that must be seen is measured against every ground it will sit on, in both themes, before it is added.

## Plain elements

With no class at all:

- **Text** is the sans at 13px with tabular figures. Headings have fixed sizes: `h1` 23px, `h2` 17px. `code`, `kbd`, `samp` and `pre` are in the mono with ligatures off, so they read as typed. `time` stays on one line.
- **Links** are underlined at rest in a quieter tint of their colour, and at full strength under the pointer or the keyboard. Focus shows in two ways: a link, a `summary` or anything else the dashboard draws takes a 2px outline in the ink, and a Solid UI control takes its ring.
- **Tables** are ruled: a hairline under each row, a one-line row 30px tall, small quiet column heads, a double rule above a `tfoot`.
- **`dl`** is ruled facts, name and value on one line; below 480px the value goes under its name.
- **Controls** are Solid UI's (Buttons, Fields). A native checkbox is 16px and takes the theme's primary colour; a choice of roles uses Solid UI's `RadioGroupItem`, whose dot stays visible in forced colours.
- **`details`** has its `summary` in the link colour.
- Lists keep their markers and indent, which Tailwind's reset removes; a named part or a Solid UI part sets its own.

## Parts

### The shell

Every page for a signed-in member is inside it (`src/routes/_signed-in.tsx`).

```tsx
<a class="skip" href="#main">Skip to the page</a>
<header class="topbar">
  <Link to="/" class="brand">
    <BrandMark alt="Elflodge" />
    <span class="brand-name" aria-hidden="true">Elflodge</span>
  </Link>
  <span class="org" title="Harbor & Pine">Harbor & Pine</span>
  <nav class="nav-wide" aria-label="Destinations">
    <Destinations class="nav" />
  </nav>
  <CurrentDestination />
  <div class="topbar-end">
    <span class="mobile-destinations">
      <Popover controller={navigation}>
        <PopoverTrigger class={buttonVariants({ variant: "outline" })}>Menu</PopoverTrigger>
        <PopoverContent align="end">
          <nav aria-label="Destinations">
            <Destinations class="nav-stack" />
          </nav>
        </PopoverContent>
      </Popover>
    </span>
    <span class="menu-anchor" ref={setMenuAnchor} />
    <Popover controller={menu}>
      <PopoverTrigger class={buttonVariants({ variant: "ghost", class: "min-w-0 shrink" })}>
        <span class="member-name" title="Robin Hale">Robin Hale</span>
        <span class="mark mark-opens" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent class="menu-pop" anchor={menuAnchor()} align="end" sideOffset={0} initialFocus="none" keepMounted>
        <p class="pop-who"><strong>Robin Hale</strong><br /><span class="mono">robin@example.com</span><br />Harbor &amp; Pine</p>
        <ul class="pop-list">
          <li><Link to="/change-password" class={buttonVariants({ variant: "ghost", class: "w-full justify-start" })}>Change password</Link></li>
          <li><Button variant="ghost" class="w-full justify-start" onClick={signOut} pendingAnnouncement="Working…">Sign out</Button></li>
        </ul>
      </PopoverContent>
    </Popover>
  </div>
</header>
<main id="main" class="page">
  <InShell value={true}><Outlet /></InShell>
</main>
```

- The bar holds the brand, the Organization's name, the destinations and, at its end, the member's name. Its links are not underlined: the bar is a known place.
- The destinations are the pages the bar leads to, listed once in `src/components/Destinations.tsx`; a page the bar leads to adds its line there. The router marks the current one `aria-current="page"`, which draws it as a tab standing on the bar's rule. An entry is current at its page and at every page under it, unless its `activeOptions` say otherwise. A search string does not change the current destination.
- The member's name opens the account menu, UI SDK's popover (`@ui-sdk/solid/popover`): who is signed in, then the account's links. It has the role `dialog` and, having no title, is named by the member's name. The menu is at most 20rem wide, and a longer name or address wraps in it. The chevron after the name says it opens something. Its link and its button are Solid UI's ghost buttons, the width of the menu. The menu is drawn by Solid UI's popover content, as every popover is.
- The menu sits `--space-1` below the bar's height and ends at the page's gutter, fixed in the window, so it stays there when the page scrolls. UI SDK places it against `span.menu-anchor`, which CSS fixes at that point. Its height is at most the window's less the bar's height and `--space-3`, and it scrolls past that. Where the window is too narrow for the menu at that place, which takes a large default font, UI SDK shifts it so that its left edge stays in view, 8px from the window's edge; its right side can then pass the window's edge. However it is opened, by keyboard, pointer or touch, it leaves focus on the member's name, as the bar's controls keep theirs, and Tab then reaches the menu's first link.
- A long name is cut at its end in the bar, with the whole name in its `title` and in the menu. The destinations are never cut; the names beside them are.
- The bar folds as it narrows. Below 60rem the Organization's name is only in the menu. At 52rem and below the destinations leave the bar for Menu, an outline button before the member's name that opens them in a popover that scrolls when the links exceed the available height (`span.mobile-destinations` with `ul.nav-stack`), the current one marked by a rule at its start. Its name stays in the bar as `span.here`, whole at every width: it does not shrink, and the member's name is cut instead, down to its chevron if it must be. A longer destination is measured again. The stages hold six destinations of ordinary length beside a member's name at its full width; a bar that holds more is measured again. At 26rem and below the brand is its mark alone, which is why the mark's `alt` names it.
- UI SDK closes the menu on Escape, a press elsewhere and focus leaving it, and Escape returns focus to the member's name. A press elsewhere has been checked in Chromium, with a mouse and with touch, and not in Safari on iOS. The shell closes it, through the popover's controller, in two cases a popover leaves open:
  - the router resolves a navigation in this tab, including one to the current page;
  - signing out fails, when the notice is in the page under the menu. The focus then goes back to the member's name if it was in the menu; a member who moved on has already closed it.
- Sign out is UI SDK's `Button` with the sign-out as its action: while the hub answers it keeps the focus, takes no second press and announces "Working…" after a second. The menu stays mounted while closed, so a pending Sign out still refuses a press after the menu is closed and opened again.
- `InShell` around the outlet tells a page that failed or was not found that the bar and `main` are already there.

### The hub strip

The strip is part of the shell: it is on every page inside it, an account page such as Change password included, so a page begins at the same height everywhere.

Under the bar, for a member, a band says what the hub says now of the Organization's Runners and unfinished jobs (`src/components/HubStrip.tsx`): how many Runners are connected, how many agents are running, how many jobs are queued, and, when there are any, how many are paused and how many have a status the hub cannot confirm ("status unknown"). It reads `GET /runners` and `GET /jobs/counts` again at the shared `REFRESH_INTERVAL_MS` interval in `src/query.ts` while the page is visible.

```tsx
<section class="hubstrip" aria-label="The hub now">
  <ul class="hubstate">
    <li>
      <span class="mark mark-connected" aria-hidden="true" />
      Runners 4 of 5 connected
    </li>
    <li>
      <Link to="/jobs" search={{ status: ["running"] }}>
        <span class="mark mark-running" aria-hidden="true" />
        45 agents running
      </Link>
    </li>
    <li>
      <Link to="/jobs" search={{ status: ["queued"] }}>
        <span class="mark mark-queued" aria-hidden="true" />
        303 queued
      </Link>
    </li>
    <li>
      <Link to="/jobs" search={{ status: ["paused"] }}>
        <span class="mark mark-paused" aria-hidden="true" />3 paused
      </Link>
    </li>
    <li class="hub-unknown">
      <Link to="/jobs" search={{ statusUnknown: true }}>
        <span class="mark mark-unknown" aria-hidden="true" />4 status unknown
      </Link>
    </li>
  </ul>
</section>
```

- Each item is a mark and its words, small. An item may hold a link, such as to the list it counts, in the item's colour and at least 24px tall. The Runners item leads to the Runners page. Each job count opens the Jobs list filtered to what it counts.
- The running mark takes the lamp's colour only while the hub can confirm that at least one job is running. At zero it is plain, as queued and paused are. When every job counted as running has its status unknown, nothing is known to be live: the item is `li.hub-unknown`, with `mark-unknown` in place of the running mark, and says so: "3 agents running, status unknown". The count stays the hub's, which counts such a job under the last status the hub recorded. What the hub cannot confirm is in `--c-unknown`, words and mark: jobs whose status is unknown, and Runners there are none of which is connected (`li.hub-unknown`). "No Runners" is plain.
- A read's items show only while its last answer is less than 15 seconds old, so an earlier answer is never shown as current. When they give way, one line in their place says why. While the browser reports that it is offline, no read is made, and one line replaces every item at once, whatever their age: "The hub cannot be read: this browser is offline." It carries no time, being true for as long as it shows. Otherwise, if the latest read to finish failed, the line says what could not be read and when, drawn like the offline line in the failed colour: "The job counts could not be read at 15:41 CET." The time is the latest failure's, and the line stays while the reads go on failing. If none has failed, as when the hub is slow to answer or the page has just come back into view, the line gives the time of the last answer, in `--c-unknown` with the unknown mark (`li.hub-unknown`): "The job counts have not been read since 15:41 CET." Until a read's first answer there is no time to give, and its items are not there. If the items cannot be drawn, the strip says they could not be shown. The bar and the page stay.
- At 640px and below the items wrap from the start, so the first stays put whether it reads counts or a failure; there, or with a coarse pointer, a link in it is 44px tall.

### A page

`main#main.page` is the full width of the window with the page's margins. A page begins with its heading in `div.head`, which rules a heavy line under it. Its content is as tall as a control whether or not it holds one, so a one-line heading and its rule stand at the same place on every page:

```tsx
<div class="head">
  <h1>Change password</h1>
</div>
```

A page's controls, such as the one action it exists for, go at the heading's end in `div.controls`; when the line is too narrow for both, they go under it.

```tsx
<div class="head">
  <h1>Runners</h1>
  <div class="controls">
    <DialogTrigger class={buttonVariants({ variant: "default" })}>Add Runner</DialogTrigger>
  </div>
</div>
```

When the action leads to another page, it is a link drawn as a button:

```tsx
<div class="head">
  <h1>Jobs</h1>
  <div class="controls">
    <Link class={buttonVariants({ variant: "default" })} to="/jobs/new">
      Submit a job
    </Link>
  </div>
</div>
```

Each page names itself in its document title, the name first so a narrow tab keeps it, then the product, with a middle dot between as in GitHub's titles ("Issues · owner/repo · GitHub"): "Jobs · Elflodge". Its route sets it with the router's `head` option through `pageHead` (`src/page-title.ts`), which writes the product's name from the one constant the root's title uses too, or, for a page about the Organization, `memberPageHead` with the route context `_member` gives. A list or form inside the shell takes its heading's words; the pages without the shell are titled by what they are for, "Sign in", "Set up" and "Invitation", whatever their heading reads. A job is titled as its heading names it, by its Custom ID or else its ID, from the cache its loader warmed, and a Batch by its ID. A page that could not be read keeps its name, as a list or the invitation page does; a job that could not be read is titled by the ID in its address. A page the route's load puts in place of another carries its own heading: "Page not found", "Job not found", "Batch not found", or "Organization access" for an account that is no member. A title is set when a route loads, so a job that a later read finds deleted or missing keeps the title it had. The product alone is the title where no page's applies: on a signed-in page whose session could not be read, and on a page opened from another while it shows that it is loading. A page whose loader only fetches hints, as Submit a job's limits, has its title at once.

Sentences that explain are `p.prose`: 15px, at most 72 characters a line. `p.note` is a small line of supporting text. In a field, the note gives a hint above the control. Text and times flow together so punctuation sits against the preceding word or time. A note with a mark spaces it beside the sentence. `p.note.is-unknown` says, with the unknown mark, that what is beside it cannot be confirmed.

`ul.plain` lists items one under another, without bullets, as several values of one fact.

### Empty

A list with nothing in it says what belongs there and the way to it: Solid UI's `Empty` (`src/components/ui/empty.tsx`), centred, holds an `h2` naming what is missing, "No … yet" where nothing has come so far, as "No API keys yet", a `p` that says how it comes, and a `p` with the way on only where the head does not already have it. Jobs and Batches show the empty heading while the Runner list is unknown. Once it answers, suggest adding a Runner or using the submission action in the page heading. A list its filters leave empty and a page past the last keep their own words, "No job matches these filters" and "No older jobs" (`src/components/ListEnd.tsx`).

```tsx
<Empty>
  <h2>No jobs yet</h2>
  <p>Jobs run on Runners, and no Runner is connected to this hub.</p>
  <p>
    <Link class="stands-alone" to="/runners">
      Add Runner
    </Link>
  </p>
</Empty>
```

### A page without the shell

Sign-in, setup and invitation links can be opened before signing in. They have no bar. Such a page is `main#main.page.is-alone`: one narrow column under the mark. An invitation can name the Organization in its heading and its button. Long names and email addresses wrap within the column.

```tsx
<main id="main" class="page is-alone">
  <BrandMark alt="" />
  <h1>Sign in to Elflodge</h1>
  <form class="fields">…</form>
</main>
```

The mark's `alt` is empty here because the heading names the product.

### A page that failed or was not found

The router shows `DefaultCatchBoundary` in place of a page that failed and `NotFound` in place of one that does not exist (`src/components/`). An address no page has is a page inside the shell (`src/routes/_signed-in/$.tsx`), so a member keeps the bar there, and someone signed out signs in first, as at any other page. Both are a `FallbackPage`, which takes a heading and what goes under it. Inside the shell it is a page like any other, its heading in `div.head`. Outside the shell, as when the session could not be read, it is a page without the shell. The way on from a page that stands in for a missing one, such as the list it belongs to, is an `a.stands-alone` in a `p.prose` under what it says.

```tsx
<FallbackPage heading="This page could not be shown">
  <Notice role="alert">{asError(props.error).message}</Notice>
  <p>
    <Button onClick={() => router.invalidate()}>Try again</Button>
  </p>
</FallbackPage>
```

What failed is said in an alert notice above "Try again". A read that fails says what could not be read, then the hub's words where it gave any: "The session could not be read: …". `readFromHub` (`src/api-client.ts`) names the failed read for both Better Auth and oRPC.

### Fields

A plain form uses `form.fields` to stack fields up to 24rem wide, with the button at the start of the last line. A checkbox with its words is one `label.check`. A form for multiline editing, such as writing a job's input or a JSON Schema, uses `form.fields.is-wide`, up to 44rem wide, like the Runner command dialog. Its textareas take the full width and its one-line fields keep the plain form’s 24rem.

Use `Field` (`src/components/Field.tsx`) for a single control. Inside `div.field` it draws the label, an optional hint as `p.note` (pass `undefined` when absent), the control and, when refused, the reason as `p.field-error`. The error mark and words are small and in the failed colour. Several reasons appear on separate lines.

Put the control directly inside `Field`. UI SDK’s `FieldLabel` names it and focuses it when pressed. A `FieldDescription` connects the hint and a second one connects the refusal, in reading order. The control carries `aria-invalid="true"` only while a refusal stands. The browser still blocks invalid submissions and shows its own validation bubble.

Use `Input` for a line of text and `Textarea` for several, from `src/components/ui`: UI SDK's parts with Solid UI's classes. Use `FieldControl` for a native number or date input, which it renders by default, with `class={inputClass}`, and give it `render` for a native select, as `NativeSelect`, to keep the browser’s picker and spinner. Passwords also use a native input through `FieldControl` so the typed value stays out of component state. A native field outside `Field`, as in a draft record's row, takes `inputClass` or `textareaClass` too, so every field has one look. Supply `name`, `required`, `disabled`, `readonly`, constraints and autocomplete on the control as needed. Give a starting value with `defaultValue`, or `defaultSelected` on a select option, so an update to field state preserves the member’s edits.

A unit goes in the label through `unit`, as `span.unit`. Say “Optional” in the hint. Required fields carry no mark. For several controls under one legend, `FieldGroup` uses UI SDK’s `FieldSet` as `fieldset.field`, with a `FieldLegend` and descriptions for the hint and refusal. The set carries `aria-invalid="true"` while refused and `tabindex="-1"` so it can receive focus. A caller’s `class` adds its variant. In a filters row, pass `class="filter-field"` to put the label beside the control. Filter fields take no hint.

```tsx
<Field
  label="New model budget"
  unit="USD"
  hint={`Cost so far ${USD_THRESHOLD.format(props.job.usage.cost.totalUsd)} USD, est. The new budget must exceed this cost.`}
  error={fields.refused("modelBudgetUsd")}
>
  <FieldControl
    class={inputClass}
    name="modelBudgetUsd"
    type="number"
    required
    min="0"
    step="any"
    readonly={fields.pending()}
  />
</Field>
```

Place refusals by the hub's locator. Never match the hub's words or guess the field from the HTTP status. When a refusal locates an input that a control edits, pass the hub’s words to `Field` or `FieldGroup` as its `error`. After the descriptions have registered and Solid has flushed them to the controls, the first refused control or set takes focus unless the member moved on. The form alert shows any issues outside its controls. For a refusal without locations it shows the hub’s detail. When every issue has a field, the fields carry the whole answer. Keep the values entered. The submit button stays focusable through navigation and the form ignores further submissions while pending. Submit a job and Submit a Batch, whose success lands on what they made, make their submitted controls read-only while pending, as Resume does with its budget: an edit made then would be lost on success, and a refusal stays with the value it refused. A create that got no answer saying what the hub did leaves its ID possibly taken until a send under that ID succeeds or the page is left, whatever is edited meanwhile, since a refusal of a later send says nothing of an earlier one. When the ID was made, the page writes it into the empty ID field (the Batch ID, or Submit a job's Custom ID), so there is one case: the field holds the ID that may be taken, an edit of another field keeps it, and another record takes a deliberate change of the ID. While the field holds such an ID, the alert adds under the hub's words, the ID a link to what the hub holds under it: "The hub may already have a job under this Custom ID: <ID>. Submit again to find out: if it was made, the same values return that job and changed ones are refused at Custom ID. To submit another job, change the Custom ID or clear it." Submit a Batch, where the hub refuses a changed agent, Label or breaker at the Batch ID and a changed job at its Custom ID, one such conflict refusing the whole request, and otherwise keeps every job the Batch has and adds those with a new Custom ID, says: "The hub may already have a Batch under this Batch ID: <ID>. Submit again to find out: the same values return that Batch. If it was made, a change here does not edit it: a changed field is refused at Batch ID, a changed job at its Custom ID, and the Batch keeps every job it has and takes any job with a new Custom ID. To submit this as another Batch, change the Batch ID or clear it." Once the member changes or clears that ID, the alert says instead "The hub may already have a Batch from an earlier submission: <ID>. Submitting now goes under another Batch ID and leaves that one as it is." (a job and another Custom ID, on Submit a job; with several IDs, "…leaves those as they are."), and typing the ID back brings the first words back. While the field holds one such ID and others are possibly taken too, the others follow its words: "The hub may also have a Batch from an earlier submission: <ID>." Each ID is a link that opens in a new tab, "(opens in a new tab)" after it in the sentence: it is the one kind of link that does, since the member follows it to look before sending again, and leaving would lose the draft. The link is the read of that record when the member wants it: the page reads nothing by itself, not even a preload when the link is focused or hovered, since a record not found does not prove that the create will not still land. While any ID is possibly taken, everything else the page says is about this try or this page: a later stop or failure says this try did not send the Batch rather than that none was created, Remove all says that a Batch the hub may have keeps its jobs, and the leave dialog says the hub may have it.

The agent a job runs is one set of fields on Submit a job and Submit a Batch, `AgentFields` (`src/components/AgentFields.tsx`): Instructions, Output schema, Model budget and Run timeout, with hints for one job or for each job of a Batch, the field each page puts after Instructions and after the schema (the Input, the Custom ID or the Batch ID), and `agentOf` to read them. The hub's limits fill two hints from `src/job-limits.ts`, kept apart so that a route's loader, which every page loads, can start the read without the fields. Labels are `LabelFields` (`src/components/LabelFields.tsx`): key and value pairs as draft records, then Add a Label. The browser refuses a repeated key at that key; the hub's refusal at `labels.<key>` stands at that Label's value until the value is edited or its row removed, while other rows come and go, and a refusal of their count stands until the count fits. What a page that sends a draft keeps, the IDs possibly taken, whether a create is on its way and the leave blocker, is `createDraftSubmission` (`src/components/DraftSubmission.tsx`), with `EarlierWords` for the alert; the words while the field holds a possibly taken ID are the page's own, as a repeat does different things to a job and to a Batch.

A group that takes files, as the Jobs of Submit a Batch, is a `FieldGroup` in UI SDK's `FileInputDropzone`, inside its `FileInput`. While files are held over it the zone carries `data-dragging`, and the group shows a dashed outline on the raised ground, with `p.note.drop-note` saying what dropping does in place of the note after it. The stylesheet shows and hides that note rather than the page rendering it from the zone's state: a note taken out from under the pointer as the drop ends the drag leaves the drop to no zone. Only files count, and while the form is pending the group takes none: a drag that begins then shows no outline, and one already over the group when the form becomes pending keeps its outline until it leaves or drops, and the drop is refused. The group keeps its own Add files, the way by keyboard: `FileInputTrigger` rendered as UI SDK's `Button`, disabled with `focusableWhenDisabled` while the form is pending, so it keeps the focus it has, which the part's own disabled trigger loses. The zone also takes files pasted while focus is anywhere inside the group: on Add files, Add a job, Remove all, a row's Custom ID, Input or Remove, or the group itself after a refusal. A paste with focus elsewhere on the page is the browser's own, and a paste of text alone is never taken, but files on the clipboard win over text pasted with them: a paste into a row's Custom ID or Input that carries a file adds a job for it and inserts no text (vercel-labs/ui#1039). While the zone is on the page, a file dropped outside it is refused rather than opened by the browser, also while the form is pending. A dropped folder adds a job for each file in it and its subfolders, skipping `.DS_Store`, `Thumbs.db` and `desktop.ini`. `FileInput` reads such a drop up to 1,000 files, files dropped beside the folder counted too, and says nothing when it stops there (vercel-labs/ui#1040), so when a drop gives that many and a file from a folder is among them, the page says "A dropped folder is read up to 1,000 files, so some of its files may not have been added." in a `p.note` under the group's buttons, and adds it to the announcement. The note rests on the part's limit, not on a refusal: it holds nothing back from Submit, and goes when a row is next added or removed. A folder the read never reached, as when 1,000 loose files come before it in the drop, is left out without the note. Each choice, drop or paste adds a job for each file, the same file chosen again included: the `FileInput` holds no files, as it gives each change's files to the rows and cancels the change, which also leaves unsaid its own count of files accepted. The list says what it added or removed through UI SDK's `announce`, as "2 files added as jobs 3 to 4.", with how many of them cannot be sent.

A send of several steps, such as reading files, uploading them and creating the Batch, shows `div.sending` under the form's controls: the step as `p[role=status]`, a `Progress` bar and the figures in words, such as "Uploaded 6 of 14 files, 1.3 MiB of 4.1 MiB." Each step names what is happening: "Reading the files", then "Uploading the files the hub does not hold" from the question to the hub of which contents it holds, its figures appearing once the hub has answered, then "Creating the Batch…" from the moment the create is sent, for every send. A step with nothing to do, such as reading when no job has a file, is not shown, the page's own quick check of the request shows nothing, and a step with no figure to give, such as creating, shows its words alone. Stop stands beside Submit in `div.controls` while the step can be stopped. The step and its figures show as the send goes, while the form is pending.

Checkboxes of one kind, such as one resource's permissions, are a `fieldset.check-group`: its `legend`, then the `label.check`s on a line that wraps.

A read-only field, as a pending form holds them, shows its value on the muted ground within its edge. It remains available for selection and password managers.

Use the browser's own validation (`required`, `type`, `minlength`, `pattern`, `min`, `max`) to refuse early what the hub would refuse. A field must not refuse what the hub accepts. Where it accepts more, as `type="email"` does, the form places the hub’s refusal by its location. Do not use `maxlength` because it cuts what is typed or pasted. A limit the contract states may be checked at submit with native validation, and a limit it does not state is the hub's to refuse. A form may also check its request against the contract's schema before sending, and place the issues as it places the hub's, by location; Submit a job and Submit a Batch do. Text that must parse first says so at its field: the Output schema's JSON that does not parse is refused with "Not valid JSON: " and the browser's message. A number control is read with `valueAsNumber`, so every spelling the browser accepts, such as `.5`, reaches the check as the number it is. `src/form.ts` holds what more than one field takes: `NEW_PASSWORD`, the shortest password that can be set, and `GIVEN_NAME`, which refuses a name of white space alone.

### Notices

One sentence the reader must not miss, in Solid UI's `Alert`, a box with an icon before its words (`src/components/Notice.tsx`). An `alert` says what failed or was refused, its icon an exclamation in a circle and its words in the destructive colour; a `status` says that something was done, its icon a tick in a circle. A notice is at most 60rem wide, with room under it. A form's answer is a notice above its button. Several refusals joined by line breaks stand on lines of their own. When an action removes its focused control, the notice can take focus: pass `focusRef` to focus its element after rendering. This gives it `tabindex="-1"` so it stays outside the tab order.

```tsx
<Notice role="alert">The new password and its confirmation differ.</Notice>
<Notice role="status">Your password is changed.</Notice>
```

which draw

```html
<div data-slot="alert" role="alert" class="…">
  <svg aria-hidden="true">…</svg>
  <div data-slot="alert-description">The new password and its confirmation differ.</div>
</div>
```

### Buttons

A button is Solid UI's `Button` (`src/components/ui/button.tsx`), UI SDK's Button with Solid UI's classes, in one of four variants. `outline` is an ordinary control. `default`, filled with the primary colour, is the one action a page or form exists for; a page has at most one. `ghost` is words alone, for a control in the bar or in a menu. `destructive`, its words in the destructive colour on their own tint, is a destructive control and the button in a dialog that confirms it. A UI SDK part that renders its own button, such as a dialog's trigger or its Close, takes the same look from `buttonVariants`.

A button that waits for the hub uses UI SDK's `Button` (`@ui-sdk/solid/button`). While a Button's click promise is pending and the pressed button stays mounted, it keeps focus, ignores another press and announces the wait after a second. A pending button keeps its look while it waits. A keyboard press keeps its focus ring while the button is on screen. A route can replace a retry button during the read. A form’s submit uses `type="submit"` and takes `disabled` from the form’s pending state, as do its draft-editing buttons. Disabled with `focusableWhenDisabled`, it keeps its place in the tab order with `aria-disabled`, and UI SDK's `data-disabled` gives it muted colours rather than the half opacity of a native `disabled`, which would fade its focus ring too. Submit a job, the invitation form and form dialogs show “Working…” in a status paragraph. Batch submission reports its current step. A changed filter shows its loading view when its read is slow. Setup, sign-in and change password mark their submit button unavailable without a wait announcement. Apply and Show do the same when the query is unchanged.

A page's one action that leads to another page is a link drawn as a button, with `buttonVariants`, so it can be opened in a new tab and follows the same loading policy as other links. It takes the button's size, edge, hover and press, and no underline (rule 1); as `default` it is filled.

### Dialogs

A destructive control opens a modal dialog that says what it ends and whether that is final, and acts only on its confirming button, which names what it acts on. The keeping button comes first and has the focus, so a stray Enter keeps. It reads "Keep it", "Keep them" or "Stay". UI SDK's dialog opened by touch from a Trigger part, as `ConfirmDialog`'s is, focuses itself instead, as UI SDK does, so that no on-screen keyboard appears; a stray Enter comes from a keyboard. Remove all and Leave, opened from code, focus the keeping button on touch too. Its keeping button stays focusable while the request runs, so a member who moved there stays there when a refusal appears. Closed without acting, UI SDK's dialog returns focus to the button that opened it, or, when a read has withdrawn that button meanwhile, to the nearest control that remains, as UI SDK does; after a press on a button exposed beside the dialog, that button is where focus returns.

On a list of records, as on Runners, API keys and the Organization's members and invitations, and for a record's own controls, as on a job's page and a Batch's, the dialog is `ConfirmDialog` (`src/components/ConfirmDialog.tsx`), UI SDK's alert dialog with `role="alertdialog"`. There is one for the list, outside it and its empty state, opened by a destructive `AlertDialogTrigger` in each row that carries the record and the words it was shown with; on a record's page, one for its controls, outside every part a read can switch, opened by each control's trigger: a job's carry the action as the payload, a Batch's Cancel the counts of unfinished and status-unknown jobs taken at the press. The row's button tells a screen reader that it opens a dialog, and the page does not scroll behind the open dialog. The dialog renders into the body, beside the page's root, so what is beside it when it opens is inert, except the live regions present then, such as a notice, and what holds them: an element whose `aria-live` is other than `off`, one with the role `status`, `alert` or `log`, and an `output` element; with an earlier notice showing, content a read renders later can be exposed beside the dialog, and pressing a row's button there leaves the dialog on its record. Focus moves to that button, and while it keeps focus, a later success leaves focus there rather than on the notice. On a job's page its status region is one, which keeps the page's main out of the inert set, so the record's controls' row holds none: inert whole, it keeps a control a read renders there later from being pressed. Under an open dialog the page's status region keeps announcing: the dialog tells that the action was withdrawn, the page the new status. When a read drops the record while its dialog is open, the dialog stays and still names it, and confirming ends on "already gone". When a read takes the action away, as when the job ends or a cancel is asked elsewhere, a sentence saying so replaces what the action ends, and the confirming button keeps the focus and does nothing. What a read changes in the dialog's explanation is announced, but not while its request runs; a figure that moves with every read, such as a Batch's count of unfinished jobs, stays as it was at the press. Confirming shows "Working…" in the body at once; the confirming button keeps the focus and takes no second press, the keeping button keeps its words and stays focusable but is marked disabled and does nothing, and Escape does nothing until the hub answers. A screen reader hears "Working…" after a second. Success shows the page's notice and starts reading again what the action changed, then closes the dialog with focus on the notice, scrolled into view; nothing the dialog or the notice shows waits for those reads. On a list the notice is the list's own; on a record's page it is the record's status, or the deletion notice. A refusal, an answer with a 4xx status, shows in the open dialog, the hub's words alone, since the heading names the record, except where the hub's words are about another case, as Better Auth's for a non-owner removing an owner, which are about leaving, and the page says "Only an owner can remove an owner.", with focus on the confirming button for a retry, unless the member moved to the keeping button while the hub answered, where focus stays. On a list, after a 404 the dialog reads the list once to learn whether the record is already gone, and shows the hub's refusal if that read fails or goes unanswered for 30 seconds. On the Organization page Better Auth answers a missing record with a 400 and a code: after "Invitation not found" the invitation is already gone, with no read, and after "Member not found", which also answers a reader who is no longer a member, the dialog reads the members once to tell which. On a job's page, a read of the job that answers 404 replaces the page, the dialog with it (Job page); on a Batch's page, a read that answers 404 shows the failed-read notice beside the Batch as last read, and an open Cancel stays. Any other failure, as when the hub has not answered after 30 seconds, answers with a 5xx or answers what the dashboard cannot read, says: "The dashboard could not confirm this was done. Check before trying again." The dialog can then be left.

On the Organization page, Remove, Leave and Revoke ask this way, Remove with "Keep them" and Leave with "Stay". There a read that no longer lists the member, or no longer offers the control, withdraws it, and the dialog says why in the page's words, such as "You are now the only owner, so you cannot leave or change your own role."; "already gone" is for a record found gone when confirmed. Revoke is withdrawn only when the reader may no longer revoke the invitation, as when they no longer manage invitations or, no longer an owner, it grants owner ("Only an owner can revoke an invitation to be an owner."): the list leaves out an invitation accepted, revoked or expired alike, and an invitation that expires under its open dialog can still be revoked, as the hub allows. When a refusal and a read's withdrawal say the same, as "Only an owner can remove an owner." can, one copy of the sentence shows at a time and it is said once, by the refusal's alert: a withdrawal that arrives while the request runs shows it silently in the explanation, and the refusal then moves it to the alert. The withdrawal still disables the confirming button. A refusal starts reading again, beside it, the lists that can tell why. While Remove runs, the links in its explanation are disabled, in place, so its answer is not left behind. Once Leave is done the page shows only its heading and the notice "You left …", with focus, until the session is read again and the page is replaced by "Organization access", whose heading then takes focus; the bar still names the Organization meanwhile.

A form that writes to the hub from a dialog, as Create key does, is `FormDialog` (`src/components/FormDialog.tsx`), UI SDK's dialog with `role="dialog"`, for a focused task over the page, rendered into the body as `ConfirmDialog` is and opened by a `DialogTrigger` with its controller. On a job, Resume is a trigger when the budget is spent and a direct button otherwise. It holds an ordinary form, sent through `createFormAction` once the browser's validation passes; its footer has Cancel (Close for Resume, since Cancel on a job's page cancels the job), then the submit button, filled, which names what it does. Once sent, it cannot be left by its own means until the hub answers, as a confirmation cannot, though leaving the page still leaves it: "Working…" shows in the body, a status a screen reader reads; the submit button keeps the focus and is marked disabled; Cancel keeps its words and stays focusable but is marked disabled and does nothing; Escape does nothing; and another press, or Enter in a field, sends nothing more. Each form makes its text fields read-only from the dialog's pending state, as Create key does with its name. A press outside the dialog never closes it. Create key and Resume wait on the API client’s 30-second deadline. Rename, Invite and Change role pass a 30-second timeout to each Better Auth call, including the members read after “Member not found”. A call the hub does not start to answer within that time ends. A body that stalls after its headers still holds the dialog. Session and list refreshes run in the background. A refusal, an answer with a 4xx status, shows at the refused field or in the alert. The refused field takes focus unless the member moved to another visible control while the hub answered. Editing the field clears its refusal. Any other failure, whatever issues it carries, shows in the alert in a confirmation's words, since the write may have been done; Create key then reads its list again, so a key that was made shows behind the dialog. What the hub answers with, such as a new key, takes the form's place in the same dialog: its own heading, the answer, and Done, with focus on the answer's Copy button, which its note describes, since the new heading is not announced while focus is in the dialog. Escape then closes it. The answer is held only while the dialog is open: closed and opened again, the dialog shows an empty form.

Add Runner opens with focus on the dialog so reading starts at the instructions. Its optional “Create a registration key” button takes no input. It runs the request in the body, and the answer updates the command in place. While the hub answers, Close stays focusable and disabled, Escape does nothing and the documentation links stay links, marked unavailable and outside the tab order, and the button shows its wait with “Working…” beside it. UI SDK announces that wait after one second. If a session read withdraws key management, the button keeps its focus and its pending request. Its refusal stays visible, and only a manager can retry. Success focuses Copy the command. Its description includes the shown-once note and explains that the shell may save the registration key in its history. Closing discards the key and returns focus to Add Runner. The page behind the open dialog does not scroll. The registration status announces a changed name or short ID and stays quiet on heartbeats. On the Runners page, the list and its empty state share one container outside any notice, so a new Runner’s Remove stays inert even when an earlier notice is live.

Rename and Change role close on success and focus the page’s notice, scrolled into view. Submitting the role the member already has closes the dialog and returns focus to its trigger. If the reader loses management access, an open Rename or Invite explains why it is unavailable and disables submit. One Change role dialog serves the roster. Its trigger supplies the member, and a fresh roster supplies their current role. A changed role replaces a draft based on the old one. If the member has left or the reader has lost permission, a polite live region above the fields says why. A reader the roster no longer lists at all is left to the session read, which replaces the page. It is silent while the request runs. The submit button stays focusable and takes no press. Invite places the hub’s two address refusals at Email. Its answer names the address and focuses Copy, described by the instructions for sending the link.

Solid UI draws the dialogs: a rounded box on the popover ground, centred over a faint, blurred scrim, scrolling when its content exceeds the window. A confirmation is 24rem wide at most, and a form dialog too unless it is wide (`wide` on `FormDialog`, `sm:max-w-2xl` on the content), with room for the Runner command or the Create key form. The heading is the part's title, the body `.dialog-b`, and the buttons are in the part's footer: `AlertDialogCancel` in a question, with `AlertDialogAction` where confirming sends nothing (Remove all, Leave) and, in `ConfirmDialog`, which waits for the hub, UI SDK's Close part rendering a `Button`; the confirming or submit button last, beside the others on a wide screen and under them on a phone. A long name in the heading or a button wraps inside the dialog. An alert dialog fades and grows in and out. A dialog has no motion: UI SDK keeps a closing part on the page until every animation in it has ended, an entrance still running included, and a dialog can hold a key shown once, which must be gone from the page once focus is back on its trigger. For the same reason, transitions and animations stop on descendants of closing dialog content. In `ConfirmDialog` its description part holds the body's paragraphs with `display: contents`, so they stay the body's own; it is still the explanation's live region, which Chromium exposes. In Remove all and Leave, whose body is one paragraph, the description part is that paragraph, `p.dialog-b`.

```tsx
<ConfirmDialog
  controller={confirmRemove}
  heading={(runner) => (
    <>
      Remove <span class="mono">{runner.name}</span> <span class="sid">{runner.sid}</span>?
    </>
  )}
  confirm={(runner) => `Remove ${runner.name} ${runner.sid}`}
  act={remove}
  notice={() => notice}
>
  {() => <p>Its key stops working and its connection is dropped at once.</p>}
</ConfirmDialog>
```

Leaving a page with a draft not yet sent, as on Submit a job and Submit a Batch, asks first (`LeaveDialog`, `src/components/DraftSubmission.tsx`), in UI SDK's alert dialog with `role="alertdialog"`, rendered into the body as `ConfirmDialog` is. The router's `useBlocker` holds the navigation, a link's or Back's, and the dialog is open while the blocker's status is `blocked`. It says what leaving loses, with "Stay" first and focused and a destructive "Leave the page", a Close part whose value lets the navigation go on. Stay or Escape resets the blocker and keeps the page, with focus back where it was; asked from a link in the account menu, the menu closes, and Stay or Escape returns focus to the menu's button; a change of fragment alone, such as the skip link's, is not leaving. A create that succeeds while the dialog is open resets the blocker, which closes the dialog at once, while the page still loads what it made, and the member lands there. Once the member chooses to leave, what this try has not yet sent stops before the navigation goes on, as the page may stay while the next one loads, and the answer to a pending request no longer takes them to what it made. From the moment a create is sent, which a progress step does not decide, and while an ID is possibly taken, the dialog says instead: "The hub may already have a Batch from this page: look for it in Batches before submitting it again." (a job and Jobs on Submit a job). While an ID is possibly taken it asks even when nothing is left to lose, and then does not say what leaving loses. Its description is a polite live region, so words that change while it is open, as when a create is sent, are heard; the heading's own change is not announced. Closing the tab or reloading gets the browser's own question, except when the document is being replaced after a sign-out or a change of member.

Remove all on a list of draft records asks first too, in UI SDK's alert dialog: "Remove all 7 jobs?", saying what removing loses, with "Keep them" first and focused and "Remove 7 jobs". Keeping, or Escape, returns focus to Remove all, also when the press did not focus it, as a click does not in Safari. The button asks through UI SDK's `createConfirm` and removes the rows once the dialog has closed: the list announces "All 7 jobs removed." and focus moves to Add files. The dialog renders into the body, outside the page's form, so none of its buttons can submit it. The Jobs group holds no live region: a question leaves the live regions present at its opening, and what holds them, out of what it makes inert, so the group is inert whole while either question is open, and a file dropped on it then adds nothing. It is not `ConfirmDialog`, whose confirming button runs a request and waits for the hub's answer, as removing rows sends nothing.

### Mono

`.mono` sets in the mono what a person might copy or compare where no element (`code`, `kbd`, `samp`, `pre`) says it is, such as the member's email address in the account menu:

```tsx
<span class="mono">robin@example.com</span>
```

`span.sid` is a short ID, small and quiet in the mono, beside a name that can repeat, such as a Runner's host name. A Runner's short ID is the first eight characters, or as many more as tell it from the others listed (`src/short-ids.ts`). A job's short ID is an ellipsis followed by the last eight characters, such as `…3f9a2c1b`. Jobs created together share their UUIDv7 prefix. The ellipsis tells the reader where to look in the whole ID, given in its title.

An address, a host name or a file name shown as data always goes in the mono; a field where a person types one keeps the sans. A field that holds code, such as a JSON Schema, is in the mono. The sans draws a full stop close into a round letter beside it, which suits the end of a sentence and closes up `pine.example`.

### Times and figures

`src/format.ts` writes them with the platform's `Intl` in British English, for every reader: a date day first, "18 Nov 2026", and a time on the 24-hour clock, "15:41", which no reader takes for another day or hour, and a figure as "12,279". Being fixed, the widths a page is laid out for hold.

- **An instant** is an `Instant` (`src/components/Instant.tsx`): a `time` element whose `datetime` is the exact instant in UTC, showing it in the reader's own time zone, by default its day and time (`DATE_TIME`). Its `title` gives it in full, to the second and with the zone (`FULL`). A zone's abbreviation or offset is true of one instant only, so it is never said for more than one. A page that lists instants names the reader's zone once, in a note line above the list, by the name that holds all year: "Times are in United Kingdom Time." `timeZoneNote()` in `src/format.ts` writes that sentence with Intl's `longGeneric` name; where that name is an offset, as for UTC, it uses the short name: "Times are in UTC." Column heads and folded labels name no zone: "Created", "Expires", "Time". An instant alone, with no note on its page or in a part the shell shows everywhere, carries its own short zone, `format={TIME_ZONED}`: "15:41 GMT" in January, "15:41 BST" in July. An invitation shows its expiry date and zoned time with `DATE_TIME_ZONED`, for example "22 Nov, 15:42 UTC". The year is omitted because the invitation lasts 48 hours. An instant alone on a page that has the note carries none.
- **Last contact** gives the elapsed time in one unit at the read that reported it, then the instant to the second. On the same local day it reads "41 sec ago, at 03:49:02" (`TIME_SECONDS`), and on another day "3 days ago, 16 Nov 2026, 03:42:10" (`DATE_TIME_SECONDS`). A failed read and the last successful read also use `TIME_SECONDS` when the page names the zone.
- **A count**, of tokens or of jobs, is written with `formatCount`. The unit is not part of the figure: it goes in the column head, or after the figure in `span.unit`.
- **An amount in US dollars** is written with `formatUsd`, to four decimal places or at most two significant digits, whichever gives more precision. Its budget uses `USD_BUDGET` with the same rounding and a minimum of two decimal places. A figure a member types against, such as the cost a new budget must exceed or the hub's default and largest budget in Submit a job's hint, is exact, with `USD_THRESHOLD`.
- **A size in bytes** is written with `formatBytes` (`src/format-bytes.ts`, apart so that only the pages that write sizes load Effect's `ByteSize`) in the binary units the contract states its limits in, the unit chosen by the size, to one decimal place without a trailing zero: "614 B", "1.3 KiB", "146 KiB", "16 MiB", as the contract's refusals write its limits.
- **A figure past its limit**, among the facts a form shows before Submit, is `span.is-over`: the error mark and the figure in the failed colour, with the limit and how far past it in words, "16 MiB of at most 16 MiB, 100 B over", "each at most 100 MiB, 1 file over". The mark is not read, and a rounded figure can hide a small excess, so the words say it.

```tsx
<p class="note">{timeZoneNote()}</p>
<Instant value={job.createdAt} />
```

`.num` sets a figure in the mono and aligns it right. In a column head it stays in the sans, and a `span.unit` in the head goes on its own line under the name.

A Runner's model has its thinking level beside it in `span.unit`, such as "thinking low".

### Records table

Records that each have a page of their own, such as a list of Batches, are a `table.records`: one ruled line a record, its identifier first. The identifier's cell is `td.is-id` holding an `a.cut` to its page; the identifier column takes what the others leave and cuts its value at its end, the whole value in the link's `title`. Every other cell carries `data-l`, the name of its column and, where the head has one, its unit, such as `data-l="Cost, USD"`. Above 640px the cell keeps its value whole, except for lists of permissions, which can wrap. The identifier's link is a target of its own: 24px tall, and 44px at 640px and below or with a coarse pointer. The caption names the list; where the page heading already does, it is `.vh`, hidden but read.

```tsx
<table class="records" role="table">
  <caption class="vh">Batches</caption>
  <thead role="rowgroup">
    <tr role="row">
      <th scope="col" role="columnheader">
        Batch
      </th>
      <th scope="col" role="columnheader" class="num">
        Jobs
      </th>
    </tr>
  </thead>
  <tbody role="rowgroup">
    <tr role="row">
      <td role="cell" class="is-id">
        <Link to="/batches/$id" params={{ id }} class="cut mono" title={id}>
          {id}
        </Link>
      </td>
      <td role="cell" class="num" data-l="Jobs">
        {formatCount(jobs)}
      </td>
    </tr>
  </tbody>
</table>
```

A record with no page of its own, such as an API key, has its identifier as a `span.cut`, and may end with its one action, such as Revoke, in `td.is-act`, whose column head is `.vh`. A table of short values such as API keys uses `.records.is-narrow` to keep the name near its values, up to 64rem wide. Its name column takes a fifth of the table, leaving room for the permissions. An absent name reads "Unnamed" in the secondary sans (`.unnamed`).

At 640px and below a record is a block: its identifier on a line of its own, then one value per line. Its name and unit, from `data-l`, take the first 7rem. A long value wraps in the space beside its name. The action in `td.is-act` starts its line, as a value does. The folded cell label has an empty text alternative because the column head already names the value. The column heads are hidden but still read by the declarations `.vh` has, repeated in the table's rule, since a class cannot apply at one width only. That layout drops a table's implicit roles, so the table states them.

Rows a form gathers before it sends them are draft records, `table.records.is-draft`: fields in the cells, each row ending with its Remove in `td.is-act`, and `.is-pairs` for two fields a row, as Labels. The layout is fixed, so a thousand rows lay out at once. The form is the one source of what is typed; the page keeps for each row only what the form cannot say, its kind, its file and what was told when it was added, and keeps its last reading of the form for the figures and the Custom ID checks, read once for each committed change: a field left (its `change`), rows or Labels added or removed, and Submit, which sends what it reads then. A keystroke does not reread the draft. Each field's `aria-label` names its row, as "Custom ID of job 3", since a column head does not say which row a field is in. Label rows use UI SDK’s Input, with the value cell rendered by Field. A draft job’s Custom ID and typed Input are native controls. Each keeps its row-specific name, its ID for Add and refusal links, and its reference to its own refusal paragraph. This keeps typing and adding rows responsive in drafts of up to 1,000 jobs. A row's refusal stands under its field as `p.field-error`, each problem once though a row's own words and the page's check can both name it. Once a send has ended, an alert counts and links the rows whose words stand now, by what stops them: what the page's own check or a row's own words find ("cannot be sent"), what the hub refused, and the files that could not be read or uploaded, each kind in a sentence of its own, so an edit, an addition or a removal changes it; the sentence about trying again after a failed upload stands only while such a row does. A refusal of the jobs as a whole, as for their count, ends once the rows are within the limits. Each link leads to the control that carries the words: the file's cell for a file the hub or the browser refused, could not read or could not upload, otherwise the Custom ID or the Input, whose description holds them. Ten links, then how many more: a choice of what an alert can hold. A file a row holds is `td.is-file` with `span.file`: its name as `span.cut.mono`, cut at its end with the whole name in its `title`, and its size. A refused file's name takes the failed colour, and its cell takes `aria-invalid` and `tabindex="-1"` so that a link can focus it. At 640px and below, a draft record folds to two lines at most: its number, the field that names it and Remove, then what it holds; two fields a row stay on one line with Remove. The heads of the first line stay in sight above the first row, as Job and Custom ID, or Key and Value, since a field in a row shows no label of its own; the head of the second line, "Input or file", is hidden, as what that line holds shows what it is, and the cells show no `data-l` names. Every field keeps its `aria-label` and Remove its name, so each control of a folded row is named without a head.

### Jobs list

`div.job-list-frame > table.job-list` gives each column a fixed width and the Job column the space left. Headers and cells share these classes in column order: `c-status`, `c-beside`, `c-job`, `c-batch`, `c-submitter`, `c-labels`, `c-runner`, `c-time`, `c-tokens` and `c-cost`. The last two headings give Tokens (so far) and Cost of budget (so far, USD, est.). The table, rows and cells have explicit roles because the narrow layout changes how they are displayed.

Each tier allows 15.375rem for the Job column and adds the fixed widths of its visible columns. These widths include 12px of end padding except on the last column. At the rendered mono size a 24-character Batch ID takes 176px of its 188px cell, and “1,402,118” takes 66px of its 80px cell. Larger token counts wrap. The frame's width sets the tier. Below 97.375rem Submitter gives way, below 86.875rem Tokens, and below 81.875rem Labels. Below 73.625rem each job takes two lines. The first holds the status and name. The second holds what stands beside the status, the Batch, the time and the cost in USD. The Batch takes the space left and gives way below 30rem when something stands beside the status. This follows the 480px breakpoint for ruled definition lists. At a 390px viewport the condition, time, cost and gaps can already fill the second line. Cost keeps its width even when empty. At 640px and below or with a coarse pointer, both lines are at least 44px tall and tapping either line opens the job. The Batch link opens its Batch.

Each job occupies a `tr.job-row`. Its name is its custom ID, set in the strong mono as `a.cut.mono.job-name`. Its title gives the whole name, and it opens the job. The Batch beside it distinguishes it on a wide list. On two lines the Batch may be cut, so a `span.sid` follows the custom ID in `span.cell-line`.

The Batch is a cut mono link to its page. On a touch screen its target is at least 44px tall. A Batch that gave way to the condition becomes visible on keyboard focus. A submitter's name wraps across the full column. Its kind follows inline in `span.unit`. A member's name is in the sans, a named key's in the mono, and an unnamed key reads "Unnamed" in the secondary sans.

`ul.labels.is-line` shows the first Label as a key, an equals sign and a value, cut to fit. The key (`span.lk`) and sign (`span.leq`) use the secondary ink. When more follow, `li.labels-more` gives their count, " more Labels" for assistive technology, and every Label in its title.

Each local creation day has a `tbody` headed by `tr.day-line`, with one `th scope="rowgroup"` spanning all ten columns. In the two-line tier the headings of the visible columns remain available to assistive technology, and each row keeps its cell positions. It reads "Created today, 19 Nov" or "Created 18 Nov", with the year only outside the current year. The heading’s `time` carries the local calendar date. The Time cell gives the latest event ("created", "started" or "ended") and its time. An unfinished job adds its age as of the last read in `span.age`. An event on a different day from the creation day gives its date and time, without an age. Tokens and cost stay empty until the job starts. The budget follows the cost in secondary ink in `span.of`, using the amount formats above. A larger cost or budget wraps within its column. On two lines the cost carries “USD, est.” in `span.unit-inline`, a no-break space between its two words so the unit stays on one line, and the budget gives way.

```html
<tr class="day-line" role="row">
  <th colspan="10" scope="rowgroup" role="rowheader">
    Created <time datetime="2026-11-18">18 Nov</time>
  </th>
</tr>
```

### Job page

`h1.subject` gives the kind in `span.kind` above the whole custom ID in the strong mono, wrapping at any character. On a missing job, `code.job-address` wraps the identifier from the address the same way. Whitespace in the custom ID is preserved. A deleted job or a name made entirely of whitespace uses the full job ID for its heading. The zone note applies to all times on the page.

`div.record-with-aside` puts the working record in `div.record-sections` and a ruled `dl` in `aside.facts-aside`. At 62.5rem and below the facts follow the working record. In the facts, `.selectable` selects the whole ID, Labels occupy one line each, and `span.sub` gives a second line. The Batch ID links to its page. The “its jobs” link follows on the same line, wrapping below a long ID, and applies the ID as a Jobs filter. A Runner’s name links to its record by fragment.

`div.job-status[role=status][tabindex="-1"]` holds the large status word (`.status-lg`), every condition in full, and the reason a failed or cancelled job cannot resume. Only applicable controls show. The buttons share a row in `.job-controls`. Below the row, each `p.note` names its control, flush left in button order. The button names its note through `aria-describedby`. While the hub answers a control, the other controls are disabled but stay focusable, and the status shows “Working…”, for the eye only. The pressed control or its dialog announces the wait. Pause and a direct Resume keep the focus while they run, and stay while their request runs even when a read withdraws them; they take no second press and are announced as busy. Their failure shows as the page's alert, in the words a confirmation uses, until the next control starts; success focuses the status. A Resume sent from the budget form keeps focus and shows its refusal in that dialog. Cancel and Delete open the page's `ConfirmDialog` (Dialogs), Cancel in every state that offers it, as it can end work in progress; its explanation says what Cancel ends, then whether that is final. A disabled Cancel stays while a cancel waits for its Runner, and a disabled Pause while a pause waits, each described by the status. Confirmed, the dialog closes with focus on the status or the deletion notice. With a spent budget, Resume opens a `FormDialog` for the new amount in USD. On success it closes with focus on the job’s status. The budget field is read-only during its request. It keeps and describes a refused amount and receives focus unless the member moved elsewhere. A member who moved focus to Close keeps it there. A conflict appears in the dialog notice. Resume’s note explains a spent budget or a lost journal. A Batch that is cancelled or being cancelled hides Resume. The status explains why, using the last successful Batch read. Polling can withdraw Resume while its budget dialog is open. A poll that finds the job can resume directly also withdraws the budget form, since sending the draft could lower a budget another member raised. The dialog keeps the entered value, explains why the form no longer applies, and keeps its submit button focusable and disabled. If a poll switches an idle Resume between the direct button and the dialog trigger while it holds focus, focus moves to the Resume that replaces it; focus held elsewhere stays where it is. When a poll changes which Resume is needed while a direct Resume's request runs, the pressed button stays until the hub answers. If the hub refuses and the button still held focus, the page's alert takes it, as when a pressed control has gone; focus the member moved elsewhere stays there. While a resume request runs, the part that started it stays mounted. If Resume has gone when the member dismisses the form, UI SDK returns focus to a nearby control, such as Delete after the Batch is cancelled. A confirmed deletion shows the bare record until the hub gives 404. When the job read answers 404, the not-found page replaces the job's page, an open confirmation with it, and has focus on its Jobs link. A successful Cancel sent before is still written when the hub's answer lands, as the newest fact: the job's page comes back, with focus on the body, until the next read. A Cancel the hub also answers with 404 leaves the not-found page.

`section.activity`, on the muted ground under a rule in the lamp's ink, belongs only to a running job whose status is known. Group its model call, tools and compactions by conversation. A paused, failed or expired read cannot establish that the job is still running. Each Events page that reaches the newest end supplies the whole job, including its status, usage and activity. Resume also checks cancellation in a separate Batch read. Following continues after a job ends so a resume or deletion shows. Reading earlier history leaves that record in place. Reading from Start before reaching the end, or a refused follower, returns the record to the job read. The activity panel needs a fresh job. The timeline’s live line also needs the journal’s end. The heading is “Latest activity”. Each activity line gives the time the Runner observed its change. A report can omit activity, so the last recorded report time and the Runner’s last contact belong in the job facts.

`.limits` sets each `.limit` beside the other or stacks them on a phone. A `.limit-value` gives the limit with its unit. A native, named `meter` in `.scale` measures cost against the lifetime budget. Its accessible value text carries the full cost even above budget. `.is-over` strikes the end tick when the limit is reached. For a running job with known status, the timeout meter estimates the seconds from the latest start, resume or Recovery through the last report. Mark both the count and the deadline as approximate. Show them only when the arrival read or a live arrival establishes when the current timeout began. A job that failed for exceeding its timeout keeps a full scale. The record uses the same amount formats as the Jobs list. The Resume dialog gives the exact cost a new budget must exceed. Cost, tokens and meters appear only after the job starts. “So far” applies while the job is unfinished or Resume is offered. Before the job starts, the heading is “Limits”. Deleting it then removes the section. A job deleted after it starts keeps its cost and tokens under “Usage”.

`section.output-or-failure` shows Output as indented JSON, or a wrapping failure message. Its `.output-or-failure-head` holds the heading and Output’s copy button. A `div.preview` holds the complete text in one `pre.code.text-preview` with its disclosure button. When the rendered text exceeds `--job-preview-lines` (eight lines), a button with `aria-expanded` and `aria-controls="output-or-failure-text"` switches between the preview and full height. Limit the text inside its padding to eight whole lines. The button says “Show all N lines” when there are more logical lines than the preview holds. Text that wraps past the limit uses “Show the whole text”, or “Show the whole message” for a failure. The button stands under the text in both states, where a reader reaches the end of what is shown. After it shortens the text, the page keeps the button in view.

### A job’s Events

The member reads from top to bottom. The first page holds up to the latest hundred Events. Earlier and later pages add to the loaded Events without gaps. Place `section.tl` below the working record in its column. On a narrow screen the facts precede it. The section stays on the page if its read fails and keeps the Events read successfully.

- In `.tl-head`, place the “Events” heading, the count in `span.read[role=status]`, and `.tl-choices`. “Expand all” opens every Event, including those that load later, so the browser’s Find reaches all the loaded text the filter shows; it then reads “Collapse all”. `fieldset.seg` has a visually hidden legend and two labelled native radios with “Everything” initially checked. The checked `.view-records` shows Runner records and errors. The filter and what is open stay set when paging or jumping.
- The `.events-edge-note` for earlier Events follows `.tl-head`; `nav.jump-row` follows it and stands directly above `ol.timeline`. A walk back changes nothing above its button: the head sentence and the timeout count use the Events of the arrival read and live arrivals only.
- Each edge box says whether earlier or later Events are missing. The hub pages by journal number. Event timestamps can fall out of order. Align the button to the top so a wrapping refusal grows downward. Show a paging or jump failure in a Notice at the edge it tried to read. Name the failed command and let the member retry it there. End the notice with a full stop when the hub gives no words. Keep paging and jump buttons focusable and disabled during a requested read and available during background polls. At the first Event the box keeps its height, says “There are no earlier Events.” and takes focus only if its button had it. The lower box also keeps its space when its button goes.
- The timeline reads forwards. The visible edge box anchors paging so “Show earlier Events” keeps its place and focus as earlier Events open below it. The labelled jump row reaches Start and Latest, plus moments and numbered Events on the loaded pages. Its `.jump-content` groups follow the kind filter. On touch screens the jump links and buttons have a 44px target in both directions and the wrapped lines have no extra row gap.
- Focus stays at the place on the screen where the reader pressed. If “Show later Events” had focus, it goes to the first added item the filter shows. A date line, gap line or run heading takes focus itself. An Event takes focus on its number. If the filter hides every addition, restore focus to the button, or to the list when the button goes. Paging leaves scrolling to the browser. The count says how many Events were added until the Events next change. Only a successful read can confirm the end. If following fails, the count describes the Events held and Latest retries from the last held Event. Keep Latest beside the failure when the journal is empty.
- In `ol.timeline`, each opening gets a `li.run-h` with its heading, recorded time, run ID and known models. A `li.run-gap` between a closing and a resume gives the previous recorded ending and the resume, each with its date and time. The hub can cancel a paused job without a Runner Event. A `li.day-line` separates local days.
- Each `li.ev` carries a linked journal number (`.ev-id`), time when recorded (`.ev-time`) and content (`.ev-body`). For example, `<a class="ev-id stands-alone" id="event-27" href="#event-27" aria-label="Event 27">27</a>`. Use `.rec` for Runner details, `.say` for message text and `.call` for tool arguments. On phones the number and time share a line with a 44px hit target extended around the number. The agent step’s `.ev-rail` gives its USD cost, tokens and model. Use the job’s amount formatter. A provider-billed cost says “USD”, and other step costs say “USD, est.”. The rail moves below the body on a phone. Messages keep the wrapping sans and code keeps the mono.
- An Event always shows what the agent said and every failure in full: the job’s failure reason and message, a model call’s error, invalid tool arguments and a tool’s error. A failed tool shows its error diagnostics, such as “Command exited with code 2”, or its output when it has no error diagnostic. Other diagnostics, including the path to a full output file, stay with the disclosed result. Everything else an Event carries folds behind one Solid UI `Collapsible`: thinking and tool arguments together, a tool’s output, the Output of a success that the page does not show above, and the whole record of an unfamiliar kind. A message to the agent, a compaction or a reset folds when it carries text. An Event with nothing to fold has no trigger. The trigger names the contents, such as “Thinking and bash arguments” or “Result · 66 lines”, with the Event’s number for assistive technology. It never includes the message, command or output itself. Opening the Event shows the whole payload, including any extra tool arguments, with no further control inside.
- A link to `#event-N` opens that Event: on arrival, on reload, from the page, and on Back or Forward. When it is not loaded, the page reads towards it, then scrolls to it and focuses its number unless the member has moved the focus. If the filter hides it, the filter returns to “Everything”. For an Event already shown, the browser and the router place the page, so Back restores the reader’s place.
- Mark a Runner record `.is-runner` and a failed Event `.is-error`, with words and the cross mark. Indent a known sub-agent conversation with `.conv-sub` and name it.
- Only `li.ev.is-live#latest` takes the lamp in the timeline. When the activity panel is shown and the loaded stretch reaches the live end, a single “Still running” line links back to the “Latest activity” heading. The filter keeps this line. A router link lets Back restore the reader’s place at the end. Keep `div.new-events[role=status]` mounted. While the timeline is in view, the notice sticks to its lower edge as a ground-coloured band across its column, with a rule above. A focusable marker named “End of Events” immediately after the list provides a destination when the live line is absent. Its visibility confirms that the reader has reached the end before arrivals are marked seen. Give the count and, when it carries a timestamp, the last arriving Event’s number and recorded time. The button reaches the first visible new number or the end when the filter hides every arrival.
- Above the record, `p.head-sentence` dates the current run and any Recovery seen since arrival. A Recovery can establish when the timeout restarted even if the run opening predates the arrival read.

Within the jump row, anchors reach loaded Events and buttons can request another page.

```html
<fieldset class="seg">
  <legend class="vh">Which Events</legend>
  <label><input class="vh" type="radio" name="event-kinds" checked />Everything</label>
  <label
    ><input class="vh view-records" type="radio" name="event-kinds" />Runner’s records and
    errors</label
  >
</fieldset>
<div class="events-edge-note">
  <div>
    <p>Earlier Events are not shown.</p>
    <button type="button">Show earlier Events</button>
  </div>
</div>
<nav class="jump-row" aria-label="Go to a moment of the job">
  <span>Go to</span>
  <button type="button">Start</button>
  <a class="stands-alone" href="#event-27"
    >Paused <time datetime="2026-11-19T12:30:00Z">12:30:00</time></a
  >
  <button type="button">Latest</button>
</nav>
```

The run heading is a list item. The arrivals band follows the list inside the section.

```html
<ol class="timeline">
  <li class="run-h" tabindex="-1">
    <h3>Run resumed <time datetime="2026-11-19T13:15:00Z">19 Nov 2026, 13:15:00</time></h3>
    <span>still running</span>
    <span class="sid">run 6a2e0371</span>
  </li>
</ol>
<div class="timeline-end" role="group" aria-label="End of Events" tabindex="-1"></div>
<div class="new-events" role="status" aria-atomic="true">
  <span><strong>3 new Events</strong> below.</span>
  <button type="button">Go to them</button>
</div>
```

### A job's status

The first cell holds the strong `span.status-word`. Its `s-*` class names the recorded status. Running takes the lamp text colour and its mark the running colour. When the status is unknown, both use the secondary ink and the word includes "(last recorded)" for assistive technology.

The next cell holds each condition in its own `span.beside`. "Status unknown" has the unknown mark and colour. The reason appears below the words in secondary ink in `span.condition-detail`. The title adds the full instant since which the status has been unknown. A pending control reads "Pause asked", "Cancel asked" or "Delete asked", with the request date and time in the same secondary text. Both details stay visible on the second line of a narrow row. A blocked job names its Batch pause or failure breaker, or says "Waiting for Canary". A failure reason appears as `code.failure-reason` in the failed colour, including in a failed Event. When a reason is unfamiliar, quote the hub’s word and follow it with “(unknown to this dashboard version)”. Keep the word beside its field: “Blocked:” introduces an unfamiliar blocker and “Status unknown” keeps its reason and time. Long words wrap within the available width.

```html
<td class="c-status" role="cell">
  <span class="status-word s-running"
    ><span class="mark mark-running" aria-hidden="true"></span>Running</span
  >
</td>
```

### Runner reference

`span.runner-ref` holds the Runner name as a cut identifier, its short ID, and the connection mark with "connected" or "not connected" for assistive technology. The abbreviation takes account of both the Runners list and the Runners on the page. The cell is empty before the job is placed or after its Runner is removed.

```html
<span class="runner-ref">
  <span class="cut mono" title="cedar">cedar</span>
  <span class="sid" title="a81b275d-965c-43b4-8328-b8b49ea83b64">a81b275d</span>
  <span class="mark mark-connected" aria-hidden="true"></span><span class="vh">connected</span>
</span>
```

### Filters

Jobs and Batches keep their applied filters in the address. Both use `ListFilters`. At every width, `div.list-filters` holds the Filters button, then the applied filters in words as a list named “Applied filters”, such as “Status: Queued, Running” and “Batch: march”, then Clear. With no filter applied it holds only the button. The words follow the address as navigation begins, before the list is read.

Filters opens Solid UI's `Sheet` (`src/components/ui/sheet.tsx`), UI SDK's modal dialog at the right edge, titled “Filter the jobs” or “Filter the Batches”. Its form is `form.sheet-b`, whose fields stack and scroll between the title and the footer with Apply. Both lists start with the status checks, a `FieldGroup` around `div.check-group`. Jobs adds Status unknown, Batch and Runner. Runner options with the same name include distinguishing short IDs. If an applied or drafted Runner is absent from the list, its option says “Runner ID” followed by its full ID, as do the applied filters. Batches adds Label key and Label value. A key with an empty value matches that exact Label. Show the applied value as a JSON string and preserve spaces, so `""` and `" "` stay distinct. Typing a value requires a key. Status selections use enum order so a different order in the address reads the same list.

1. The sheet starts closed on arrival, including at a filtered address.
2. Escape, Close or a press outside closes it, with focus back on Filters. Edits not yet applied stay for the next opening, as they do through list reads and paging, so the sheet's content stays mounted while closed.
3. Apply closes it once the browser's validation passes, before the list is read, with focus back on Filters. Edits made while that read is pending stay, as they do after Show on Usage.
4. Clear, in the page, in an empty result or on the error page, clears the address and the form. Focus moves to Filters, or after navigation shows it again on recovery from a failed read.
5. Back, Forward and links reset the fields when they change the applied filters.

Applying unchanged filters on the first page reads the list again in place, preserving the address and its history entry. If the hub refuses that refresh, the list stays visible with an inline alert. If the hub refuses the first read during navigation, the error page focuses its heading.

Usage keeps its form in the page, in `form.filters`. Its `div.filters-row` holds each `.filter-field`, a label beside its control, and ends with `span.filter-act`. At 760px and below the fields stack at full width.

The time-zone note sits below the filters when the list has records or a read failed. On navigation within the dashboard a slow read keeps the heading and the address's filter values over the loading table. Both lists show eight skeleton rows in table layout. On Jobs, eight compact rows fit within a phone screen (296px at 390px wide). The folded Batches table shows two records. On a direct visit the shell waits for its first read, as on Runners. A failed refresh puts the failed-read notice under the note and keeps the earlier list. A failed first read shows the list’s error page with a way to clear any filters in the address. When Try again recovers a page, its heading receives focus if the member has not moved on.

### The end of a list

Before a populated list, `a.vh.skip-list` leads to the list’s `p.list-end` (`jobs-end` or `batches-end`). The end gives the count on this page. When more follow it reads "50 read; the hub gives no total." The last page reads "11 read; there are no older jobs.", or "2 read; no more match." with filters. Newest and Older links name the list and appear where available. If paging removes the link the member pressed, focus moves to the list end or, on an empty page, its empty-state heading. Clearing filters from an empty result moves focus to Filters.

```html
<a class="vh skip-list" href="#jobs-end">Skip to the end of the list</a>
<!-- Jobs table -->
<p class="list-end" id="jobs-end" tabindex="-1"><span>2 read; no more match.</span></p>
```

### Organization records and role choices

The Organization's name and Rename share a wrapping `div.org-name`. Each list is a
`section.record-section` with its own heading and `table.records.is-fit`, sized to its
content. Plain-text identifiers, addresses and the names of inviters and key creators wrap in full. A row's `td.is-act` holds
`div.controls` when two controls can act there. They sit together after the record on a phone.
An invitation's Copy link says its result through UI SDK's announcer rather than a live region in
the row, which would keep the row out of what an open confirmation makes inert.

A dialog offering roles labels UI SDK’s `RadioGroup` with a `Field`, each radio Solid UI's `RadioGroupItem`. The group stays read-only while the Hub answers so the selection still shows what was sent. Each `.role-choice` field names the radio by its role and describes its permissions on the next line.

### Batches list

Inside `div.batch-list`, the Records table shows the Batch ID, status, unfinished jobs, failed jobs, all jobs, creator and creation time. The status and its condition share a cell. The creator uses the Jobs submitter measure and can wrap. In table layout the rules end at Created. A `div.batch-id` around each `a.cut.mono.stands-alone` lets the column fit the longest ID up to 30rem and shrink when the other columns need room. A short ID keeps its minimum link target. The whole ID is in its title. This table folds when its frame is 48rem wide or narrower to leave about 12rem for the ID beside the other six columns. The folded record keeps every value. The form follows [Filters](#filters), and the skip link leads to [the end of the list](#the-end-of-a-list).

An active Batch may take jobs even when all of its jobs have ended. Its mark is the filled dot in the hood’s green. A waiting cancel or a pause’s cause appears under the status word in the list. A row with jobs waiting for its Canary shows their count beside the blocked mark.

```tsx
<td role="cell" data-l="Status">
  <span class="batch-status">
    <span class="status-word s-active">
      <span class="mark mark-active" aria-hidden="true" />
      Active
    </span>
    <span class="beside">
      <span class="mark mark-pending" aria-hidden="true" />
      Cancel asked
    </span>
  </span>
</td>
```

### Parent links

Above a record heading, Solid UI's breadcrumb (`RecordCrumbs`) lists its parents in order, a chevron between them. The heading names the current record. A Batch has one parent link, Batches. A job has Jobs and its Batch while the job read holds the Batch ID. The list link uses exact route matching so a record does not mark its parent as current. A long ID fits on one line with its whole value in the title: its item may shrink (`min-w-0`) so the link's ellipsis can work.

```tsx
<Breadcrumb aria-label="Where this is">
  <BreadcrumbList>
    <BreadcrumbItem>
      <Link class="stands-alone" to="/jobs" activeOptions={{ exact: true }}>
        Jobs
      </Link>
    </BreadcrumbItem>
    <BreadcrumbItem class="min-w-0">
      <BreadcrumbSeparator />
      <Link class="cut mono stands-alone" to="/batches/$id" params={{ id }} title={id}>
        {id}
      </Link>
    </BreadcrumbItem>
  </BreadcrumbList>
</Breadcrumb>
```

### Ledger

A `table.ledger.by-share` compares parts of the same total. Its shaded `--c-ground-2` track shows the whole. A Usage ledger compares costs against the largest row, so its meters show only the filled length. Both ledgers set footer figures in `--weight-mono-strong`. Give each row a header, an end-aligned count and a native `meter` measuring the count against the total. The Share column allows 8rem for the bar plus its cell padding. The last cell holds the way to the records counted by the row when there are any. In the jobs ledger, the Running mark lights when the read is current, at least one job is running and every status is known. A current, known zero has an unlit mark and is announced as “Running” and its count. Each row reserves the height of its link even when its count is zero. The total goes under the double rule in `tfoot`.

```tsx
<table class="ledger by-share">
  <caption class="vh">Jobs by status</caption>
  <thead>
    <tr>
      <th scope="col">Status</th>
      <th scope="col" class="num">
        Jobs
      </th>
      <th scope="col">Share</th>
      <th scope="col">
        <span class="vh">Jobs list</span>
      </th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <th scope="row">
        <JobStatus status="queued" lastRecorded={false} />
      </th>
      <td class="num">3</td>
      <td>
        <meter
          min={0}
          max={12}
          value={3}
          aria-label="Share of queued jobs"
          aria-valuetext="3 of 12 jobs"
        />
      </td>
      <td>
        <Link class="stands-alone" to="/jobs" search={{ batchId: id, status: ["queued"] }}>
          See them<span class="vh">: its queued jobs</span>
        </Link>
      </td>
    </tr>
  </tbody>
  <tfoot>
    <tr>
      <th scope="row">
        <Link class="stands-alone" to="/jobs" search={{ batchId: id }}>
          All its jobs
        </Link>
      </th>
      <td class="num">12</td>
      <td colspan={2} />
    </tr>
  </tfoot>
</table>
```

Tool calls, under the Cost and Tokens of a job and of a Batch, are a plain `table.ledger` of two columns, Tool and Calls, inside a closed `details` whose `summary` says "Show tool calls" (`ToolCallsLedger`). Each row has the hub's tool name in `code`, wrapping at any character, and its end-aligned count, in name order so rows keep their places as counts grow. A `p.note` under the table says these are calls. Nothing shows before a call, and a read with new counts leaves the disclosure as the member left it.

### Usage report

Usage follows Runners in the bar and opens on activation. Owners and admins see the Organization’s report. Other members get a link to Batches. Range offers Last 7 days, Last 30 days, the twelve months ending in the report’s UTC month, and Custom range. An older month in the address stays selected. Custom range opens two date fields prefilled from the displayed window. From is required and To can be left empty for today. Grouped by offers Batch, Submitter, Runner, Status and Label. Label opens a required key in the same sans as the other fields. Show sits in `span.filter-act`. To’s minimum is the entered From. The form checks at most 400 days, counting both ends, through the earlier of To and the shown report’s today. An empty To means today. Without a shown report the hub checks the length. A refusal names its query parameter. The form marks the control that supplied it in the submitted question. If editing the draft hides that control, its message goes in the alert. In a wide filter row, controls align at the top and the error sits in the second column, directly below its control. On a narrow screen the label, control and error stack. The entered dates and grouping stay in place.

The effective dates stand in a working-size `p.report-range`. A preset leads with its name, followed by “so far” if it ends on the hub’s today. A custom range gives its dates and zone, followed by “so far” when it reaches the report’s today, as in “15 – 20 Nov (UTC) so far.” When either end falls outside the year of the read, the range includes the year and a year heading precedes the first day of each year in the ledger. The counting rule and the hub’s read time follow in a `p.note` of at most `--measure`, with the time in the reader’s zone.

```tsx
<p class="report-range">Last 30 days so far, 22 Oct – 20 Nov (UTC).</p>
<p class="note">
  Each job end counts on the day the hub recorded it, deleted jobs included. A job resumed after it
  ended counts again. Read at <Instant value={report.readAt} format={TIME_ZONED} />.
</p>
```

Show reads the displayed report again in place. A stale report also refreshes when it becomes visible. If the hub refused the question before a report was shown, pressing Show on the same question keeps the refusal without another read. If that address also breaks a native form constraint, Show focuses the field and the browser displays its validation message. Otherwise a refused field takes focus when the member has stayed on Show. A transient failure on the same question keeps its figures. A permission refusal hides them while the shell checks membership. A failed first read offers a retry and, for a non-default question, a link to the last thirty days by Batch. Pass `format={TIME_SECONDS_ZONED}` to `FailedReadNotice` so each read time gives the second and its zone. An empty window names its range, with “Show the last 30 days” for other windows. It keeps the grouping.

`div.ledger-layout` holds two sections in reading order. They stand side by side when each has 30rem plus the gap, and stack otherwise. Each table takes its accessible name from its heading. Job ends, tokens and estimated USD follow the row name. The group ledger gives up to ten groups in the hub's order, then the sum of any others. The day ledger gives every UTC day in order. Both footers use the hub's total.

In `table.ledger.by-cost`, the group’s name cell (`th.is-name`) takes the space left by the figures. A name cell with a link uses the Records ID cell’s padding. A name cell with only text keeps the table’s padding. A Runner’s name or removal description and short ID share the baseline in `span.runner-ref`. Batch IDs use `a.cut.stands-alone`, with the full ID in the title and on the record. Runner names wrap, and the short ID can follow on another line. Each Label value is a JSON string in `code.label-value`, preserving spaces. A missing Label is described in words. A `.bar-cell` holds a native meter against the largest cost in that table. Its header reads “Against the largest”. Zero, other and total rows leave the cell empty. At a table width of 30rem or less the bar column gives way and all three figures stay whole. `.day-name` sets the weekday in secondary ink. `tr.is-last-day-of-week` rules off a Sunday. Single-line day rows keep the standard row height. At 20rem and below, cell gaps shrink and the day and month may wrap onto separate lines to leave room for the figures. Today’s row says “so far”, which can wrap beneath its date.

```tsx
<div class="ledger-layout">
  <section>
    <h2 id="usage-days">By day</h2>
    <table class="ledger by-cost" aria-labelledby="usage-days">
      <thead>
        <tr>
          <th scope="col">Day</th>
          <th scope="col" class="num">
            Job ends
          </th>
          <th scope="col" class="num">
            Tokens
          </th>
          <th scope="col" class="num">
            Cost <span class="unit">USD, est.</span>
          </th>
          <th scope="col" class="bar-cell">
            Against the largest
          </th>
        </tr>
      </thead>
      <tbody>
        <tr class="is-last-day-of-week">
          <th scope="row">
            <time datetime="2026-11-15">
              <span class="day-name">Sun</span> <span>15 Nov</span>
            </time>{" "}
            <span class="unit">so far</span>
          </th>
          <td class="num">3</td>
          <td class="num">1,200</td>
          <td class="num">0.1200</td>
          <td class="bar-cell">
            <meter min={0} max={0.24} value={0.12} aria-label="Cost against the largest row" />
          </td>
        </tr>
      </tbody>
    </table>
  </section>
</div>
```

### Batch page

The subject, zone, status, control row and facts use the job page’s parts. When jobs are waiting for the Batch’s Canary, the status shows their count beside the blocked mark. Pause holds jobs still to be sent. A pause’s cause explains what Resume releases. Pause and Resume behave as a job's. Cancel opens the page's `ConfirmDialog` with the unfinished jobs, and those with status unknown, counted as they were at the press, and what happens to the Batch. A running job that ends before its Runner stops it keeps its status and output. If another caller cancels while the confirmation is open, it says so, and its confirming button keeps the focus and does nothing. A cancel awaiting its Runners keeps its Cancel, disabled but focusable and described by the status, which gives the request time. A cancelled Batch shows the consequence in the status.

Under “Its jobs”, all six ledger rows keep their places when a count reaches zero. Jobs with status unknown are counted under their last recorded status and linked below the ledger. An empty Batch reads “It has no jobs.” Usage appears once the Batch has tokens or tool calls. Its cost, tokens and tool calls come from its present jobs. Facts give the full ID, creation time, creator, Labels and the failure breaker settings.

### Command to copy, and a secret shown once

What a person copies to run elsewhere, such as the command that starts a Runner, is a `pre.code.command` in `div.copyable`, with a `CopyButton` (`src/components/CopyButton.tsx`) under it that says when it has copied. The result appears beside the button. UI SDK’s shared announcer reads “Copied.” or the instructions for copying by hand. Only the result message goes to the announcer. `pre.code` is typed text on a band. When it scrolls, give it `tabindex="0"` and an `aria-label` for keyboard users. `.code.wraps` wraps it at any character instead, for a command whose lines are long or a key with no space to break at. `.command` selects it whole with one press, for a browser that does not allow copying, as over plain HTTP from another machine. In it, `mark.key` marks a secret and `mark.placeholder`, outlined, what the reader puts in its place. At the end of Add Runner, `.waiting-line` shows the pending mark until a newly listed Runner appears. The line keeps its `role="status"` from the start. The line names each currently listed Runner that was absent when the dialog opened, with its short ID. Other people can register Runners while the dialog is open. Its contents are empty during a failed read. A `p.shown-once` note describes the focused Copy button when the hub gives a secret only once. It precedes the command in Add Runner and follows the key in Create key.

```tsx
<div class="copyable">
  <pre class="code command" tabindex="0" aria-label="The new API key">
    <mark class="key">{key}</mark>
  </pre>
  <CopyButton text={key} label="Copy the key" />
</div>
<p class="shown-once" role="note"><b>Shown this once:</b> copy it now. …</p>
```

### Runner record

Each Runner is a Solid UI Item with its full ID as the fragment target. The name wraps even when a hostname has no spaces. The short ID, connection state and impact of a lost connection are visible at a glance. Runner details opens its last contact, registration time and reported capabilities. Members who can remove a Runner have a separate action on the item.

While the first read is pending on navigation, the list uses the same Item layout with three Skeleton rows and announces “Loading Runners”. While visible, it polls at the hub strip’s refresh interval.

### Marks

A mark is a small drawn shape that stands beside words and takes their colour: `<span class="mark mark-failed" aria-hidden="true"></span>`. It is always hidden from assistive technology, because the words beside it say the same. There are `mark-active`, a filled dot for an active Batch; `mark-failed`, a cross; `mark-succeeded`, a tick; `mark-error`, a triangle beside a field's error; `mark-opens`, a chevron after words that open a menu; and for a job's status and a Runner's connection, `mark-queued`, a ring; `mark-running`, a lit bar; `mark-paused`, two bars; `mark-cancelled`, a ring struck through; `mark-unknown`, a broken ring round a dot, for a status the hub cannot confirm; beside a status, `mark-blocked`, an arrow against a bar, and `mark-pending`, an hourglass, for a control waiting for its Runner or for Add Runner waiting for a connection; `mark-connected`, a filled dot; and `mark-disconnected`, a hollow one. These are drawn in `components.css`; the dashboard uses Lucide icons for notices, breadcrumb separators and select chevrons. The generated components also include icons for an abbreviated breadcrumb and a dialog’s optional Close button. In forced-colours mode a mark keeps its shape and takes the system's text colour.

## Rules

1. **A link is underlined**, except in the top bar and where it is drawn as a button (`buttonVariants`), which a page's one action is when it leads to another page. A button that is words alone shows what it does another way: its place in a menu, the chevron after the member's name.
2. **Targets:** with a fine pointer, 32px for a control and 24px for a link standing alone; at 640px and below or with a coarse pointer, 44px for both, each way. A link outside a sentence takes `.stands-alone`, which gives it those. A link inside a sentence keeps its line's height. In the ruled `dl` in `.facts-aside`, a link keeps its line’s height and an `::after` centred on the line extends what can be pressed to the target size.
3. **The lamp colour is only for what is live now.** The running mark takes the lamp's colour only while the counts establish that at least one job is running. A job whose status is unknown is not known to be live.
4. **Colour is never the only sign:** a mark and words go with it.
5. **A name that may not fit** is cut at its end only where the whole name is one step away, as the bar's names are in the menu, and carries the whole name in its `title`. In the Jobs list the name links to the full job heading. A cut Batch ID has its full value in its title.
6. **No inline styles in a page.** In the stylesheets, every colour and type size is a token; Solid UI's classes take theirs from its theme.

## Loading a page

Links load their destination when activated. For a frequently opened page, measure whether starting on hover or keyboard focus makes it open noticeably faster. A link can opt in with `<Link preload="intent">`; include the signed-in session check and the destination’s reads when weighing the cost of a hover that never becomes a visit. The Usage report alone took 93 ms for a warm 30-day read by Batch over 100,000 job ends.

A route loader uses `PAGE_LOAD` for a read the page needs before it opens. A failed first read gives the member a retry action. On success, the page reuses the loader’s answer for one second. Live screens choose their own polling interval.

## Adding a part

A new page is the shell, a heading and the parts above. When it needs something they do not give:

1. Write it as semantic HTML first; a plain element may already be enough. Look at the first use of a plain element that no page has yet as closely as at a new part.
2. A control, an overlay or feedback comes from Solid UI: add its component with Solid UI's CLI (`solidui-cli add`) and keep the generated parts and variants. Adapt a wrapper when the dashboard needs different behavior or accessible styling. Record the reason beside the change. Read its UI SDK part's docs first.
3. Add a section to `components.css`, opened by a one-line comment that says what the part is. Name classes for what a part is, never for the page it is on. Add any new token to `tokens.css`.
4. Describe the part here: its element, its classes, the attributes it needs, and a short example.
5. Look at it in light and in dark at 1440, 1280, 960, 390 and 320px wide, and with the keyboard alone. Nothing may scroll sideways, and text and lines keep the contrast the tokens section gives.

The part, its tokens and its description arrive in the change that builds the page that uses it. When two pages are built side by side and share parts, a change before both may bring those parts.

## Browser floor

Chromium 123, Firefox 128 and Safari 17.5. Chromium and Safari are the first versions with both `light-dark()` and the `popover` attribute; Firefox 128 is Tailwind 4's floor. Only Chromium has been run across the dashboard.

Playwright’s WebKit 27.2 kept the reader’s place when earlier Events arrived. Earlier Safari versions were not run.
