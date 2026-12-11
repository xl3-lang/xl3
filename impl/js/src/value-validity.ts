import { xtlError } from './error-codes.js';

/** ADR-0017: nonfinite numbers flow as empty; a Date must be a valid instant. */
export function normalizeFiniteValue<T>(value: T): T | '' {
  if (typeof value === 'number' && !Number.isFinite(value)) return '';
  if (value instanceof Date && !Number.isFinite(value.getTime())) {
    throw xtlError('xl3/eval/type-mismatch', 'Date result is outside the supported calendar range');
  }
  return value;
}
