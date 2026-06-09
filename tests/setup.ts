// Provide required env vars so config.ts loads in CI even without a .env file.
// `??=` leaves any real value (from .env) untouched.
process.env.SUPABASE_URL ??= 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test-service-role-key';
process.env.MAGIC_LINK_SECRET ??= 'test-magic-link-secret';
process.env.BASE_URL ??= 'http://localhost:3000';
