/** Atomic delegate/transaction test double, NOT proof of Postgres semantics. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;
const names = [
  "env",
  "computeLaunchIntent",
  "computeEnvLifecycle",
  "computeLifecycleEvent",
  "computeRuntimeObservation",
  "cloudComputeBudget",
  "cloudComputeReservation",
  "cloudBudgetSignal",
];
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === "OR") return (value as Row[]).some((w) => matches(row, w));
    if (key === "AND") return (value as Row[]).every((w) => matches(row, w));
    if (value !== null && typeof value === "object" && !(value instanceof Date)) {
      return Object.entries(value as Row).every(([op, v]) => {
        if (op === "in") return (v as unknown[]).includes(row[key]);
        if (op === "lt") return row[key] < v;
        if (op === "lte") return row[key] <= v;
        if (op === "gt") return row[key] > v;
        if (op === "gte") return row[key] >= v;
        throw new Error(`Unsupported test query ${op}`);
      });
    }
    return row[key] instanceof Date && value instanceof Date
      ? row[key].getTime() === value.getTime()
      : row[key] === value;
  });
}
function update(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined)
      row[key] = value && typeof value === "object" && "increment" in value ? row[key] + value.increment : value;
  }
  row.updatedAt = new Date();
}
export class MemoryDb {
  tables = new Map(names.map((name) => [name, [] as Row[]]));
  rawStatements: string[] = [];
  private tail: Promise<void> = Promise.resolve();
  readonly client: Row;
  constructor() {
    const delegate = (name: string) => {
      const rows = () => this.tables.get(name)!;
      const find = (args: Row) => rows().find((r) => matches(r, args.where));
      const create = (data: Row) => {
        const unique =
          name === "computeLaunchIntent"
            ? ["id", "activeEnvId", "taskDefinitionArn", "taskArn"]
            : [name === "computeRuntimeObservation" ? "taskArn" : name === "computeEnvLifecycle" ? "envId" : "id"];
        if (
          rows().some((r) =>
            unique.some((key) => data[key] !== undefined && data[key] !== null && r[key] === data[key])
          )
        )
          throw new Error("Unique constraint");
        const now = new Date();
        const defaults: Row = {
          computeLaunchIntent: {
            state: "prepared",
            cancelRequestedAt: null,
            taskArn: null,
            firstSubmittedAt: null,
            leaseUntil: null,
            attempts: 0,
            lastError: null,
          },
          computeLifecycleEvent: {
            state: "pending",
            attempts: 0,
            nextAttemptAt: now,
            receivedAt: now,
            processedAt: null,
            lastError: null,
          },
          computeRuntimeObservation: {
            startedAt: null,
            stoppedAt: null,
            providerCreatedAt: null,
            pullStartedAt: null,
            cpu: null,
            memory: null,
            firstObservedAt: now,
            unresolvedSince: null,
            lastEventVersion: 0,
          },
          cloudComputeReservation: { launchIntentId: null, settledAt: null },
        };
        const row = {
          createdAt: now,
          updatedAt: now,
          ...(defaults[name] ?? {}),
          ...Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
        };
        rows().push(row);
        return structuredClone(row);
      };
      return {
        create: async ({ data }: Row) => create(data),
        upsert: async ({ where, create: initial, update: changes }: Row) => {
          const row = find({ where });
          if (row) {
            update(row, changes);
            return structuredClone(row);
          }
          return create(initial);
        },
        createMany: async ({ data, skipDuplicates }: Row) => {
          let count = 0;
          for (const row of Array.isArray(data) ? data : [data]) {
            try {
              create(row);
              count++;
            } catch (err) {
              if (!skipDuplicates) throw err;
            }
          }
          return { count };
        },
        findUnique: async (args: Row) => {
          const row = find(args);
          return row ? structuredClone(row) : null;
        },
        findUniqueOrThrow: async (args: Row) => {
          const row = find(args);
          if (!row) throw new Error("Missing row");
          return structuredClone(row);
        },
        findMany: async (args: Row = {}) => {
          let found = rows().filter((r) => matches(r, args.where));
          if (args.orderBy) {
            const [key, direction] = Object.entries(args.orderBy)[0];
            found = [...found].sort(
              (a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * (direction === "desc" ? -1 : 1)
            );
          }
          return structuredClone(found.slice(0, args.take ?? found.length));
        },
        count: async (args: Row) => rows().filter((r) => matches(r, args.where)).length,
        update: async ({ where, data }: Row) => {
          const row = find({ where });
          if (!row) throw new Error("Missing row");
          update(row, data);
          return structuredClone(row);
        },
        updateMany: async ({ where, data }: Row) => {
          const found = rows().filter((r) => matches(r, where));
          found.forEach((r) => update(r, data));
          return { count: found.length };
        },
      };
    };
    this.client = Object.fromEntries(names.map((name) => [name, delegate(name)]));
    this.client.$queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      this.rawStatements.push(sql);
      if (sql.includes('FROM "ComputeLifecycleEvent"')) {
        const due = this.tables
          .get("computeLifecycleEvent")!
          .find((r) => r.state === "pending" && r.nextAttemptAt <= values[0]!);
        return due ? [{ id: due.id }] : [];
      }
      if (sql.includes('FROM "Env"'))
        return this.tables
          .get("env")!
          .filter((r) => r.id === values[0])
          .map((r) => ({ id: r.id }));
      if (sql.includes('FROM "ComputeLaunchIntent"'))
        return this.tables
          .get("computeLaunchIntent")!
          .filter((r) => r.id === values[0])
          .map((r) => ({ id: r.id }));
      if (sql.includes("pg_advisory_xact_lock")) return [];
      throw new Error("Unknown raw test query");
    };
    this.client.$transaction = async (fn: (tx: Row) => Promise<unknown>) => {
      const previous = this.tail;
      let release!: () => void;
      this.tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      const snapshot = structuredClone(this.tables);
      try {
        return await fn(this.client);
      } catch (err) {
        this.tables = snapshot;
        throw err;
      } finally {
        release();
      }
    };
  }
  rows(name: string): Row[] {
    return this.tables.get(name)!;
  }
}
