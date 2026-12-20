# Herdchestra 8.5.0

This release promotes the tested Herd+ .d treatment without changing its
runtime behavior.

- The main solver, child solvers, and their Criticizers receive the shared
  constitution preamble. Criticizers receive only the review-relevant
  constitution and retain their existing role boundaries.
- Committed blog updates reach the main solver and live child solvers in the
  same root on their next natural request. No extra turn is started.
- When Herdchestra is engaged, OMP sends full tool and parameter descriptions.
  Ordinary, unengaged native sessions retain their normal setting.
