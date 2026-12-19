/** The heading every portal tab page opens with. */
export function PortalPageHeading({ title, description }: { title: string; description?: string }) {
  return (
    <div>
      <h1 className="font-display text-2xl font-light md:text-3xl">{title}</h1>
      {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
    </div>
  );
}
