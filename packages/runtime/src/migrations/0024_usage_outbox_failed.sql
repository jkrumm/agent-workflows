-- A step whose calls all failed records no tokens and cost 0, yet each failed call is an `error` row of the usage
-- projection: the outbox claims such a step too (`UsageOutbox.claim`). The index follows the query; it is built under a
-- new name first so the outbox never runs without one, then the old one goes.
create index steps_usage_outbox_failed on {{schema}}.steps (finished_at)
  where argo_synced_at is null and argo_error is null and status in ('done', 'failed', 'cancelled')
    and (tokens_input > 0 or tokens_output > 0 or tokens_cache_read > 0 or tokens_cache_write > 0
      or tokens_reasoning > 0 or cost > 0 or jsonb_path_exists(usage_by_model, '$.*.failed'));
drop index if exists {{schema}}.steps_usage_outbox;
