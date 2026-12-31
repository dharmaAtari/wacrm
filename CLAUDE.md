@AGENTS.md

## Design system (mandatory for all UI work)

Before creating or changing any page, component, modal or style, read `docs/DESIGN_SYSTEM.md` and follow it exactly. It applies to new features too, including admin and billing screens.

- Modals for forms and details. No side panels or drawers (except phone navigation).
- One left sidebar, one menu level.
- Colors, radius (4px; 8px modals), spacing and type come from the tokens. No raw values in components.
- Source Sans 3, Fluent System Icons (regular). Never Segoe, Office or Fabric icons, or Microsoft/Azure names and logos.
- Every screen works in light and dark and at phone width, with loading, empty and error states.
- Reference screens: the design canvas linked in `docs/DESIGN_SYSTEM.md`.

If a screen needs something the design system does not cover, say so and add it to `docs/DESIGN_SYSTEM.md` in the same change.
