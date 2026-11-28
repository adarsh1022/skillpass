-- Runs once, on first start of an empty Postgres volume (docker-entrypoint-initdb.d).
-- One database + one login role per service. A service role can connect ONLY to its own
-- database, so cross-service SQL access is impossible, not merely discouraged (ADR-003).
-- DEV-ONLY passwords. CREATEDB lets `prisma migrate dev` create its shadow database.

CREATE ROLE workflow_svc     LOGIN PASSWORD 'workflow_dev_pw'     CREATEDB;
CREATE ROLE certificate_svc  LOGIN PASSWORD 'certificate_dev_pw'  CREATEDB;
CREATE ROLE verification_svc LOGIN PASSWORD 'verification_dev_pw' CREATEDB;
CREATE ROLE notification_svc LOGIN PASSWORD 'notification_dev_pw' CREATEDB;

CREATE DATABASE skillpass_workflow     OWNER workflow_svc;
CREATE DATABASE skillpass_certificate  OWNER certificate_svc;
CREATE DATABASE skillpass_verification OWNER verification_svc;
CREATE DATABASE skillpass_notification OWNER notification_svc;

REVOKE ALL ON DATABASE skillpass_workflow     FROM PUBLIC;
REVOKE ALL ON DATABASE skillpass_certificate  FROM PUBLIC;
REVOKE ALL ON DATABASE skillpass_verification FROM PUBLIC;
REVOKE ALL ON DATABASE skillpass_notification FROM PUBLIC;

GRANT CONNECT, TEMPORARY ON DATABASE skillpass_workflow     TO workflow_svc;
GRANT CONNECT, TEMPORARY ON DATABASE skillpass_certificate  TO certificate_svc;
GRANT CONNECT, TEMPORARY ON DATABASE skillpass_verification TO verification_svc;
GRANT CONNECT, TEMPORARY ON DATABASE skillpass_notification TO notification_svc;
