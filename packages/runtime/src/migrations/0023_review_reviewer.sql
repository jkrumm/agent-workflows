-- Who ran a review. `author_session` is the id of the session that called prepare (the change's author, when the caller
-- passes one). `reviewer` is the model id the submit named for the agent that produced the reply (`unknown`: none
-- named; `self`: none named by the author's own session). `agw review covered` does not count a job whose reviewer is
-- `unknown` or `self`. Expand-only: nullable columns; a row from before this migration (null) is a review as it was.
alter table {{schema}}.review_jobs add column author_session text;
alter table {{schema}}.review_jobs add column reviewer text;
