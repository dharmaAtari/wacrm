import type { ReactNode } from "react";

/**
 * Top of every page: title, one line of context, then the command bar
 * (actions on the left, filters on the right). See docs/DESIGN_SYSTEM.md.
 */
export function PageHeader({
  title,
  description,
  badge,
}: {
  title: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <div>
      <div className="flex items-center gap-2">
        <h1 className="text-2xl font-semibold text-foreground">{title}</h1>
        {badge}
      </div>
      {description ? (
        <p className="text-sm text-muted-foreground">{description}</p>
      ) : null}
    </div>
  );
}

export function CommandBar({
  children,
  filters,
}: {
  children?: ReactNode;
  filters?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1 border-y border-border py-1">
      {children}
      {filters ? (
        <div className="ml-auto flex flex-wrap items-center gap-2">{filters}</div>
      ) : null}
    </div>
  );
}
