# example-app

A small web shop: an API, a mailer that sends order mails over SMTP, and a job worker.

- `src/web`: the HTTP handlers (orders, payment webhook).
- `src/mailer`: the SMTP connection pool and the send path.
- `src/auth`: sessions and token checks.
- `src/jobs`: the background worker.
