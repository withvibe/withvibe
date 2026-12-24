import { execFile } from "child_process";
import { promisify } from "util";

const exec = promisify(execFile);

/**
 * Supplying a GitHub token to git WITHOUT putting it in the URL.
 *
 * `git clone https://x-access-token:<token>@github.com/...` works, but git
 * records that URL verbatim as `remote.origin.url`, so the token ends up in
 * plaintext in `.git/config` — readable by anything that can read the clone,
 * including the agent running inside an env container. It is also brittle in a
 * way that is easy to misread: rotate the token and every later `fetch`,
 * `ls-remote` and `push` fails with "Invalid username or token" against a
 * remote that looks perfectly correct, because the *clone* still carries the
 * old secret. Nothing in the UI points at the stale URL.
 *
 * Instead: clone the canonical URL, and pass the credential per-invocation
 * through a helper that reads it from this process's environment.
 */

/** Env var the helper reads the token from. Never appears in argv. */
export const GIT_TOKEN_ENV_VAR = "WITHVIBE_GIT_TOKEN";

/**
 * A `!`-prefixed credential helper value is run as a shell command; git passes
 * the operation as `$1` and reads `username`/`password` from stdout. Answering
 * only `get` means `store`/`erase` are no-ops — git never asks us to persist
 * anything, and the helper exits 0 either way (an exit 1 on `store` makes git
 * treat the whole operation as failed).
 */
export const GIT_CREDENTIAL_HELPER =
  `!f() { if test "$1" = get; then ` +
  `printf 'username=x-access-token\\npassword=%s\\n' "$${GIT_TOKEN_ENV_VAR}"; fi; }; f`;

/** `https://user:secret@host` — a credential embedded in a config value. */
export const CREDENTIAL_IN_URL_RE = /https:\/\/[^@\s/]+:[^@\s/]+@/;

/** `-c credential.helper=…` args for a git invocation that needs the token. */
export function credentialArgs(): string[] {
  return ["-c", `credential.helper=${GIT_CREDENTIAL_HELPER}`];
}

/** Process env for a git invocation that needs the token. */
export function credentialEnv(token: string | null | undefined): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    [GIT_TOKEN_ENV_VAR]: token ?? "",
  };
}

/** Drop the credential out of a message before it reaches a log or the UI. */
export function redactCredentials(text: string): string {
  return text.replace(/https:\/\/[^/\s@]+:[^/\s@]+@/g, "https://***@");
}

/**
 * Remove any credential that has made it into a clone's `.git/config`, and
 * report what was found.
 *
 * Runs on clones we didn't necessarily create, so a clone made before the
 * tokenized-URL fix heals itself the next time it is touched instead of
 * carrying the secret — and failing against a rotated token — until it is
 * deleted and re-cloned.
 *
 * `remote.<name>.url` is rewritten to its canonical form rather than unset:
 * unsetting it would leave a clone with no remote at all.
 */
export async function stripPersistedCredentials(clonePath: string, onFound?: (key: string) => void): Promise<string[]> {
  const { stdout } = await exec("git", ["-C", clonePath, "config", "--local", "--list"], {
    timeout: 10_000,
  }).catch(() => ({ stdout: "" }) as { stdout: string });

  const poisoned: { key: string; value: string }[] = [];
  for (const line of stdout.split("\n")) {
    if (!CREDENTIAL_IN_URL_RE.test(line)) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    poisoned.push({ key: line.slice(0, eq), value: line.slice(eq + 1) });
  }

  const cleaned: string[] = [];
  for (const { key, value } of poisoned) {
    onFound?.(key);
    cleaned.push(key);

    // A remote URL keeps pointing at the same repository, minus the secret.
    if (/^remote\..+\.url$/.test(key)) {
      await exec("git", ["-C", clonePath, "config", "--local", key, stripCredentialFromUrl(value)], {
        timeout: 10_000,
      }).catch(() => {});
      continue;
    }
    // A branch whose upstream was a tokenized URL is repointed at `origin`.
    if (/^branch\..+\.remote$/.test(key)) {
      await exec("git", ["-C", clonePath, "config", "--local", key, "origin"], {
        timeout: 10_000,
      }).catch(() => {});
      continue;
    }
    await exec("git", ["-C", clonePath, "config", "--local", "--unset-all", key], {
      timeout: 10_000,
    }).catch(() => {});
  }
  return cleaned;
}

/** `https://user:secret@github.com/o/r.git` → `https://github.com/o/r.git` */
export function stripCredentialFromUrl(url: string): string {
  return url.replace(/^(https:\/\/)[^/\s@]+:[^/\s@]+@/, "$1");
}
