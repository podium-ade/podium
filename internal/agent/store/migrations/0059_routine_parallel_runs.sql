-- A routine that starts a playbook right away and runs in each pull request's or ticket's
-- conversation may run in several of them at once (docs/agent.md, "Runs at once"). One run at a
-- time is the rule for a routine whose assistant keeps state, which every run rewrites; a run
-- that starts a playbook keeps none, so nothing is lost when two go together. Each
-- conversation still has one run of the routine at a time. 1 is every routine before.
alter table routines add column parallel_runs integer not null default 1;
alter table routines add constraint routines_parallel_runs_check
  check (parallel_runs between 1 and 10);
