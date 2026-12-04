// Parses an integer input, with an error that names the input.
export function parseInteger(name: string, value: string, min: number): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed) || Number(trimmed) < min) {
    throw new Error(`Input ${name} must be a whole number of at least ${min}, not "${value}".`);
  }
  return Number(trimmed);
}

// Parses an optional integer input, which is undefined when empty.
export function parseOptionalInteger(name: string, value: string, min: number): number | undefined {
  return value.trim() === '' ? undefined : parseInteger(name, value, min);
}

// Parses a key prefix, which also names the endpoint artifact, so it is limited to characters valid in both.
export function parseName(value: string): string {
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(trimmed)) {
    throw new Error(
      `Input name must start with a letter or digit and contain only letters, digits, ".", "_" and "-", not "${value}".`,
    );
  }
  return trimmed;
}
