# Herdchestra 8.5.8

The tested 8.5.7.a bug fixes and runtime tightenings, using the 8.5.6 prompt treatment.
The fork's frozen blog snapshot, disk/in-memory metadata, repo-rules
fallback, strict fork matching and unpruned tool-frame checks are retained.
The native task batch sends shared context once instead of duplicating it in
each task. Scheduling still counts native async jobs and marks unknown host
counts rather than presenting them as known idle capacity.

The system constitutions, schemas' prose, role reminders, tool replies, control
descriptions and model-facing receipts use 8.5.6 wording. The functional
repo-rules fallback and minimum unknown-count status necessarily change some
model inputs; no 8.5.7 prompt rewrite is included.
