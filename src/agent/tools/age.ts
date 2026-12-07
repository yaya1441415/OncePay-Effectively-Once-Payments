// How old a transfer is, in whole seconds.
// Pure: no AWS, no env vars, and "now" is passed in, so tests can fix the time.
export function ageSecondsFrom(createdAt: string, nowMs: number): number | null {
    const createdMs = Date.parse(createdAt);

    // Unreadable date: say "unknown" rather than a believable wrong number
    if (Number.isNaN(createdMs)) return null;

    // A clock slightly ahead can make createdAt look like the future: treat as age 0
    return Math.max(0, Math.floor((nowMs - createdMs) / 1000));
}