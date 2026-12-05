export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'BAD_REQUEST', message, details);
export const unauthorized = (message = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'You do not have permission to perform this action') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (what = 'Record') => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const conflict = (message: string, details?: unknown) => new AppError(409, 'CONFLICT', message, details);
/** A business rule / guardrail blocked the operation. `details` lists unmet requirements. */
export const ruleViolation = (message: string, details?: unknown) => new AppError(422, 'BUSINESS_RULE', message, details);

interface PgError {
  code?: string;
  message?: string;
  detail?: string;
  constraint?: string;
}

/** Translate PostgreSQL errors into API errors without leaking internals. */
export function mapDbError(err: unknown): AppError | null {
  const e = err as PgError;
  if (!e || typeof e.code !== 'string') return null;
  const msg = e.message ?? '';
  switch (e.code) {
    case '23505':
      return conflict(`Duplicate record (${e.constraint ?? 'unique constraint'})`, { constraint: e.constraint });
    case '23503':
      return badRequest(`Referenced record does not exist (${e.constraint ?? 'foreign key'})`);
    case '23514':
      return new AppError(422, 'CONSTRAINT', `Value violates rule ${e.constraint ?? ''}`.trim(), { constraint: e.constraint });
    case '23502':
      return badRequest('A required value is missing');
    case '22P02':
      return badRequest('Invalid identifier or value format');
    case '42501':
      return forbidden(msg.includes('row-level security') ? 'Access denied by data isolation policy' : 'Access denied');
    case 'P0001':
      if (msg.startsWith('IMMUTABLE_RECORD')) return new AppError(409, 'IMMUTABLE_RECORD', msg.replace(/^IMMUTABLE_RECORD:\s*/, ''));
      if (msg.startsWith('QUOTATION_LOCKED')) return new AppError(409, 'QUOTATION_LOCKED', msg.replace(/^QUOTATION_LOCKED:\s*/, ''));
      return new AppError(422, 'BUSINESS_RULE', msg);
    default:
      return null;
  }
}
