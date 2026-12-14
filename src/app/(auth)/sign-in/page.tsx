import { signInNotice } from '@/lib/sign-in-notice';
import { SignInForm } from './SignInForm';

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[] }>;
}) {
  const { error } = await searchParams;
  return <SignInForm initialNotice={signInNotice(error)} />;
}
