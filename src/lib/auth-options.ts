import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { twoFactor } from "better-auth/plugins/two-factor";
import { MAX_INVITE_PASSWORD_LENGTH, MIN_INVITE_PASSWORD_LENGTH } from "./invites/password-policy";
import { isMfaRequiredForRole } from "./mfa";

export const TWO_FACTOR_ISSUER = "Top Tier Financial Solutions";

const appBaseUrl =
  process.env.BETTER_AUTH_BASE_URL ||
  process.env.NEXT_PUBLIC_APP_URL ||
  "http://localhost:3000";

export function buildAuthOptions() {
  return {
    secret: process.env.BETTER_AUTH_SECRET,
    baseURL: appBaseUrl,
    emailAndPassword: {
      enabled: true,
      // Invite-only (ADR 0010): accounts are created only by redeeming a Portal or Team Invite
      // (src/lib/invites/), never through Better Auth's public sign-up endpoint.
      disableSignUp: true,
      // Same bounds as invite redemption, so a password set or changed through Better Auth is never weaker.
      minPasswordLength: MIN_INVITE_PASSWORD_LENGTH,
      maxPasswordLength: MAX_INVITE_PASSWORD_LENGTH,
    },
    user: {
      additionalFields: {
        role: {
          type: "string",
          defaultValue: "user",
          input: false,
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // 1 day
      cookieCache: {
        enabled: true,
        maxAge: 5 * 60, // 5 minutes
      },
    },
    trustedOrigins: [
      appBaseUrl,
    ],
    plugins: [
      twoFactor({
        issuer: TWO_FACTOR_ISSUER,
        // Backup codes stay on the plugin default: generated server-side and
        // stored encrypted with the auth secret. TOTP secrets are always
        // encrypted by the plugin. No SMS/email OTP: sendOTP is not configured.
      }),
    ],
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path.startsWith("/sign-up")) {
          // disableSignUp alone answers 400; refuse with an explicit 403 so the closure is unambiguous.
          throw APIError.from("FORBIDDEN", {
            code: "SIGN_UP_INVITE_ONLY",
            message: "Accounts are created by invitation only. Use your invite link or contact us.",
          });
        }
        if (ctx.path === "/two-factor/verify-totp" || ctx.path === "/two-factor/verify-backup-code") {
          // No trusted devices: every sign-in asks for the second factor.
          // Enforced here so a hand-built request cannot opt in.
          if (ctx.body) ctx.body.trustDevice = false;
          return;
        }
        if (ctx.path !== "/two-factor/disable") return;
        // When MFA is mandatory for team roles (MFA_REQUIRED_FOR_TEAM=true) they
        // may never turn it off; otherwise anyone may. Read the role from the
        // database, not the session cookie cache.
        const session = await getSessionFromCtx(ctx);
        if (!session) return;
        const freshUser = await ctx.context.internalAdapter.findUserById(session.user.id);
        const role = (freshUser as { role?: unknown } | null)?.role;
        if (isMfaRequiredForRole(role)) {
          throw APIError.from("FORBIDDEN", {
            code: "MFA_REQUIRED_FOR_ROLE",
            message: "Two-factor authentication cannot be turned off for team accounts right now.",
          });
        }
      }),
    },
  } satisfies Omit<BetterAuthOptions, "database">;
}
