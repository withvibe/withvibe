import { BadRequestException, ForbiddenException, Injectable } from "@nestjs/common";

export type GithubLocator = { owner: string; repo: string };

export function parseGithubUrl(url: string): GithubLocator | null {
  // matches https://github.com/owner/repo(.git) or git@github.com:owner/repo(.git)
  const m = url.match(/github\.com[/:]([^/]+)\/([^/.]+?)(?:\.git)?(?:\/)?$/) || null;
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

export function injectTokenIntoRemote(url: string, token: string): string | null {
  if (url.startsWith("https://")) {
    // https://github.com/owner/repo.git → https://x-access-token:TOKEN@github.com/...
    return url.replace(/^https:\/\//, `https://x-access-token:${token}@`);
  }
  if (url.startsWith("git@")) {
    // SSH — convert to HTTPS-with-token so we don't depend on ssh-agent.
    const m = url.match(/^git@([^:]+):(.+)$/);
    if (!m) return null;
    const host = m[1];
    const path = m[2].replace(/^\/+/, "");
    return `https://x-access-token:${token}@${host}/${path}`;
  }
  return null;
}

/**
 * Anti-corruption layer for the GitHub REST API. Every fetch to
 * api.github.com, every Authorization header, and every GitHub response shape
 * lives in this one file — after the token-theft incident, GitHub-credential
 * knowledge concentrates here so there is a single audited surface.
 */
@Injectable()
export class GithubApiClient {
  // ---- create PR ------------------------------------------------------

  async createPullRequest(
    token: string,
    locator: GithubLocator,
    input: { title: string; body: string; head: string; base: string }
  ): Promise<{ number: number; url: string }> {
    const res = await fetch(`https://api.github.com/repos/${locator.owner}/${locator.repo}/pulls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // GitHub returns 422 if a PR already exists — surface a friendlier hint.
      if (res.status === 422 && text.includes("pull request already exists")) {
        const existing = await this.findExistingPr(token, locator, input.head);
        if (existing) return existing;
      }
      if (res.status === 401) {
        throw new ForbiddenException(`GitHub rejected the token (401): ${text.slice(0, 200)}`);
      }
      throw new BadRequestException(`GitHub PR create failed (${res.status}): ${text.slice(0, 300)}`);
    }
    const pr = (await res.json()) as { number: number; html_url: string };
    return { number: pr.number, url: pr.html_url };
  }

  // ---- merge to base (skip PR) ---------------------------------------

  async mergeToBase(
    token: string,
    locator: GithubLocator,
    input: { base: string; head: string }
  ): Promise<{ sha: string; merged: boolean; message?: string }> {
    const res = await fetch(`https://api.github.com/repos/${locator.owner}/${locator.repo}/merges`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({
        base: input.base,
        head: input.head,
        commit_message: `Merge ${input.head} into ${input.base}`,
      }),
    });

    if (res.status === 204) {
      // Nothing to merge — the base already contains these commits.
      return { sha: "", merged: false, message: "Base already up to date" };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status === 401) {
        throw new ForbiddenException(`GitHub rejected the token (401): ${text.slice(0, 200)}`);
      }
      if (res.status === 404) {
        throw new BadRequestException(
          `Branch not found on remote. Did you push ${input.head}? (${text.slice(0, 200)})`
        );
      }
      if (res.status === 409) {
        throw new BadRequestException(
          `Merge conflict — this branch can't be auto-merged into ${input.base}. Resolve it via a PR. (${text.slice(0, 200)})`
        );
      }
      if (res.status === 422) {
        throw new BadRequestException(
          `GitHub refused the merge (422). This usually means a branch-protection rule on ${input.base} requires a pull request. (${text.slice(0, 300)})`
        );
      }
      throw new BadRequestException(`GitHub merge failed (${res.status}): ${text.slice(0, 300)}`);
    }
    const body = (await res.json()) as { sha: string };
    return { sha: body.sha, merged: true };
  }

  private async findExistingPr(
    token: string,
    locator: GithubLocator,
    headBranch: string
  ): Promise<{ number: number; url: string } | null> {
    const res = await fetch(
      `https://api.github.com/repos/${locator.owner}/${locator.repo}/pulls?state=open&head=${locator.owner}:${headBranch}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      }
    );
    if (!res.ok) return null;
    const list = (await res.json()) as { number: number; html_url: string }[];
    if (list.length === 0) return null;
    return { number: list[0].number, url: list[0].html_url };
  }
}
