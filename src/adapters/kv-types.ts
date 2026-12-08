// No @forge/* import here: pure modules and tests depend on this contract.
export type KvLike = {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, opts?: { failIfExists?: boolean }): Promise<void>;
  delete(key: string): Promise<void>;
};

export class KeyExistsError extends Error {
  constructor(key: string) {
    super(`Key already exists: ${key}`);
    this.name = "KeyExistsError";
  }
}
