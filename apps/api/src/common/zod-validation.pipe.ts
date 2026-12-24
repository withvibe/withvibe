import { BadRequestException, Injectable, type PipeTransform } from "@nestjs/common";
import type { ZodType } from "zod";

/**
 * Validates and normalizes a request body against a zod schema at the HTTP
 * edge, so services receive typed, already-normalized DTOs and never touch
 * raw `unknown` payloads. Usage:
 *
 *   @Post()
 *   create(@Body(new ZodValidationPipe(createThingSchema)) dto: CreateThingDto) {}
 *
 * All schema issues are reported together (first line per field), matching
 * the product's "show every blocker at once" convention.
 */
@Injectable()
export class ZodValidationPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;
    const details = result.error.issues
      .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
      .join("; ");
    throw new BadRequestException(details);
  }
}
