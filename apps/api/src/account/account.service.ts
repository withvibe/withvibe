import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { verifyAnthropicKey, AnthropicKeyError } from "../common/anthropic-key";
import type { UpdateAccountDto } from "./dto/account.dto";

/** Prisma patch assembled from an UpdateAccountDto — only touched fields appear. */
type AccountPatch = Partial<{
  name: string | null;
  positions: string[];
  bio: string | null;
  defaultWorkspaceId: string | null;
  anthropicApiKey: string | null;
  githubToken: string | null;
  githubLogin: string | null;
  githubUserId: number | null;
}>;

/** Raw credential columns as selected from Prisma, before masking. */
type CredentialColumns = { anthropicApiKey: string | null; githubToken: string | null };

const ACCOUNT_PROFILE_SELECT = {
  id: true,
  email: true,
  name: true,
  positions: true,
  bio: true,
  defaultWorkspaceId: true,
  anthropicApiKey: true,
  githubToken: true,
  githubLogin: true,
} as const;

@Injectable()
export class AccountService {
  constructor(private readonly prisma: PrismaService) {}

  async me(userId: string) {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: { ...ACCOUNT_PROFILE_SELECT, createdAt: true },
    });
    if (!user) throw new NotFoundException("User not found");
    const adminMemberships = await this.prisma.client.workspaceMember.count({
      where: { userId, role: "admin" },
    });
    return { ...maskCredentials(user), isDeploymentAdmin: adminMemberships > 0 };
  }

  async update(userId: string, dto: UpdateAccountDto) {
    const patch: AccountPatch = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.positions !== undefined) patch.positions = dto.positions;
    if (dto.bio !== undefined) patch.bio = dto.bio;
    Object.assign(patch, await this.anthropicKeyPatch(dto.anthropicApiKey));
    Object.assign(patch, await this.githubTokenPatch(dto.githubToken));
    Object.assign(patch, await this.defaultWorkspacePatch(userId, dto.defaultWorkspaceId));

    const updated = await this.prisma.client.user.update({
      where: { id: userId },
      data: patch,
      select: ACCOUNT_PROFILE_SELECT,
    });
    return maskCredentials(updated);
  }

  /**
   * Personal Anthropic key: a string sets it, null clears it. Checked with
   * Anthropic before storing — a key that will not work is worth saying so
   * about here, rather than as "AI request failed" in a chat two steps later,
   * which names neither the key nor which of the three it was.
   */
  private async anthropicKeyPatch(key: string | null | undefined): Promise<AccountPatch> {
    if (key === undefined) return {};
    if (key === null) return { anthropicApiKey: null };
    try {
      await verifyAnthropicKey(key);
    } catch (err) {
      throw new BadRequestException(err instanceof AnthropicKeyError ? err.message : String(err));
    }
    return { anthropicApiKey: key };
  }

  /**
   * Personal GitHub token. Validated by asking GitHub who it belongs to: a
   * token that does not work is worth saying so about immediately rather than
   * at the next push, and the answer carries the login and numeric id that
   * make a commit appear as this person's on GitHub rather than only in
   * `git log`. Clearing the token clears the cached identity with it.
   */
  private async githubTokenPatch(token: string | null | undefined): Promise<AccountPatch> {
    if (token === undefined) return {};
    if (token === null) return { githubToken: null, githubLogin: null, githubUserId: null };
    const identity = await this.resolveGithubIdentity(token);
    return { githubToken: token, githubLogin: identity.login, githubUserId: identity.id };
  }

  /** null clears the default; a workspace id must belong to one of the user's memberships. */
  private async defaultWorkspacePatch(userId: string, workspaceId: string | null | undefined): Promise<AccountPatch> {
    if (workspaceId === undefined) return {};
    if (workspaceId === null) return { defaultWorkspaceId: null };
    const member = await this.prisma.client.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
    });
    if (!member) throw new ForbiddenException("Not a member of that workspace");
    return { defaultWorkspaceId: workspaceId };
  }

  /** Ask GitHub who a token belongs to. Throws with GitHub's own reason. */
  private async resolveGithubIdentity(token: string): Promise<{ login: string; id: number }> {
    let res: Response;
    try {
      res = await fetch("https://api.github.com/user", {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "user-agent": "withvibe",
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new BadRequestException(
        `Could not reach GitHub to check the token: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (res.status === 401) {
      throw new BadRequestException("GitHub rejected that token. Check it was copied in full and has not expired.");
    }
    if (!res.ok) {
      throw new BadRequestException(`GitHub returned ${res.status} when checking the token.`);
    }
    const body = (await res.json()) as { login?: unknown; id?: unknown };
    if (typeof body.login !== "string" || typeof body.id !== "number") {
      throw new BadRequestException("GitHub did not return an account for that token.");
    }
    return { login: body.login, id: body.id };
  }
}

/**
 * Never return the raw personal credentials — only whether each is set and a
 * masked hint (last 4 chars) so the UI can show "sk-…abcd" without exposing it.
 */
function maskCredentials<T extends CredentialColumns>({ anthropicApiKey, githubToken, ...safe }: T) {
  return {
    ...safe,
    anthropicKeySet: Boolean(anthropicApiKey),
    anthropicKeyHint: anthropicApiKey ? `…${anthropicApiKey.slice(-4)}` : null,
    githubTokenSet: Boolean(githubToken),
    githubTokenHint: githubToken ? `…${githubToken.slice(-4)}` : null,
  };
}
