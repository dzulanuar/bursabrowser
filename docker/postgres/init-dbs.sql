-- Creates isolated test database alongside primary development database
SELECT 'CREATE DATABASE bursabrowser_test OWNER bursa_migrator'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'bursabrowser_test')\gexec
