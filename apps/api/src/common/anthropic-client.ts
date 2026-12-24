import Anthropic from "@anthropic-ai/sdk";

/**
 * Build an Anthropic client for a credential that may be either kind.
 *
 * Two different secrets land in the same `anthropicApiKey` field:
 *
 *   - `sk-ant-api…` — a real API key, sent as `x-api-key`.
 *   - `sk-ant-oat…` — an OAuth access token, as issued to a Claude Code
 *     subscription. It must be sent as `Authorization: Bearer` together with
 *     the oauth beta header; as `x-api-key` the API returns a bare 401.
 *
 * Getting this wrong fails in a way that points at the wrong thing: the token
 * works perfectly in chat (the Agent SDK distinguishes the two in
 * ChatStreamService.buildAnthropicEnv), so every direct call that didn't
 * distinguish them reported "your key is invalid" about a key that was fine.
 *
 * One place that knows the difference, so a call site only has to hold a
 * credential — not a theory about which kind it is.
 */
export function createAnthropicClient(credential: string): Anthropic {
  if (credential.startsWith("sk-ant-oat")) {
    return new Anthropic({
      // Explicitly null: the SDK otherwise picks ANTHROPIC_API_KEY up from the
      // environment and sends both headers.
      apiKey: null,
      authToken: credential,
      defaultHeaders: { "anthropic-beta": "oauth-2025-04-20" },
    });
  }
  return new Anthropic({ apiKey: credential });
}
