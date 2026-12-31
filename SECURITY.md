# Security Policy

## Reporting a vulnerability

**Please do not open a public issue for a suspected vulnerability.**

Email **[charles@courthive.com](mailto:charles@courthive.com)** with:

- what the issue is and which version you found it on,
- a reproduction — the smallest request or call sequence that demonstrates it,
- what an attacker gets out of it.

You can expect an acknowledgement within a few days. If the report is confirmed, you will be told
when a fix is released, and credited in the release notes unless you would rather not be.

## Supported versions

This is a service, not a library: security fixes go into the **latest release** only. Run the
latest release.

## Scope

`courthive-query` is the read side of the CourtHive platform. It consumes the projection outbox that
`competition-factory-server` writes and serves reads from flattened SQL tables. Public reads are
gated by SQL visibility predicates evaluated at query time (published, embargo lifted); every other
route verifies a HiveID token (ES256 or ES384, by the key) and, where it says so, a role (`score`, `admin`/`superadmin`)
or a current provider membership. All guards fail closed. The realistic issues are these:

- **Unpublished data through a public read** — a public route that returns a tournament or match
  that is not published, or whose embargo or `visible_from` has not passed, or personal data
  beyond what the public view shows.
- **A route reachable without the right token** — a signed-in, `score`-role, admin or operator
  route that accepts a missing, expired, wrongly signed or wrong-audience token, or a token
  without the role or provider membership it requires.
- **Reads across providers or people** — an operator or `/me` read that returns another
  provider's or another person's records.
- **Untrusted input handled unsafely** — a query parameter, path segment or point-history body
  that causes SQL injection, unbounded work, or a crash.
- **A supply-chain problem** — anything unexpected in this repository's dependencies or build.

Out of scope here: the services this one depends on (the mutation server that writes the outbox,
the identity service that issues tokens). If you are unsure where an issue belongs, send it to the
address above anyway and it will be routed.
