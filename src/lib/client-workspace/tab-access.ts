import { redirect } from 'next/navigation';
import { MFA_ENROLLMENT_PATH } from '@/lib/mfa';
import { WorkspaceAccessError } from '@/lib/client-workspace/loaders';

/**
 * Runs a tab page's loaders and turns a refusal into a redirect. Layouts do not re-run on client navigation,
 * so every tab page authorizes through its own loaders and must not rely on the layout.
 */
export async function loadForTab<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof WorkspaceAccessError) {
      redirect(error.mfaEnrollmentRequired ? MFA_ENROLLMENT_PATH : '/workspace');
    }
    throw error;
  }
}
