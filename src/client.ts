export interface Endpoint {
  host: string;
  port: number;
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
