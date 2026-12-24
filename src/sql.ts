export type Value = string | number | null | Uint8Array;
export interface Sql {
  all(query: string, ...params: Value[]): Record<string, any>[];
  transaction<T>(run: () => T): T;
}
export const MB = 1024 ** 2;
