// The scope names what a channel puts on the wire and in the run's cache: the first word of the gate's greeting, the
// audience of OIDC tokens, the name and path of the key in the Actions cache, and the name in the certificate. Two
// channels in a run that have the same scope and the same id would share a key, so give each product of its own a
// scope. Workers must use the scope of the coordinator that hosts the channel.
export const DEFAULT_SCOPE = 'bored-ci';

// A scope is a lower case word with digits and single hyphens, which every place that holds it can take.
export function checkScope(scope: string): string {
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(scope)) {
    throw new Error(`The scope of a channel must be lower case words joined by hyphens, not "${scope}".`);
  }
  return scope;
}
