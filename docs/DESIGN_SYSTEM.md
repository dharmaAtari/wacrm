# Fgito WACRM design system

Every screen, component and modal follows this file. If something you need is not covered, extend this file first, then build.

- **Visual reference:** the [design canvas](https://claude.ai/artifact/GynbLjTnyfz7LU3uSSGVPx) (private to the owner). It holds all 204 screens in light, and the main ones in dark.
- **Basis:** a Fluent-style business UI. Radius, spacing, type scale, shadows and greys follow Microsoft's open-source Fluent 2 tokens (MIT). The brand color, font and layout choices below are Fgito's own.

## Never

- Microsoft or Azure names, logos, illustrations or screen text, in the product or in marketing.
- Segoe fonts, Office icons or Fabric icons (their license does not allow this product).
- Side panels, drawers or "blades" for forms and details. Use a modal.
- Nested or second-level menus.
- A raw color, radius or font size in a component. Use the tokens.

## Where the code stands

The app uses this design: tokens in `src/app/globals.css`, shared components in `src/components/ui/`, top bar and sidebar in `src/components/layout/`, and every list page starts with `PageHeader` and `CommandBar`.

Still to do (Track D in [phase.md](phase.md)):

- The "At a glance" panel on the dashboard. It needs data the app does not load yet.
- Detail and builder screens (broadcast detail, automation builder and logs, flow editor and runs) take the new tokens and components but their layouts have not been matched.
- Dashboard key numbers are separate cards; the design shows one strip.
- Most modals, loading states and error states have not been checked by eye.

## Color

| Token | Light | Dark | Use | Variable in `globals.css` |
| --- | --- | --- | --- | --- |
| Canvas | `#fafafa` | `#1f1f1f` | Page background | `--background` |
| Surface | `#ffffff` | `#292929` | Cards, sidebar, modals, inputs | `--card`, `--popover`, `--sidebar` |
| Sunken | `#f5f5f5` | `#141414` | Wells, board columns | `--muted` |
| Hover | `#f5f5f5` | `#3d3d3d` | Row and button hover | `--accent` |
| Selected | `#ebebeb` | `#383838` | Active menu item, neutral badge | `--secondary`, `--sidebar-accent` |
| Text 1 | `#242424` | `#ffffff` | Body and headings | `--foreground` |
| Text 2 | `#424242` | `#d6d6d6` | Menu items, labels | |
| Text 3 | `#616161` | `#adadad` | Hints, table headings | `--muted-foreground` |
| Stroke 1 | `#d1d1d1` | `#666666` | Input and secondary button borders | `--input` |
| Stroke 2 | `#e0e0e0` | `#525252` | Card borders, dividers | `--border` |
| Input underline | `#616161` | `#adadad` | Bottom border of inputs | |
| Brand fill | `#7c3aed` | `#6d28d9` | Primary button, badges (white text) | `--primary` |
| Brand text | `#6d28d9` | `#b9a2fb` | Links, command icons, active marker | |
| Brand soft | `#f3eefe` | `#2a1a4d` | Avatars, tinted chips | `--primary-soft` |
| Top bar | `#5b21b6` | `#0a0a0a` | App header (white text) | |
| Good | `#0e700e` on `#f1faf1` | `#54b054` on `#052505` | Success | `--status-good` |
| Warning | `#8a3707` on `#fff9f5` | `#faa06b` on `#411200` | Needs attention | `--status-warning` |
| Bad | `#b10e1c` on `#fdf3f4` | `#eeacb2` on `#3b0509` | Failure, destructive | `--destructive` |
| Chart second series | `#d18b00` | `#eaa300` | First series uses Brand text | `--chart-2` |

Status is never shown by color alone: the badge or text says it too.

## Type

**Source Sans 3** (SIL Open Font License), self-hosted, weights **400 and 600** only.

| Size / line | Use |
| --- | --- |
| 12 / 16 | Hints, badges, table headings |
| 14 / 20 | Body, buttons, inputs, menu (default) |
| 16 / 22 | Card titles |
| 20 / 28 | Modal titles |
| 24 / 32 | Page titles and key numbers |

## Shape, space, depth

- **Radius:** 2px bars and markers · **4px** buttons, inputs, cards, badges, menus · **8px** modals and the sign-in card · full for avatars and switches. Nothing larger. (`--radius: 4px`.)
- **Spacing:** 4px steps: 4, 8, 12, 16, 20, 24, 32. Card padding 16. Page padding 16 top, 24 sides. Gap between cards 12 to 16.
- **Control height:** 32px. Menu item and tab 36px. Table row 44px.
- **Shadow:** cards `0 0 2px rgba(0,0,0,.12), 0 1px 2px rgba(0,0,0,.14)`; modals `0 0 8px rgba(0,0,0,.12), 0 32px 64px rgba(0,0,0,.14)`; dark mode doubles both alphas.
- **Scrim:** black 40% light, 60% dark.

## Icons

Fluent System Icons, **regular**, 20px (MIT). Import them from `@/components/icons`; add a new icon to that file from `@fluentui/svg-icons`. 24px for the logo, 48px for empty states. No emoji.

## Page layout

```
┌──────────────────────── top bar 48px: logo · search · theme, help, alerts, user ─┐
│ sidebar  │ page title + one line of context                                      │
│ 220px    │ command bar (actions left, filters right)                             │
│ one      │ content: summary panel, tiles, cards, tables                          │
│ level    │                                                                       │
│ Settings │                                                                       │
└──────────┴───────────────────────────────────────────────────────────────────────┘
```

- **Sidebar:** Dashboard, Inbox, Notifications, Contacts, Pipelines, Broadcasts, Automations, Flows, AI Agents, then a divider and Settings. Active item: Selected background, 3px brand marker, semibold. On phones it becomes a drawer (the one permitted drawer, for navigation only).
- **Settings:** sections are a card grid on the overview; inside a section a back link or one row of tabs. No second sidebar.
- **Inbox and builders** may use full-bleed columns that are part of the page.

## Components

| Component | Rule | Code |
| --- | --- | --- |
| Page header | 24px title and one line of context | `layout/page-header.tsx` `PageHeader` |
| Command bar | Actions left, filters right, under the page header | `layout/page-header.tsx` `CommandBar` |
| Command button | Transparent, brand-colored icon, semibold label, in the page's command bar | `ui/button.tsx` command |
| Primary button | Brand fill, white text, min width 96. **One per page or modal** | `ui/button.tsx` default |
| Secondary button | Surface with Stroke 1 border | `ui/button.tsx` outline |
| Input, select, textarea | Label above (semibold), Stroke 1 border, darker bottom edge, 32px | `ui/input.tsx` etc. |
| Card | Surface, Stroke 2 border, 4px, title 16px with an optional link on the right | `ui/card.tsx` |
| Table | 12px semibold headings, 44px rows, row hover, horizontal scroll when narrow | `ui/table.tsx` |
| Modal | Centred, 8px, 20px title, close at top right, actions bottom right with primary first. 600px (800px for wide content). `Esc` closes, focus is trapped | `ui/dialog.tsx`, never `ui/sheet.tsx` |
| Destructive confirm | Modal that names what will be deleted | `ui/alert-dialog.tsx` |
| Details modal | 800px. Sections with a 16px title: a label and value list (one column on a phone), counts in bordered tiles (two per row on a phone). Actions at the bottom right, wrapping, the one primary first, destructive ones last. A refusal or a success line sits above them. Forms and confirms open as a modal on top | `admin/organization-dialog.tsx` |
| Badge | 20px, 4px, 12px semibold | `ui/badge.tsx` |
| Usage bar | A label and "used of limit" on one line, a 4px bar with 2px radius under it on Sunken. Brand fill; Warning from 80% with "Almost full", Bad at 100% with "Limit reached". No limit: the word "Unlimited" and no bar | `settings/usage-panel.tsx` |
| Tabs | Underline style, 3px brand bar | `ui/tabs.tsx` |
| Empty state | 48px icon, title, one sentence, one action | |
| "At a glance" panel | Collapsible two-column key and value list | |
| Status banner | Above the page content, one per page: tinted (Warning or Bad), icon, title that names the state in words, one sentence, one small secondary button. Not dismissable while the state lasts. The button wraps under the text | `layout/account-state-banner.tsx` |
| Status page | Full page with no top bar or sidebar, for an account that cannot use the app: centred card like sign-in, 48px tinted icon box, 20px title, one sentence or two, primary button above a secondary one, full width. Loading and error states use the same card | `account/account-status-screen.tsx` |
| Admin shell | /admin only, for the platform admin: the 48px top bar with a "Platform admin" label, theme and sign out, no search or account menu. One menu level (Overview, Organizations, Plans, Activity log, Settings; Overview is active only on its own address) in the 220px sidebar, a drawer on phones. Nothing of any business's content | `admin/admin-shell.tsx` |
| Two-factor card | Centred card like the status page, inside the admin shell: 48px tinted icon box, 20px title, one or two sentences, then the QR code and key (enrol) and a 6-digit code field with a full-width button. The QR code sits on a light square in both modes | `admin/mfa-setup.tsx` |
| Result in a modal | After a form is sent, the modal shows the result instead of the form: 48px tinted icon box (Good or Warning), 16px title in words, one sentence, one primary "Done" button | `admin/create-organization-dialog.tsx` `CreateResult` |

## Behaviour and writing

- Every page works in light and dark, and at phone width (command bar wraps, tables scroll).
- Text contrast at least 4.5:1. Visible focus ring. Icon-only buttons have an `aria-label`.
- Every page has loading, empty and error states.
- All text goes through `messages/*.json`; no hard-coded strings.
- Sentence case. Buttons start with a verb ("New contact", "Send broadcast").

## Adding a new page: checklist

1. Title, one line of context, command bar, content, in that order.
2. Only the components above. New forms and details open in a modal.
3. Only tokens for color, radius, spacing and type.
4. Light, dark, phone width, keyboard.
5. Loading, empty and error states.
6. Strings in `messages/`.
