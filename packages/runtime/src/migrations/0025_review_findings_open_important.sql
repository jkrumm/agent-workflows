-- `agw review covered` asks for the open important findings of every thread of a repo's last 30 days. They are few among
-- all findings, so the index holds only them.
create index review_findings_open_important on {{schema}}.review_findings (repo, thread)
  where tag = 'important' and disposition = 'open';
