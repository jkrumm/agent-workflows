-- The latest done root runs of a workflow (the runaway cap's history, `Journal.wallP95S`). Postgres guesses that
-- `id = root_id` keeps 0.5 % of the rows, so with `runs_workflow_done` alone it reads and sorts every run of a busy
-- workflow. The included columns are the rest those reads take: an index-only walk is what makes the planner stop at the
-- limit there too (without them it uses this index and still reads every run).
create index runs_workflow_done_root on {{schema}}.runs (workflow, finished_at) include (started_at, id)
  where status = 'done' and id = root_id;
