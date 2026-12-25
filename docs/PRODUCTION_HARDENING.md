# Production hardening and release gate

This branch is a staging candidate, not authorization to expose the system to the internet.

## Local development

Use Node.js 24 LTS for development and production. Copy root `.env.example` to `.env`. Set the existing PostgreSQL volume's current password (or rotate the role password using your authenticated PostgreSQL administrator and update both environment files). Do not delete a database volume to fix a password mismatch. Set `apps/api/.env` and `apps/web/.env.local` from their templates. Use the same randomly generated JWT secret in both.

Run `npm ci`, `npm run db:start`, `npm run db:migrate`, then `npm run dev`. Seed only a disposable development database; the seed script deletes existing data. The full Docker development stack is opt-in with `npm run docker:up`.

## Production staging

Use a fresh server and a new database volume, not the existing student project data. Configure `.env.production` from `.env.production.example`. Generate unique high-entropy database and JWT secrets in a password manager or local secure generator (JWT secret at least 48 characters; use a 64-character hex secret). Generate a separate POSTGRES_APP_PASSWORD. URL-encode passwords in the connection URLs. MIGRATION_DATABASE_URL uses library_owner and POSTGRES_PASSWORD. DATABASE_URL uses the restricted library_app and POSTGRES_APP_PASSWORD. Example runtime format: `postgresql://library_app:REPLACE@postgres:5432/library_system?schema=public`.

The separate Compose configuration builds Node 24 images, runs Prisma migrations, then exposes only the HTTPS gateway. The API and database are not published. Production signup, Google login, external AI and Python execution are disabled by default. Local protected file storage is required. SMTP is optional until verified; password-reset delivery must be tested before real user onboarding.

Validate the configuration on a staging host, including Docker builds, migration deployment, restart behavior, login with all roles, CSRF, access to files, reservations and returns, backup/restore and HTTPS. Do not run demo seed in production.

Provision only university-authorized users using the compiled `dist/src/scripts/provision-user.js` script inside the API container, with temporary environment variables supplied securely: PROVISION_EMAIL, PROVISION_NAME, PROVISION_ROLE, PROVISION_PASSWORD, optional PROVISION_STUDENT_ID, PROVISION_STAFF_ID, PROVISION_FACULTY_ID, PROVISION_COURSES. Verify identity and role outside the application before creating an account. Never commit or paste passwords into shell history. Existing account updates and course assignments need an administrator-verified workflow.

## Required before public launch

- Rotate previously committed or reused credentials, including JWT, database, pgAdmin, SMTP, OAuth, S3 and AI provider keys where applicable. Remove or deactivate all seeded accounts from any database that will be accessible to real users.
- Backup data, inspect duplicate active reservations (including APPROVED), then test migrations against a copy. The new uniqueness migration intentionally fails rather than silently deleting records. All existing sessions and unused reset/verification tokens are invalidated.
- Verify real PostgreSQL integration tests, concurrent reservations and returns, and browser tests. Test private uploaded PDFs and avatars using every role, including unauthenticated access.
- Obtain authorization for institutional branding, copyrighted materials and real student data. Review privacy retention and external AI data processing. For external AI, require approval, a provider data policy and account-level spend limits; free model availability and tool compatibility are not guaranteed. Do not enable Python execution in production.
- Run a dependency audit on the actual release lockfile, remove critical/high runtime issues, scan container images, and run security checks in CI. Do not release with unresolved critical/high vulnerabilities.
- Establish SMTP delivery, monitoring, backups, tested recovery, administrator MFA or institutional SSO, and rate limiting across replicas before production.
- A staging build must pass the full gate before DNS or public access is enabled. No deployment was performed by this branch.

## Functional trade-offs

Instructors and general staff cannot upload or edit library materials. Course membership is no longer self-editable. Uploaded files require authentication and the corresponding catalog/material access, and newly uploaded production materials are restricted to PDF until a malware scanning pipeline is available. External document fetches are limited to known HTTPS catalog sources and reject redirects. Legacy S3 URLs require a private-bucket migration. AI requests have a persistent daily limit; production external processing remains disabled unless explicitly approved. These changes intentionally prioritize data protection over unverified features.

The new production database initialization grants the runtime account DML on application tables, not DDL or superuser privileges. On an existing volume the init script does not run; provision the roles and grants separately before migration.

The API production image uses a separate migration image and prunes developer-only dependencies from its runtime. The web image uses Next.js standalone output. Docker images have not been built or exercised in this audit environment. Use the release-check script before staging, then validate the containers and database migrations.

Run `npm run release:check` from the repository root after installing the locked dependencies. It generates Prisma, checks both TypeScript projects, runs unit tests, blocks high and critical production dependency findings, and builds both applications. It does not deploy or run destructive database tests.
