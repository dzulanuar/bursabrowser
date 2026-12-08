-- Migration 007: Seed default system branding and deployment port settings

INSERT INTO app.system_settings (key, value, description)
VALUES
  ('system_name', '"BursaBrowser"'::jsonb, 'Display name of the platform shown on login, admin portal, client portal, and browser title'),
  ('system_image', 'null'::jsonb, 'Custom system logo image (validated data URI) shown in portal headers, login screen, and favicon'),
  ('deploy_app_port', '3000'::jsonb, 'Internal Node.js/Fastify HTTP application listening port (takes effect on service restart)'),
  ('deploy_https_port', '443'::jsonb, 'External HTTPS port for TLS reverse proxy (Caddy/IIS) and firewall rules'),
  ('deploy_http_port', '80'::jsonb, 'External HTTP port for reverse proxy / HTTPS redirect')
ON CONFLICT (key) DO NOTHING;
