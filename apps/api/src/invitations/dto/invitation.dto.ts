import { z } from "zod";
import { WorkspaceRole } from "@withvibe/db";
import { patchText } from "../../common/zod-fields";

/**
 * Invitation creation. `email` is optional (a link-only invitation has none);
 * `role` defaults to member — granting admin must be said explicitly.
 */
export const createInvitationSchema = z.object({
  email: patchText(320),
  role: z.enum(WorkspaceRole).default(WorkspaceRole.member),
});
export type CreateInvitationDto = z.infer<typeof createInvitationSchema>;
