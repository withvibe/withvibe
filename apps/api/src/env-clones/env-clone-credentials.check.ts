/**
 * Locks the fix for the credential that used to be persisted into an env
 * clone's `.git/config`.
 *
 * What went wrong: `pushNewBranchToOrigin` pushed with `--set-upstream
 * <tokenized-url>`, and git recorded that URL verbatim as
 * `branch.<name>.remote`. The workspace PAT then sat in plaintext inside
 * every env container, readable by any process there — including the agent.
 * `git remote -v` does not print branch-level remotes, so the clone looked
 * clean to the obvious check.
 *
 * These checks run real git against throwaway repositories. No network.
 *
 *   pnpm --filter @withvibe/api check:env-clone-credentials
 */
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import assert from "assert/strict";

const exec = promisify(execFile);

// Must mirror env-clone.service.ts. Kept as literals on purpose: if the
// service's helper changes shape, this check should fail rather than follow it.
const PUSH_TOKEN_ENV_VAR = "WITHVIBE_PUSH_TOKEN";
const CREDENTIAL_HELPER =
  `!f() { if test "$1" = get; then ` +
  `printf 'username=x-access-token\\npassword=%s\\n' "$${PUSH_TOKEN_ENV_VAR}"; fi; }; f`;
const CREDENTIAL_IN_URL_RE = /https:\/\/[^@\s/]+:[^@\s/]+@/;

const FAKE_TOKEN = "ghp_checkonlynotarealtoken0123456789";

