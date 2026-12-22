/** The browser's calendar day, the value of a date input. */
export function localToday(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

/** The stored time of a chosen send date: today is sent "now"; another day is stored at noon UTC so it reads as that day in every US time zone. */
export function sentAtFor(sentOn: string): string {
  return sentOn && sentOn !== localToday() ? `${sentOn}T12:00:00.000Z` : new Date().toISOString();
}
