import type { z } from "zod";

// The connector found a record in the storage that it did not write in this form.
export class ConnectorStateUnreadable extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`${key} does not hold what the connector stores there`);
    this.name = "ConnectorStateUnreadable";
    this.key = key;
  }
}

export function storedAs<Stored>(schema: z.ZodType<Stored>, key: string, value: unknown): Stored {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ConnectorStateUnreadable(key);
  }
  return parsed.data;
}
