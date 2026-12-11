# Agent rules

Read and follow every file in `.cursor/rules/`. Most important: never write code comments (`.cursor/rules/no-comments.mdc`).

Every floating or draggable window registers with the shared window stack (`useStackedWindow`) and comes to the front on pointerdown; never hardcode a z-index for a window (`.cursor/rules/window-stacking.mdc`).

User-facing UI text is 8 words or fewer, with no explainer sentences; anything longer needs Billy's OK first (`.cursor/rules/ui-copy-length.mdc`).

Once a component has rendered, nothing is added inline that shifts the layout: notices, errors, "copied" or "saved" go in a modal or a fixed reserved slot, and confirms open a modal (`.cursor/rules/layout-stability.mdc`).

Modal body content is centered horizontally and vertically; the title and footer keep their alignment, and inputs and lists span the full width (`.cursor/rules/modal-centering.mdc`).
