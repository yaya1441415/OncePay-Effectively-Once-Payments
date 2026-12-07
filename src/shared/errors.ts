// An Error whose name is a stable code (e.g. 'InvalidMessageBody').
// Handlers log error.name, so the name is what shows up in logs and alarms.
export function namedError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}