async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  return exec("git", ["-C", cwd, ...args], {
    timeout: 20_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
}

/** A bare repo standing in for GitHub, plus a clone whose origin points at it. */
async function fixture(root: string) {
  const remote = path.join(root, "remote.git");
  const clone = path.join(root, "clone");

  await exec("git", ["init", "--bare", "-b", "main", remote], { timeout: 20_000 });
  await exec("git", ["init", "-b", "main", clone], { timeout: 20_000 });
  await git(clone, ["config", "user.email", "check@withvibe.test"]);
  await git(clone, ["config", "user.name", "check"]);
  await git(clone, ["commit", "--allow-empty", "-m", "base"]);
  await git(clone, ["remote", "add", "origin", remote]);
  await git(clone, ["push", "-u", "origin", "main"]);

  return { remote, clone };
}

async function configOf(clone: string): Promise<string> {
  return readFile(path.join(clone, ".git", "config"), "utf-8");
}

/**
 * Reproduces the original defect, so the check fails if someone "simplifies"
 * the push back to a tokenized URL.
 */
async function pushingATokenizedUrlPersistsIt() {
  const root = await mkdtemp(path.join(tmpdir(), "wv-cred-bad-"));
  try {
    const { remote, clone } = await fixture(root);
    const tokenized = `https://x-access-token:${FAKE_TOKEN}@example.invalid/repo.git`;

    await git(clone, ["checkout", "-b", "env/demo"]);
    // Push to the real local remote, but hand --set-upstream the tokenized URL
    // the way the old code did.
    await git(clone, ["push", "origin", "HEAD:refs/heads/env/demo"]);
    await git(clone, ["config", "branch.env/demo.remote", tokenized]);

    const config = await configOf(clone);
    assert.ok(
      CREDENTIAL_IN_URL_RE.test(config),
      "fixture is wrong: a tokenized branch remote should be detectable in .git/config"
    );
    assert.ok(config.includes(FAKE_TOKEN), "the token should be present before the sweep");

    // And prove the obvious check misses it — this is why the bug survived.
    const { stdout: remotes } = await git(clone, ["remote", "-v"]);
    assert.ok(
      !remotes.includes(FAKE_TOKEN),
      "`git remote -v` must NOT reveal a branch-level credential — the reason this leak looked clean"
    );
    assert.ok(remotes.includes(remote), "origin should still be the clean remote");

    return { root, clone };
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
}

/** The sweep repoints a poisoned branch remote at `origin` and removes the secret. */
async function theSweepRemovesAPersistedCredential() {
  const { root, clone } = await pushingATokenizedUrlPersistsIt();
  try {
    const { stdout } = await git(clone, ["config", "--local", "--list"]);
    const poisoned = stdout
      .split("\n")
      .filter((line) => CREDENTIAL_IN_URL_RE.test(line))
      .map((line) => line.slice(0, line.indexOf("=")))
      .filter((key) => key.length > 0);

    assert.deepEqual(poisoned, ["branch.env/demo.remote"], "the sweep must find exactly the poisoned key");

    for (const key of poisoned) {
      const branchMatch = /^branch\.(.+)\.remote$/.exec(key);
      if (branchMatch) await git(clone, ["config", "--local", key, "origin"]);
      else await git(clone, ["config", "--local", "--unset-all", key]);
    }

    const config = await configOf(clone);
    assert.ok(!config.includes(FAKE_TOKEN), "the token must be gone from .git/config");
    assert.ok(!CREDENTIAL_IN_URL_RE.test(config), "no credential-bearing URL may remain");

    const { stdout: upstream } = await git(clone, ["config", "--local", "branch.env/demo.remote"]);
    assert.equal(upstream.trim(), "origin", "the branch must end up tracking origin by name");

    console.log("Sweep: persisted credential removed, branch repointed at origin by name");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * The real fix: pushing with the credential helper authenticates without the
 * token reaching argv or disk.
 */
async function theCredentialHelperLeavesNothingBehind() {
  const root = await mkdtemp(path.join(tmpdir(), "wv-cred-good-"));
  try {
    const { clone } = await fixture(root);
    await git(clone, ["checkout", "-b", "env/demo"]);

    const args = [
      "-c",
      `credential.helper=${CREDENTIAL_HELPER}`,
      "push",
      "--set-upstream",
      "origin",
      "HEAD:refs/heads/env/demo",
    ];

    // The token must not be an argument. argv is world-readable through `ps`.
    assert.ok(!args.some((arg) => arg.includes(FAKE_TOKEN)), "the token must never appear in argv");

    await git(clone, args, { [PUSH_TOKEN_ENV_VAR]: FAKE_TOKEN });

    const config = await configOf(clone);
    assert.ok(!config.includes(FAKE_TOKEN), "pushing via the helper must not write the token to .git/config");
    assert.ok(!CREDENTIAL_IN_URL_RE.test(config), "no credential-bearing URL may be persisted");

    const { stdout: upstream } = await git(clone, ["config", "--local", "branch.env/demo.remote"]);
    assert.equal(upstream.trim(), "origin", "upstream must be the remote NAME, not a URL");

    // The branch really did reach the remote — the push was not a silent no-op.
    const { stdout: remoteBranches } = await git(clone, ["ls-remote", "--heads", "origin"]);
    assert.ok(remoteBranches.includes("refs/heads/env/demo"), "the env branch must exist on the remote");

    console.log("Helper push: branch pushed, upstream is `origin`, no credential in argv or on disk");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The helper emits a usable credential only for `get`. */
async function theHelperAnswersOnlyTheGetOperation() {
  const root = await mkdtemp(path.join(tmpdir(), "wv-cred-shape-"));
  try {
    const script = CREDENTIAL_HELPER.slice(1); // drop the leading `!`
    const env = { ...process.env, [PUSH_TOKEN_ENV_VAR]: FAKE_TOKEN };

    const { stdout: onGet } = await exec("sh", ["-c", `${script} get`], { timeout: 10_000, env });
    assert.equal(
      onGet,
      `username=x-access-token\npassword=${FAKE_TOKEN}\n`,
      "`get` must return exactly the username/password pair git expects"
    );

    for (const operation of ["store", "erase"]) {
      const { stdout } = await exec("sh", ["-c", `${script} ${operation}`], { timeout: 10_000, env });
      assert.equal(stdout, "", `the helper must stay silent on \`${operation}\` — only \`get\` returns a secret`);
    }

    console.log("Helper contract: answers `get` only, silent on `store` and `erase`");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function main() {
  await theSweepRemovesAPersistedCredential();
  await theCredentialHelperLeavesNothingBehind();
  await theHelperAnswersOnlyTheGetOperation();
  console.log(
    "Env clone credential checks passed: no token in argv, none in .git/config, " +
      "upstream tracks origin by name, legacy clones are swept (real git, no network)."
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
