import { InviteAcceptForm } from '../InviteAcceptForm';

export const metadata = { title: 'Accept your invitation', robots: { index: false }, referrer: 'no-referrer' as const };

export default function TeamInvitePage() {
  return <InviteAcceptForm kind="team" />;
}
