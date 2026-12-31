---
name: screen-check
description: How to check a changed screen against the design system - light, dark, phone width, states and translations. Use after any page, component, modal or style change.
---

# Check a screen

1. Open the changed page in a headless browser against the running dev server.
2. Look at it in light, dark and at phone width (390px). No sideways page scroll.
3. Open every modal it has, also on a short window.
4. Look at the loading, empty and error states, or say which you could not produce.
5. Compare with `docs/DESIGN_SYSTEM.md`: header and command bar, type sizes, radius, status not by color alone.
6. Check one other language for clipped text.
7. Remove any test data or account you created, and say what you did not check.
