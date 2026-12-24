import { z } from "zod";
import { StorageMode } from "@withvibe/db";
import { patchText } from "../../common/zod-fields";

/** `mode` values come from the Prisma enum — never re-spelled as literals. */
export const updateStorageSchema = z.object({
  mode: z.enum(StorageMode).optional(),
  localPath: patchText(),
  s3Bucket: patchText(),
  s3Region: patchText(),
  s3Prefix: patchText(),
  s3AccessKeyId: patchText(),
  s3SecretAccessKey: patchText(),
});
export type UpdateStorageDto = z.infer<typeof updateStorageSchema>;
