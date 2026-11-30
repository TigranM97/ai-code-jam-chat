-- Usernames are unique ignoring case (§2.1.2). The register route already checks this, but two
-- sign-ups racing as "Bob" and "bob" could both pass that check; this index stops the second.
-- Prisma's schema can't express an expression index, so it lives only in this migration.
CREATE UNIQUE INDEX "users_username_lower_key" ON "users" (lower("username"));
