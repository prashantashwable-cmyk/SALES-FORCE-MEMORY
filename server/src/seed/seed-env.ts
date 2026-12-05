// Imported first by seed-cli so these defaults apply before config.ts is evaluated.
// The seed logs in as many demo users in a few seconds; production limits stay unchanged.
process.env.LOGIN_RATE_LIMIT_PER_MINUTE ??= '10000';
process.env.RATE_LIMIT_PER_MINUTE ??= '100000';
