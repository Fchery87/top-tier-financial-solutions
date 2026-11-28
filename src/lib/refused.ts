/** Thrown inside a transaction to roll it back and carry an expected refusal out to the caller. */
export class Refused<T> extends Error {
  constructor(readonly refusal: T) {
    super('refused');
  }
}
