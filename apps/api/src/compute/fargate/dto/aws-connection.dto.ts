import { z } from "zod";

/** Shape only — the ARN/region grammar and its error wording live in AwsConnectionService. */
export const connectAwsSchema = z.object({
  roleArn: z.string().max(2048).optional(),
  region: z.string().max(50).optional(),
});
export type ConnectAwsDto = z.infer<typeof connectAwsSchema>;
