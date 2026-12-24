import { Injectable } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { RuntimeRecorder } from "./runtime-recorder";

@Injectable()
export class ComputeRuntimeService extends RuntimeRecorder {
  constructor(prisma: PrismaService) {
    super(prisma.client);
  }
}
