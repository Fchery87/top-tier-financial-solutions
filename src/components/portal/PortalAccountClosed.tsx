/** Shown in place of the portal when the client's file is archived. Restoring the client reopens the portal. */
export function PortalAccountClosed() {
  return (
    <div className="portal-shell min-h-screen">
      <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-3 px-4 text-center">
        <h1 className="text-xl font-semibold">Your account is closed</h1>
        <p className="text-sm opacity-80">Your account is closed. Contact the firm for help.</p>
      </main>
    </div>
  );
}
