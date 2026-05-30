/**
 * Client-side error dictionary (#123)
 *
 * Maps raw API error codes and message patterns to human-readable text with
 * actionable next steps. Import `explainError` and use it wherever API errors
 * surface to the user instead of displaying raw codes or Postgres messages.
 *
 * Matching priority: `code` exact match first, then `pattern` regex against
 * the combined message+error string.
 */

type ErrorMapping = {
  code?: string;
  pattern?: RegExp;
  humanMessage: string;
  userAction?: string;
};

const dictionary: ErrorMapping[] = [
  // Auth / session
  {
    code: 'CSRF_INVALID_ORIGIN',
    humanMessage:
      'Your session expired or this page was loaded from an unexpected origin.',
    userAction: 'Refresh the page and try again.',
  },
  {
    code: 'UNAUTHORIZED',
    humanMessage:
      'You need to sign in (or set your admin token) to perform this action.',
    userAction: 'Set your admin token in the sidebar.',
  },
  {
    code: 'FORBIDDEN',
    humanMessage: 'Your account does not have permission to perform this action.',
    userAction: 'Contact your administrator to request access.',
  },
  {
    code: 'INVALID_API_KEY',
    humanMessage: 'The API key you provided is invalid or has expired.',
    userAction: 'Generate a new key in your account settings.',
  },

  // Rate limiting
  {
    pattern: /rate.?limit|429/i,
    humanMessage: 'Too many requests in a short window.',
    userAction: 'Wait 30 seconds and try again.',
  },

  // Circuit breaker / DB availability
  {
    pattern: /circuit.?breaker.*open/i,
    humanMessage: 'The database is temporarily unreachable. Auto-retrying.',
    userAction: 'No action needed — the system is recovering.',
  },
  {
    code: 'DATABASE_ERROR',
    humanMessage: 'A database error occurred while processing your request.',
    userAction: 'Try again in a moment. If the problem persists, contact support.',
  },

  // Validation
  {
    code: 'VALIDATION_ERROR',
    humanMessage: 'One or more fields are invalid.',
    userAction: 'Check the highlighted fields and correct any errors.',
  },
  {
    code: 'BAD_REQUEST',
    humanMessage: 'The request was malformed or missing required fields.',
    userAction: 'Check your input and try again.',
  },

  // Not found / conflict
  {
    code: 'NOT_FOUND',
    humanMessage: 'The requested resource could not be found.',
    userAction: 'Refresh the page — it may have been deleted.',
  },
  {
    code: 'CONFLICT',
    humanMessage: 'A conflict occurred — this resource may already exist.',
    userAction: 'Try a different name or identifier.',
  },

  // External services
  {
    code: 'EXTERNAL_SERVICE_ERROR',
    humanMessage: 'An external service returned an unexpected error.',
    userAction: 'Check your channel credentials (bot token, webhook URL, etc.).',
  },
  {
    pattern: /telegram|bot.*token|chat.*id/i,
    humanMessage: 'Telegram delivery failed — the bot token or chat ID may be incorrect.',
    userAction: 'Verify the bot token and chat ID in your channel settings.',
  },
  {
    pattern: /smtp|email.*deliver|mail/i,
    humanMessage: 'Email delivery failed — check your SMTP credentials.',
    userAction: 'Verify SMTP host, port, username and password in your channel settings.',
  },
  {
    pattern: /webhook|http.*5[0-9]{2}/i,
    humanMessage: 'Webhook delivery failed — the remote endpoint returned an error.',
    userAction: 'Verify the webhook URL is reachable and accepts POST requests.',
  },

  // Postgres leakage patterns
  {
    pattern: /operator does not exist.*uuid/i,
    humanMessage: 'A database type mismatch occurred.',
    userAction: 'Report this to the SkyNet team — a migration may be required.',
  },
  {
    pattern: /connection.*timeout|pool.*exhaust/i,
    humanMessage: 'The database connection timed out.',
    userAction: 'Try again in a moment. If the problem persists, check server load.',
  },
  {
    pattern: /unique.*violat|duplicate.*key/i,
    humanMessage: 'A record with that identifier already exists.',
    userAction: 'Use a different name or ID.',
  },
  {
    pattern: /foreign.*key.*violat/i,
    humanMessage: 'This action would break a related record.',
    userAction: 'Remove any dependent records first, then try again.',
  },

  // Generic server error (last resort)
  {
    code: 'INTERNAL_ERROR',
    humanMessage: 'An unexpected server error occurred.',
    userAction: 'Try again in a moment. If the problem persists, contact support.',
  },
  {
    pattern: /5[0-9]{2}|internal.*server.*error/i,
    humanMessage: 'The server encountered an unexpected error.',
    userAction: 'Try again in a moment.',
  },
];

export interface ExplainedError {
  headline: string;
  nextStep?: string;
}

/**
 * Map a raw API error object to a human-readable explanation.
 *
 * @param raw - Object with optional `code`, `message`, and `error` fields
 *              (matching the shape returned by `createErrorResponse` in lib/errors.ts)
 * @returns `{ headline, nextStep? }` — always returns something safe to show the user
 */
export function explainError(raw: {
  code?: string;
  message?: string;
  error?: string;
}): ExplainedError {
  const rawText = [raw.message, raw.error].filter(Boolean).join(' ');

  // 1. Exact code match
  if (raw.code) {
    const byCode = dictionary.find((e) => e.code === raw.code);
    if (byCode) {
      return { headline: byCode.humanMessage, nextStep: byCode.userAction };
    }
  }

  // 2. Pattern match against combined message text
  if (rawText) {
    const byPattern = dictionary.find((e) => e.pattern && e.pattern.test(rawText));
    if (byPattern) {
      return { headline: byPattern.humanMessage, nextStep: byPattern.userAction };
    }
  }

  // 3. Fallback — never leak the raw string
  return {
    headline: 'Something went wrong.',
    nextStep: 'Refresh the page and try again. Contact support if the problem persists.',
  };
}
