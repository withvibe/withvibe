import { ConflictException, ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { InjectPinoLogger, PinoLogger } from "nestjs-pino";
import bcrypt from "bcryptjs";
import type { Response } from "express";
import { PrismaService } from "../prisma/prisma.service";
import { parseUserProfileInput } from "../common/profile-input";
import type { LoginInput, RegisterInput } from "./dto/auth.dto";

const BCRYPT_ROUNDS = 12;
const SESSION_COOKIE = "withvibe_session";
// 8 hours — matches the previous NextAuth `maxAge` so user-visible behavior
// doesn't change across the migration.
const SESSION_TTL_SECONDS = 8 * 60 * 60;

/**
 * Short-lived cookie holding the OAuth `state` nonce while the user is away at
 * Google's consent screen. Read back on the callback to defeat login-CSRF /
 * authorization-response replay (see GoogleOAuthGuard).
 */
export const OAUTH_STATE_COOKIE = "withvibe_oauth_state";
const OAUTH_STATE_TTL_SECONDS = 10 * 60;

export type SessionUser = { id: string; email: string };

@Injectable()
export class AuthService {
  private readonly cookieDomain: string | undefined;
  private readonly cookieSecure: boolean;
  // DISABLE_REGISTRATION=true closes self-signup (both password and first-time
  // Google OAuth) while existing users keep logging in. For public-internet
  // deploys that aren't running DEMO_MODE: an open register endpoint would let
  // any visitor create accounts and run arbitrary compose envs on the host.
  private readonly registrationDisabled: boolean;

  constructor(
    @InjectPinoLogger(AuthService.name)
    private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    config: ConfigService
  ) {
    this.cookieDomain = config.get<string>("COOKIE_DOMAIN") || undefined;
    this.registrationDisabled = config.get<string>("DISABLE_REGISTRATION") === "true";
    // Auto-on in production, off in dev (HTTP localhost). Override via env.
    const explicit = config.get<string>("COOKIE_SECURE");
    this.cookieSecure = explicit === "true" || (explicit !== "false" && process.env.NODE_ENV === "production");

    this.logger.info(
      `Session cookie config: secure=${this.cookieSecure} domain=${
        this.cookieDomain ?? "<request host>"
      } sameSite=lax httpOnly=true ttl=${SESSION_TTL_SECONDS}s`
    );
    // Common misconfigurations that drop the cookie silently in the browser.
    // We can't catch every case at startup (e.g. domain-mismatch needs a live
    // request to detect), but flagging the common foot-guns here saves hours
    // of "why am I getting bounced to /login on refresh?" debugging.
    if (this.cookieSecure && process.env.NODE_ENV !== "production") {
      this.logger.warn(
        "COOKIE_SECURE=true outside production — the browser will REJECT this cookie unless served over HTTPS. Set COOKIE_SECURE=false for local dev."
      );
    }
    if (this.cookieDomain && !this.cookieDomain.includes(".")) {
      this.logger.warn(
        `COOKIE_DOMAIN="${this.cookieDomain}" looks like a single-label host. Browsers ignore single-label cookie domains; either remove COOKIE_DOMAIN or set it to a real eTLD+1.`
      );
    }
  }

  async register(input: RegisterInput): Promise<SessionUser> {
    if (this.registrationDisabled) {
      throw new ForbiddenException(
        "Self-registration is disabled on this server. Ask an administrator for an account."
      );
    }
    const existing = await this.prisma.client.user.findUnique({
      where: { email: input.email },
    });
    if (existing) {
      throw new ConflictException("Email already registered");
    }

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
    const profile = parseUserProfileInput({
      positions: input.positions,
      bio: input.bio,
    });

    const user = await this.prisma.client.user.create({
      data: {
        email: input.email,
        name: input.name ?? null,
        passwordHash,
        ...profile,
      },
      select: { id: true, email: true },
    });

    return user;
  }

  async login(input: LoginInput): Promise<SessionUser> {
    const user = await this.prisma.client.user.findUnique({
      where: { email: input.email },
      select: { id: true, email: true, passwordHash: true },
    });

    // Same error on missing user vs wrong password — don't leak account
    // existence via timing or response shape.
    if (!user || !user.passwordHash) {
      // Email is logged so a real account-takeover attempt can be correlated
      // across many tries; PII tradeoff is acceptable for an auth log.
      this.logger.warn(`Login failed (no user / no password): email="${input.email}"`);
      throw new UnauthorizedException("Invalid credentials");
    }

    const ok = await bcrypt.compare(input.password, user.passwordHash);
    if (!ok) {
      this.logger.warn(`Login failed (wrong password): email="${input.email}"`);
      throw new UnauthorizedException("Invalid credentials");
    }

    this.logger.info(`Login OK: userId=${user.id} email="${user.email}"`);
    return { id: user.id, email: user.email };
  }

  /**
   * Find or create a user from a verified Google OAuth profile. No password
   * is set — the user can later set one by going through "forgot password"
   * (when that exists) or by re-registering with the same email.
   */
  async findOrCreateGoogleUser(email: string, name: string | null): Promise<SessionUser> {
    const normalized = email.trim().toLowerCase();
    const existing = await this.prisma.client.user.findUnique({
      where: { email: normalized },
      select: { id: true, email: true },
    });
    if (existing) return existing;

    if (this.registrationDisabled) {
      throw new ForbiddenException(
        "Self-registration is disabled on this server. Ask an administrator for an account."
      );
    }
    const created = await this.prisma.client.user.create({
      data: { email: normalized, name },
      select: { id: true, email: true },
    });

    return created;
  }

  signSessionToken(user: SessionUser): string {
    return this.jwt.sign({ userId: user.id, email: user.email }, { expiresIn: `${SESSION_TTL_SECONDS}s` });
  }

  setSessionCookie(res: Response, token: string): void {
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: this.cookieSecure,
      sameSite: "lax",
      maxAge: SESSION_TTL_SECONDS * 1000,
      path: "/",
      domain: this.cookieDomain,
    });
  }

  clearSessionCookie(res: Response): void {
    res.clearCookie(SESSION_COOKIE, {
      httpOnly: true,
      secure: this.cookieSecure,
      sameSite: "lax",
      path: "/",
      domain: this.cookieDomain,
    });
  }

  // `sameSite: lax` (not strict) is deliberate: the OAuth callback is a
  // top-level GET navigation arriving cross-site from accounts.google.com, and
  // lax is the strictest policy that still sends the cookie on that hop.
  setOAuthStateCookie(res: Response, state: string): void {
    res.cookie(OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      secure: this.cookieSecure,
      sameSite: "lax",
      maxAge: OAUTH_STATE_TTL_SECONDS * 1000,
      path: "/",
      domain: this.cookieDomain,
    });
  }

  clearOAuthStateCookie(res: Response): void {
    res.clearCookie(OAUTH_STATE_COOKIE, {
      httpOnly: true,
      secure: this.cookieSecure,
      sameSite: "lax",
      path: "/",
      domain: this.cookieDomain,
    });
  }

  /** The signed-in user's own profile, as served by GET /auth/me. */
  async sessionProfile(userId: string) {
    return this.prisma.client.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        defaultWorkspaceId: true,
        positions: true,
        bio: true,
      },
    });
  }
}

export const SESSION_COOKIE_NAME = SESSION_COOKIE;
